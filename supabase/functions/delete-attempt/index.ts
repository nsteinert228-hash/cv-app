// delete-attempt — owner-initiated deletion (Spec §9.4). Removes storage
// objects, GPS samples, and segment/keypoint data; anonymizes any review rows
// to {decision, date} for audit; clears the attempt's board presence and PII
// (tombstone). Idempotent and logged — part of the retention machinery, not a
// best-effort client call.
import { getUser, serviceClient, json, preflight } from "../_shared/auth.ts";
import { VIDEO_BUCKET, DERIVED_BUCKET } from "../_shared/retention.ts";

Deno.serve(async (req) => {
  const pre = preflight(req);
  if (pre) return pre;

  try {
    const user = await getUser(req);
    if (!user) return json({ error: "Not authenticated" }, 401);
    const { attempt_id } = await req.json().catch(() => ({}));
    if (!attempt_id) return json({ error: "attempt_id required" }, 400);

    const service = serviceClient();
    const { data: attempt } = await service.from("murph_attempts").select("id, user_id").eq("id", attempt_id).maybeSingle();
    if (!attempt) return json({ ok: true, already: true }); // idempotent
    if (attempt.user_id !== user.id) return json({ error: "Forbidden" }, 403);

    await deleteAttemptData(service, attempt_id);

    // Anonymize review rows (keep decision + date for audit; drop content).
    await service.from("reviews").update({ notes: null, watched: null, adjusted: null }).eq("attempt_id", attempt_id);

    // Tombstone the attempt: off the board, PII cleared, locked.
    await service.from("murph_attempts").update({
      submitted_to_leaderboard: false, status: "abandoned",
      video_sha256: null, flags: [], notes: null, display_name_snapshot: null,
      locked_at: new Date().toISOString(),
    }).eq("id", attempt_id);

    return json({ ok: true });
  } catch (err) {
    console.error("delete-attempt error:", err);
    return json({ error: (err as Error).message }, 500);
  }
});

// Shared by delete-attempt and retention-sweep.
export async function deleteAttemptData(service: any, attemptId: string) {
  // Storage objects (best-effort; list then remove).
  for (const bucket of [VIDEO_BUCKET, DERIVED_BUCKET]) {
    try {
      const { data: objs } = await service.storage.from(bucket).list(`attempts/${attemptId}`);
      if (objs && objs.length) {
        await service.storage.from(bucket).remove(objs.map((o: { name: string }) => `attempts/${attemptId}/${o.name}`));
      }
      const { data: labelObjs } = await service.storage.from(bucket).list(`labels/${attemptId}`);
      if (labelObjs && labelObjs.length) {
        await service.storage.from(bucket).remove(labelObjs.map((o: { name: string }) => `labels/${attemptId}/${o.name}`));
      }
    } catch (_e) { /* bucket may not exist yet */ }
  }
  // GPS samples + segments + rep-event ledger (016) gone; video rows →
  // 'deleted' tombstones. Rep events are video-derived — §9.4 removes them.
  await service.from("gps_tracks").delete().eq("attempt_id", attemptId);
  await service.from("attempt_segments").delete().eq("attempt_id", attemptId);
  await service.from("attempt_rep_events").delete().eq("attempt_id", attemptId);
  await service.from("attempt_videos").update({ status: "deleted", storage_path: "" }).eq("attempt_id", attemptId);
}
