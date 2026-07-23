// finalize-submission — closes out an uploaded attempt (Spec §6.4 step 4 +
// §6.3 plausibility + §6.1 lifecycle). Verifies storage objects, records the
// video rows + hash, recomputes plausibility from live app_config, assigns the
// event (E5), denormalizes + freezes profile fields, locks DOB on first
// submission, sets tier/visibility/status. Decision logic lives in the shared
// finalizeLogic.js so it's unit-tested without Deno.
import { getUser, serviceClient, json, preflight } from "../_shared/auth.ts";
// Shared pure logic (also imported by the vitest suite).
import { buildFinalizeUpdate } from "../../../src/finalizeLogic.js";

const MILE_M = 1609.34;
const VIDEO_BUCKET = "murph-videos";

Deno.serve(async (req) => {
  const pre = preflight(req);
  if (pre) return pre;

  try {
    const user = await getUser(req);
    if (!user) return json({ error: "Not authenticated" }, 401);

    const body = await req.json().catch(() => ({}));
    const { attempt_id, video_sha256, hash_scheme, parts = [] } = body;
    if (!attempt_id) return json({ error: "attempt_id required" }, 400);

    const service = serviceClient();

    const { data: attempt } = await service.from("murph_attempts").select("*").eq("id", attempt_id).maybeSingle();
    if (!attempt) return json({ error: "Attempt not found" }, 404);
    if (attempt.user_id !== user.id) return json({ error: "Forbidden" }, 403);

    // ── Verify storage objects exist for each part (Spec §6.4 step 4) ──
    const ext = body.ext === "webm" ? "webm" : "mp4";
    if (video_sha256) {
      const { data: objects } = await service.storage.from(VIDEO_BUCKET).list(`attempts/${attempt_id}`);
      const names = new Set((objects || []).map((o: { name: string }) => o.name));
      for (const p of parts) {
        if (p.size > 0 && !names.has(`part-${p.part}.${ext}`) &&
            !names.has(`part-${p.part}.webm`) && !names.has(`part-${p.part}.mp4`)) {
          return json({ error: `Upload incomplete: missing part ${p.part}` }, 400);
        }
      }
      // Record/refresh the video rows. storage_path must carry the extension —
      // it is the exact object key that video-url signs (§7.4).
      for (const p of parts) {
        await service.from("attempt_videos").upsert({
          attempt_id, part_index: p.part,
          storage_path: `attempts/${attempt_id}/part-${p.part}.${ext}`,
          mime: body.mime || (ext === "webm" ? "video/webm" : "video/mp4"),
          bytes: p.size, sha256: p.hash,
          hash_scheme: hash_scheme || "chunked-sha256-v1", status: "complete",
        }, { onConflict: "attempt_id,part_index" });
      }
    }

    // ── Duplicate video hash across users → DUPLICATE_VIDEO (block) ──
    let duplicateVideo = false;
    if (video_sha256) {
      const { data: dupes } = await service
        .from("murph_attempts")
        .select("id, user_id")
        .eq("video_sha256", video_sha256)
        .neq("user_id", user.id)
        .limit(1);
      duplicateVideo = !!(dupes && dupes.length);
    }

    // ── Gather inputs ──
    const [{ data: profile }, { data: tracks }, { data: segments }, { data: config }, { data: events }] = await Promise.all([
      service.from("user_profiles").select("*").eq("user_id", user.id).maybeSingle(),
      service.from("gps_tracks").select("leg, distance_m, duration_seconds").eq("attempt_id", attempt_id),
      service.from("attempt_segments").select("*").eq("attempt_id", attempt_id),
      service.from("app_config").select("key, value"),
      service.from("events").select("id, starts_at, ends_at"),
    ]);

    const thresholds = configToThresholds(config || []);
    const metrics = computeMetrics(attempt, tracks || [], segments || []);
    const captureFlags = Array.isArray(attempt.flags) ? attempt.flags : [];

    const declaration = {
      vest: attempt.division_vest, vestWeightLb: attempt.vest_weight_lb,
      vestStandard: attempt.vest_standard, partition: attempt.division_partition,
    };

    // §8.5: two integrity strikes → all future submissions honor-capped
    // pending admin review.
    const strikes = (profile && (profile as Record<string, any>).integrity_strikes) || 0;
    const honorCapped = !!attempt.honor_capped || strikes >= 2;

    const { update, lockDob } = buildFinalizeUpdate({
      profile: profile || {}, declaration, metrics, captureFlags,
      honorCapped,
      serverStartedAt: attempt.server_started_at, serverFinishedAt: attempt.server_finished_at,
      clientTotalSeconds: attempt.total_time_seconds, events: events || [],
      duplicateVideo, thresholds, asOf: new Date(),
    });

    update.video_sha256 = video_sha256 || attempt.video_sha256;
    update.hash_scheme = hash_scheme || attempt.hash_scheme;

    // Denormalize leg durations into the public 009 columns so the public
    // attempt page can show run splits (gps_tracks itself is never public).
    for (const t of (tracks || [])) {
      if (t.leg === 1) update.mile1_time_seconds = t.duration_seconds;
      if (t.leg === 2) update.mile2_time_seconds = t.duration_seconds;
    }

    await service.from("murph_attempts").update(update).eq("id", attempt_id);

    // DOB locks on first submission (Spec §9.1).
    if (lockDob) {
      await service.from("user_profiles").update({ birthdate_locked: true }).eq("user_id", user.id);
    }

    return json({
      tier: update.tier,
      status: update.status,
      submitted_to_leaderboard: update.submitted_to_leaderboard,
      flags: update.flags,
      event_id: update.event_id,
    });
  } catch (err) {
    console.error("finalize-submission error:", err);
    return json({ error: (err as Error).message }, 500);
  }
});

