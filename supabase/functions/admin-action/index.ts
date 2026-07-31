// admin-action — moderation surface (Spec §8.6, §4.8; execution plan 2.3).
// Admin-only (reviewers.role = 'admin'). Actions:
//   hide           — pull an entry off the boards: submitted_to_leaderboard=false
//                    + ADMIN_HIDDEN flag (reason + admin id in detail)
//   unhide         — remove ADMIN_HIDDEN; restore visibility only if nothing
//                    else blocks (tier not rejected, no block-severity flag)
//   ban            — Supabase auth ban (10 y) + hide all the user's entries
//   unban          — lift the auth ban (previously hidden entries stay hidden;
//                    unhide is per-entry and deliberate)
//   reset_strikes  — zero a profile's integrity_strikes (§8.5 admin review)
// Flag surgery is imported from src/plausibility.js — the same registry the
// client renders and finalize-submission computes with, so severity semantics
// can't drift.
import { getUser, serviceClient, reviewerRole, json, preflight } from "../_shared/auth.ts";
import { addAdminHidden, removeAdminHidden, isBlocking } from "../../../src/plausibility.js";

const BAN_DURATION = "87600h"; // ~10 years — Supabase has no "forever"

Deno.serve(async (req) => {
  const pre = preflight(req);
  if (pre) return pre;

  try {
    const user = await getUser(req);
    if (!user) return json({ error: "Not authenticated" }, 401);

    const service = serviceClient();
    if ((await reviewerRole(service, user.id)) !== "admin") return json({ error: "Admin only" }, 403);

    const body = await req.json().catch(() => ({}));
    const { action } = body;
    const nowIso = new Date().toISOString();

    // ── hide / unhide (per-entry, §8.6) ───────────────────────────────
    if (action === "hide" || action === "unhide") {
      const { attempt_id, reason } = body;
      if (!attempt_id) return json({ error: "attempt_id required" }, 400);
      if (action === "hide" && !String(reason || "").trim()) return json({ error: "reason required" }, 400);

      const { data: attempt } = await service
        .from("murph_attempts").select("id, tier, flags, submitted_to_leaderboard")
        .eq("id", attempt_id).maybeSingle();
      if (!attempt) return json({ error: "Attempt not found" }, 404);

      const flags = Array.isArray(attempt.flags) ? attempt.flags : [];
      let update;
      if (action === "hide") {
        update = {
          flags: addAdminHidden(flags, reason, user.id, nowIso),
          submitted_to_leaderboard: false,
        };
      } else {
        const remaining = removeAdminHidden(flags);
        update = {
          flags: remaining,
          submitted_to_leaderboard: attempt.tier !== "rejected" && !isBlocking(remaining),
        };
      }
      const { error } = await service.from("murph_attempts").update(update).eq("id", attempt_id);
      if (error) return json({ error: error.message }, 500);
      return json({ ok: true, action, submitted_to_leaderboard: update.submitted_to_leaderboard });
    }

    // ── ban / unban (per-user, §8.6) ──────────────────────────────────
    if (action === "ban" || action === "unban") {
      const { user_id, reason } = body;
      if (!user_id) return json({ error: "user_id required" }, 400);
      if (user_id === user.id) return json({ error: "cannot_ban_self" }, 400);
      if (action === "ban" && !String(reason || "").trim()) return json({ error: "reason required" }, 400);

      const { error: banErr } = await service.auth.admin.updateUserById(user_id, {
        ban_duration: action === "ban" ? BAN_DURATION : "none",
      });
      if (banErr) return json({ error: banErr.message }, 500);

      let hidden = 0;
      if (action === "ban") {
        // Hide every board entry (spec: "ban ... + entries hidden").
        const { data: attempts } = await service
          .from("murph_attempts").select("id, flags")
          .eq("user_id", user_id).eq("submitted_to_leaderboard", true);
        for (const a of attempts || []) {
          const { error } = await service.from("murph_attempts").update({
            flags: addAdminHidden(Array.isArray(a.flags) ? a.flags : [], `banned: ${reason}`, user.id, nowIso),
            submitted_to_leaderboard: false,
          }).eq("id", a.id);
          if (!error) hidden += 1;
        }
      }
      return json({ ok: true, action, entries_hidden: hidden });
    }

    // ── reset_strikes (§8.5 admin review of honor-capped athletes) ────
    if (action === "reset_strikes") {
      const { user_id } = body;
      if (!user_id) return json({ error: "user_id required" }, 400);
      const { error } = await service.from("user_profiles")
        .update({ integrity_strikes: 0 }).eq("user_id", user_id);
      if (error) return json({ error: error.message }, 500);
      return json({ ok: true, action });
    }

    return json({ error: `unknown action ${action}` }, 400);
  } catch (err) {
    console.error("admin-action error:", err);
    return json({ error: (err as Error).message }, 500);
  }
});
