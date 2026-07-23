// video-url — signed playback URLs for attempt videos (Spec §7.4).
// Owner or reviewer only; 1-hour signed URL against the PRIVATE murph-videos
// bucket; every issuance appended to video_access_log (who/when/which part).
// No download UI exists — the URL is streamable; the mitigation for a
// determined saver is the reviewer agreement + this log (§7.4, stated
// honestly in the privacy policy).
import { getUser, serviceClient, reviewerRole, json, preflight } from "../_shared/auth.ts";

const VIDEO_BUCKET = "murph-videos";
const URL_TTL_SECONDS = 3600; // 1 h (§7.4)

Deno.serve(async (req) => {
  const pre = preflight(req);
  if (pre) return pre;

  try {
    const user = await getUser(req);
    if (!user) return json({ error: "Not authenticated" }, 401);

    const { attempt_id, part = 0 } = await req.json().catch(() => ({}));
    if (!attempt_id) return json({ error: "attempt_id required" }, 400);

    const service = serviceClient();
    const { data: attempt } = await service
      .from("murph_attempts").select("id, user_id").eq("id", attempt_id).maybeSingle();
    if (!attempt) return json({ error: "Not found" }, 404);

    const role = await reviewerRole(service, user.id);
    const isOwner = attempt.user_id === user.id;
    if (!isOwner && !role) return json({ error: "Forbidden" }, 403);

    const { data: video } = await service
      .from("attempt_videos").select("storage_path, status, mime")
      .eq("attempt_id", attempt_id).eq("part_index", part).maybeSingle();
    if (!video || video.status === "deleted" || !video.storage_path) {
      return json({ error: "Video part not available" }, 404);
    }

    const { data: signed, error: signErr } = await service.storage
      .from(VIDEO_BUCKET).createSignedUrl(video.storage_path, URL_TTL_SECONDS);
    if (signErr || !signed) return json({ error: signErr?.message || "Could not sign URL" }, 500);

    // Access log (§7.4): admin-only RLS; service role writes.
    await service.from("video_access_log").insert({
      attempt_id, accessor_id: user.id, video_part: part,
    });

    return json({ url: signed.signedUrl, mime: video.mime, expires_in: URL_TTL_SECONDS });
  } catch (err) {
    console.error("video-url error:", err);
    return json({ error: (err as Error).message }, 500);
  }
});