// app_config rows → a thresholds object for the plausibility engine.
function configToThresholds(rows: { key: string; value: unknown }[]): Record<string, unknown> {
  const t: Record<string, unknown> = {};
  for (const r of rows) t[r.key] = r.value;
  return t;
}

// Derive plausibility metrics from the attempt + GPS tracks + segments.
function computeMetrics(attempt: Record<string, any>, tracks: any[], segments: any[]) {
  const legPaces = tracks
    .filter((t) => t.distance_m > 0 && t.duration_seconds != null)
    .map((t) => t.duration_seconds / (t.distance_m / MILE_M));

  const legSecs = tracks.reduce((n, t) => n + (t.duration_seconds || 0), 0);
  const t1 = attempt.transition1_seconds || 0;
  const t2 = attempt.transition2_seconds || 0;
  const total = attempt.total_time_seconds || 0;
  const calisthenicsSeconds = Math.max(0, total - legSecs - t1 - t2);

  // Per-exercise sustained rep rate (reps / segment-minutes), take the max.
  const repRates: Record<string, number> = {};
  const qualities: number[] = [];
  for (const s of segments) {
    if (s.pose_quality != null) qualities.push(s.pose_quality);
    if (s.exercise === "rest" || !s.started_at || !s.ended_at) continue;
    const mins = (new Date(s.ended_at).getTime() - new Date(s.started_at).getTime()) / 60000;
    if (mins <= 0) continue;
    const rate = (s.ai_reps || 0) / mins;
    repRates[s.exercise] = Math.max(repRates[s.exercise] || 0, rate);
  }
  const poseQuality = qualities.length ? qualities.reduce((a, b) => a + b, 0) / qualities.length : null;

  // Claim delta % vs AI (max across exercises).
  let claimDeltaPct = 0;
  for (const ex of ["pullups", "pushups", "squats"]) {
    const ai = attempt[`ai_${ex}`] || 0;
    const claimed = attempt[`claimed_${ex}`] || 0;
    if (ai > 0) claimDeltaPct = Math.max(claimDeltaPct, (Math.abs(claimed - ai) / ai) * 100);
  }

  // Recording-gap total from capture flags.
  let recordingGapTotalS = 0;
  for (const f of (Array.isArray(attempt.flags) ? attempt.flags : [])) {
    if (f.code === "RECORDING_GAP" && f.detail?.durationMs) recordingGapTotalS += f.detail.durationMs / 1000;
  }

  return {
    totalSeconds: total, vest: attempt.division_vest, legPaces,
    calisthenicsSeconds, repRates, claimDeltaPct, poseQuality, recordingGapTotalS,
    incompleteWork: (attempt.flags || []).some((f: any) => f.code === "INCOMPLETE_WORK"),
  };
}
