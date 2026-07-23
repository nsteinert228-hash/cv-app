// session-event — records server timestamps for session transitions and
// guards duplicate in-progress sessions (E2). Returns server time so the
// client can compute clock drift (Spec §5.1).
import { getUser, serviceClient, json, preflight } from "../_shared/auth.ts";

const RESUMABLE_WINDOW_MS = 24 * 60 * 60 * 1000; // matches §5.6 24 h window

Deno.serve(async (req) => {
  const pre = preflight(req);
  if (pre) return pre;

  try {
    const user = await getUser(req);
    if (!user) return json({ error: "Not authenticated" }, 401);

    const { attempt_id, type } = await req.json().catch(() => ({}));
    if (!attempt_id || !type) return json({ error: "attempt_id and type required" }, 400);

    const service = serviceClient();
    const { data: attempt } = await service
      .from("murph_attempts")
      .select("id, user_id, status")
      .eq("id", attempt_id)
      .maybeSingle();

    if (!attempt) return json({ error: "Attempt not found" }, 404);
    if (attempt.user_id !== user.id) return json({ error: "Forbidden" }, 403);

    const serverTime = Date.now();
    const serverIso = new Date(serverTime).toISOString();

    if (type === "start") {
      // E2: reject if another in-progress attempt < 24 h old exists.
      const cutoff = new Date(serverTime - RESUMABLE_WINDOW_MS).toISOString();
      const { data: dupes } = await service
        .from("murph_attempts")
        .select("id")
        .eq("user_id", user.id)
        .eq("status", "in_progress")
        .neq("id", attempt_id)
        .gte("started_at", cutoff)
        .limit(1);
      if (dupes && dupes.length) {
        return json({ duplicate: true, existing_attempt_id: dupes[0].id });
      }
      await service.from("murph_attempts").update({ server_started_at: serverIso }).eq("id", attempt_id);
    } else if (type === "finish") {
      await service.from("murph_attempts").update({ server_finished_at: serverIso }).eq("id", attempt_id);
    }
    // Transitions (run1_complete / calisthenics_* / run2_begin) need no storage
    // beyond start/finish; the server time is returned for drift checks.

    return json({ server_time: serverTime, type });
  } catch (err) {
    console.error("session-event error:", err);
    return json({ error: (err as Error).message }, 500);
  }
});
