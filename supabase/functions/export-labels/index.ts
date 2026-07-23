// export-labels — the labeled-data flywheel export (Spec §7.5). Admin-only.
// For TRAINING-CONSENTED attempts with a review decision, writes one
// schema-versioned JSON per work segment to
//   murph-derived/labels/{attempt_id}/segment-{seq}.json
// combining: AI count + per-rep events (field names match the repStandards
// emission schema), reviewer confirm/overturn ticks, athlete claim, verified
// counts, pose quality, and the keypoints JSONL path. Consent-revoked users
// are excluded AND their prior exports pruned (§9.2). Idempotent (upsert).
import { getUser, serviceClient, reviewerRole, json, preflight } from "../_shared/auth.ts";

const DERIVED_BUCKET = "murph-derived";
const SCHEMA_VERSION = "labels-v1";

Deno.serve(async (req) => {
  const pre = preflight(req);
  if (pre) return pre;

  try {
    const user = await getUser(req);
    if (!user) return json({ error: "Not authenticated" }, 401);
    const service = serviceClient();
    if ((await reviewerRole(service, user.id)) !== "admin") return json({ error: "Admin only" }, 403);

    const body = await req.json().catch(() => ({}));

    // Latest training_data consent per user (append-only ledger; latest wins).
    const { data: consentRows } = await service
      .from("consents").select("user_id, granted, created_at")
      .eq("kind", "training_data").order("created_at", { ascending: false });
    const latest = new Map<string, boolean>();
    for (const c of consentRows || []) if (!latest.has(c.user_id)) latest.set(c.user_id, c.granted);
    const grantedUsers = [...latest.entries()].filter(([, g]) => g).map(([u]) => u);
    const revokedUsers = [...latest.entries()].filter(([, g]) => !g).map(([u]) => u);

    // Decided attempts to export (optionally a single one).
    let q = service.from("murph_attempts").select("*").not("locked_at", "is", null);
    if (body.attempt_id) q = q.eq("id", body.attempt_id);
    const { data: decided } = await q;
    const eligible = (decided || []).filter((a: any) => grantedUsers.includes(a.user_id));

    const summary = { exported_attempts: 0, exported_segments: 0, pruned_attempts: 0 };

    for (const attempt of eligible) {
      const [{ data: segments }, { data: repEvents }, { data: reviewRows }] = await Promise.all([
        service.from("attempt_segments").select("*").eq("attempt_id", attempt.id).order("seq"),
        service.from("attempt_rep_events").select("*").eq("attempt_id", attempt.id).order("idx"),
        service.from("reviews").select("*").eq("attempt_id", attempt.id).not("decided_at", "is", null)
          .order("decided_at", { ascending: false }).limit(1),
      ]);
      const review = (reviewRows || [])[0] || null;
      const judgments = new Map<number, string>(
        ((review?.adjusted?.rep_judgments as { idx: number; verdict: string }[]) || [])
          .map((j) => [j.idx, j.verdict]),
      );

      let wrote = 0;
      for (const seg of (segments || [])) {
        if (seg.exercise === "rest") continue;
        // Match rep events to the segment by part + offset range (§6.6 shape).
        const events = (repEvents || []).filter((e: any) =>
          e.video_part === seg.video_part &&
          e.video_offset_ms != null && seg.video_offset_start_ms != null &&
          e.video_offset_ms >= seg.video_offset_start_ms &&
          (seg.video_offset_end_ms == null || e.video_offset_ms <= seg.video_offset_end_ms));

        const ex = seg.exercise as string;
        const label = {
          schema_version: SCHEMA_VERSION,
          attempt_id: attempt.id,
          exported_at: new Date().toISOString(),
          segment: {
            seq: seg.seq, exercise: ex, video_part: seg.video_part,
            video_offset_start_ms: seg.video_offset_start_ms, video_offset_end_ms: seg.video_offset_end_ms,
            pose_quality: seg.pose_quality, keypoints_path: seg.keypoints_path,
          },
          counts: {
            ai: seg.ai_reps, ai_norep: seg.ai_norep_count,
            athlete_claimed: attempt[`claimed_${ex}`] ?? null,
            human_verified: attempt[`verified_${ex}`] ?? null,
          },
          decision: review ? { decision: review.decision, decided_at: review.decided_at, is_appeal: review.is_appeal } : null,
          // Field names match src/repStandards.js emission (§2.4 handshake).
          rep_events: events.map((e: any) => ({
            idx: e.idx, t: e.t, exercise: e.exercise,
            video_part: e.video_part, video_offset_ms: e.video_offset_ms,
            accepted: e.accepted, norep_reason: e.norep_reason,
            confidence: e.confidence, advisory: e.advisory,
            reviewer_judgment: judgments.get(e.idx) ?? null,
          })),
        };

        const path = `labels/${attempt.id}/segment-${seg.seq}.json`;
        const { error: upErr } = await service.storage.from(DERIVED_BUCKET)
          .upload(path, new Blob([JSON.stringify(label, null, 2)], { type: "application/json" }), { upsert: true });
        if (upErr) return json({ error: `upload failed for ${path}: ${upErr.message}` }, 500);
        wrote += 1;
      }
      if (wrote) { summary.exported_attempts += 1; summary.exported_segments += wrote; }
    }

    // Prune prior exports for consent-revoked users (§7.5/§9.2).
    if (revokedUsers.length) {
      const { data: revokedAttempts } = await service
        .from("murph_attempts").select("id").in("user_id", revokedUsers);
      for (const a of revokedAttempts || []) {
        const { data: objs } = await service.storage.from(DERIVED_BUCKET).list(`labels/${a.id}`);
        if (objs && objs.length) {
          await service.storage.from(DERIVED_BUCKET).remove(objs.map((o: { name: string }) => `labels/${a.id}/${o.name}`));
          summary.pruned_attempts += 1;
        }
      }
    }

    return json({ ok: true, schema_version: SCHEMA_VERSION, ...summary });
  } catch (err) {
    console.error("export-labels error:", err);
    return json({ error: (err as Error).message }, 500);
  }
});
