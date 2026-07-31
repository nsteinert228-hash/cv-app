// review-action — the review lifecycle (Spec §7.1–§7.3, §8.5, E9).
// Actions:
//   claim   (judge/admin) — queue lock w/ 30-min expiry; appeal claims are
//           routed to a different reviewer (admin-as-sole-reviewer fallback);
//           returns the server-derived mandatory watch list.
//   decide  (claim holder) — validates watched-window coverage against the
//           re-derived §7.3 list SERVER-SIDE, then verify/reject/needs_info
//           via the shared decision logic; integrity strikes applied.
//   appeal  (athlete) — one appeal, rejections only; requeues the attempt.
//   respond (athlete) — text-only needs_info reply; back to the queue.
// All protocol maths lives in ../../../src/reviewLogic.js (unit-tested).
import { getUser, serviceClient, reviewerRole, json, preflight } from "../_shared/auth.ts";
import {
  assembleWatchList, validateCoverage, canClaim, canDecide, activeClaim,
  applyDecision, canAppeal, appealReviewerOk, strikesAfterRejection,
  CLAIM_EXPIRY_MS,
} from "../../../src/reviewLogic.js";

Deno.serve(async (req) => {
  const pre = preflight(req);
  if (pre) return pre;

  try {
    const user = await getUser(req);
    if (!user) return json({ error: "Not authenticated" }, 401);

    const body = await req.json().catch(() => ({}));
    const { action, attempt_id } = body;
    if (!action || !attempt_id) return json({ error: "action and attempt_id required" }, 400);

    const service = serviceClient();
    const [{ data: attempt }, { data: reviews }] = await Promise.all([
      service.from("murph_attempts").select("*").eq("id", attempt_id).maybeSingle(),
      service.from("reviews").select("*").eq("attempt_id", attempt_id).order("claimed_at", { ascending: false }),
    ]);
    if (!attempt) return json({ error: "Attempt not found" }, 404);

    const role = await reviewerRole(service, user.id);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    // ── claim ─────────────────────────────────────────────────────────
    if (action === "claim") {
      if (!role) return json({ error: "Reviewer role required" }, 403);
      const claimable = canClaim({ attempt, reviews: reviews || [], reviewerId: user.id, nowMs });
      if (!claimable.ok) return json({ error: claimable.reason }, claimable.reason === "own_attempt" ? 403 : 409);

      // Idempotent re-claim: if this reviewer already holds the active claim
      // (console reload, needs_info requeue), return it — don't insert a dup.
      const held = activeClaim(reviews || [], nowMs);
      if (held && held.reviewer_id === user.id) {
        return json({ claimed: true, review_id: held.id, is_appeal: held.is_appeal, watch_list: await buildWatchList(service, attempt) });
      }

      // Sweep expired undecided claims so the 017 one-active-claim unique
      // index can accept a fresh row (audit trade-off: SPEC-GAPS 2.5).
      await service.from("reviews").delete()
        .eq("attempt_id", attempt_id).is("decided_at", null)
        .lt("claimed_at", new Date(nowMs - CLAIM_EXPIRY_MS).toISOString());

      // Appeal routing (§7.1/E9): a rejected attempt back in the queue is an
      // appeal — it must go to a different reviewer than the original decider.
      let isAppeal = false;
      if (attempt.tier === "rejected") {
        isAppeal = true;
        const original = (reviews || []).find((r: any) => r.decision === "rejected" && !r.is_appeal);
        const { count } = await service.from("reviewers").select("*", { count: "exact", head: true });
        if (original && !appealReviewerOk({
          originalReviewerId: original.reviewer_id, candidateId: user.id,
          candidateRole: role, reviewerCount: count || 0,
        })) {
          return json({ error: "appeal_requires_different_reviewer" }, 403);
        }
      }

      // The insert is the race arbiter: the 017 partial unique index allows
      // one undecided row per attempt — the concurrent loser gets 23505.
      const { data: review, error: insErr } = await service.from("reviews")
        .insert({ attempt_id, reviewer_id: user.id, claimed_at: nowIso, is_appeal: isAppeal })
        .select().single();
      if (insErr) {
        if ((insErr as { code?: string }).code === "23505") return json({ error: "claimed_by_other" }, 409);
        return json({ error: insErr.message }, 500);
      }
      await service.from("murph_attempts").update({ status: "in_review" }).eq("id", attempt_id);

      return json({ claimed: true, review_id: review.id, is_appeal: isAppeal, watch_list: await buildWatchList(service, attempt) });
    }

    // ── decide ────────────────────────────────────────────────────────
    if (action === "decide") {
      if (!role) return json({ error: "Reviewer role required" }, 403);
      const decidable = canDecide({ reviews: reviews || [], reviewerId: user.id, nowMs });
      if (!decidable.ok) return json({ error: decidable.reason }, 409);

      // Server-side protocol enforcement: the submitted watched windows must
      // cover the re-derived mandatory list (§7.3; execution plan 2.2).
      const watchList = await buildWatchList(service, attempt);
      const coverage = validateCoverage(watchList, body.watched || []);
      if (!coverage.complete) {
        return json({ error: "watch_protocol_incomplete", missing: coverage.missing }, 422);
      }

      const { data: cfg } = await service.from("app_config").select("value").eq("key", "max_rep_shortfall_pct").maybeSingle();
      const maxShortfall = cfg ? Number(cfg.value) : 2;

      const result = applyDecision({
        decision: body.decision, attempt,
        adjusted: body.adjusted || null, rejectReason: body.reject_reason || null,
        notes: body.notes || "", maxRepShortfallPct: maxShortfall, nowIso,
      });
      if (!result.valid) return json({ error: result.error }, 400);

      const holder = activeClaim(reviews || [], nowMs);
      await service.from("reviews").update({
        ...result.reviewPatch, watched: body.watched || [],
        adjusted: body.adjusted ? { ...body.adjusted, rep_judgments: body.rep_judgments || null } : (body.rep_judgments ? { rep_judgments: body.rep_judgments } : null),
      }).eq("id", holder.id);
      await service.from("murph_attempts").update(result.attemptUpdate).eq("id", attempt_id);

      if (result.integrityStrike) {
        const { data: prof } = await service.from("user_profiles").select("integrity_strikes").eq("user_id", attempt.user_id).maybeSingle();
        const next = strikesAfterRejection(prof?.integrity_strikes || 0, "integrity");
        await service.from("user_profiles").update({ integrity_strikes: next }).eq("user_id", attempt.user_id);
      }

      return json({ decided: body.decision, attempt_update: result.attemptUpdate });
    }

    // ── appeal (athlete-initiated, §7.1) ──────────────────────────────
    if (action === "appeal") {
      if (attempt.user_id !== user.id) return json({ error: "Forbidden" }, 403);
      const ok = canAppeal({ attempt, reviews: reviews || [] });
      if (!ok.ok) return json({ error: ok.reason }, 409);
      await service.from("murph_attempts").update({ status: "submitted" }).eq("id", attempt_id);
      return json({ appealed: true });
    }

    // ── respond (athlete needs_info reply, text only, §7.1) ───────────
    if (action === "respond") {
      if (attempt.user_id !== user.id) return json({ error: "Forbidden" }, 403);
      if (attempt.status !== "needs_info") return json({ error: "not_awaiting_info" }, 409);
      const text = String(body.text || "").trim();
      if (!text) return json({ error: "text required" }, 400);
      await service.from("murph_attempts")
        .update({ needs_info_response: text.slice(0, 2000), status: "submitted" })
        .eq("id", attempt_id);
      return json({ responded: true });
    }

    return json({ error: `unknown action ${action}` }, 400);
  } catch (err) {
    console.error("review-action error:", err);
    return json({ error: (err as Error).message }, 500);
  }
});

// Re-derive the §7.3 mandatory watch list from server-side rows.
async function buildWatchList(service: any, attempt: Record<string, any>) {
  const [{ data: segments }, { data: repEvents }] = await Promise.all([
    service.from("attempt_segments").select("*").eq("attempt_id", attempt.id).order("seq"),
    service.from("attempt_rep_events").select("*").eq("attempt_id", attempt.id).order("idx"),
  ]);
  return assembleWatchList({
    attemptId: attempt.id,
    segments: segments || [],
    repEvents: repEvents || [],
    flags: Array.isArray(attempt.flags) ? attempt.flags : [],
  });
}
