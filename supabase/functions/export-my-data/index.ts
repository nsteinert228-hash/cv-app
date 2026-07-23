// export-my-data — GDPR/CCPA-shaped self-export (Spec §9.4). Returns a JSON
// bundle of the caller's profile, attempts, segments, GPS tracks, and consent
// ledger. Cheap and owner-scoped.
import { getUser, serviceClient, json, preflight } from "../_shared/auth.ts";

Deno.serve(async (req) => {
  const pre = preflight(req);
  if (pre) return pre;

  try {
    const user = await getUser(req);
    if (!user) return json({ error: "Not authenticated" }, 401);
    const service = serviceClient();

    const { data: profile } = await service.from("user_profiles").select("*").eq("user_id", user.id).maybeSingle();
    const { data: attempts } = await service.from("murph_attempts").select("*").eq("user_id", user.id);
    const attemptIds = (attempts || []).map((a: { id: string }) => a.id);

    const [{ data: segments }, { data: tracks }, { data: consents }, { data: videos }] = await Promise.all([
      attemptIds.length ? service.from("attempt_segments").select("*").in("attempt_id", attemptIds) : Promise.resolve({ data: [] }),
      attemptIds.length ? service.from("gps_tracks").select("*").in("attempt_id", attemptIds) : Promise.resolve({ data: [] }),
      service.from("consents").select("*").eq("user_id", user.id).order("created_at", { ascending: true }),
      attemptIds.length ? service.from("attempt_videos").select("attempt_id, part_index, bytes, mime, status, sha256, hash_scheme, created_at").in("attempt_id", attemptIds) : Promise.resolve({ data: [] }),
    ]);

    return json({
      exported_at: new Date().toISOString(),
      user: { id: user.id, email: user.email },
      profile: profile || null,
      attempts: attempts || [],
      segments: segments || [],
      gps_tracks: tracks || [],
      videos: videos || [],
      consents: consents || [],
      note: "Videos themselves are private and not included; this lists their metadata only.",
    });
  } catch (err) {
    console.error("export-my-data error:", err);
    return json({ error: (err as Error).message }, 500);
  }
});
