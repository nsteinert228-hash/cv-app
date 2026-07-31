#!/usr/bin/env node
/**
 * Task 2.5 staging gate — seed + drive the review loop end-to-end.
 *
 * Phase `seed`:  creates two test users (athlete + judge), consents,
 *                profiles, a judge reviewers row, and TWO submitted attempts
 *                with segments / rep events / GPS tracks / video rows on a
 *                90-second part-0 timeline:
 *                  A — driven through claim→decide by phase `drive`
 *                  B — left in the queue for a human console run
 * Phase `drive`: signs in as the judge and exercises the server protocol on
 *                attempt A: own-claim rejection, incomplete-coverage 422,
 *                claim, decide (verify w/ adjustment note), then asserts the
 *                final attempt state and leaderboard row.
 *
 * Usage:
 *   SUPABASE_SERVICE_KEY=... node scripts/seed-e2e-review.mjs seed
 *   SUPABASE_SERVICE_KEY=... node scripts/seed-e2e-review.mjs drive <attemptA_id>
 *
 * Idempotent-ish: `seed` reuses existing e2e users, deletes their previous
 * attempts, and creates fresh ones.
 */
import { createClient } from '@supabase/supabase-js';

const SUPABASE_URL = 'https://zzmfhumffrvlfinpyrzc.supabase.co';
const SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;
const ANON_KEY = process.env.SUPABASE_ANON_KEY;
if (!SERVICE_KEY) { console.error('SUPABASE_SERVICE_KEY required'); process.exit(1); }

const ATHLETE = { email: 'e2e-athlete@utrain.dev', password: 'E2ePass123!', name: 'E2E Athlete' };
const JUDGE = { email: 'e2e-judge@utrain.dev', password: 'E2ePass123!', name: 'E2E Judge' };
const FUNCTIONS = `${SUPABASE_URL}/functions/v1`;

const sb = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { autoRefreshToken: false, persistSession: false } });

const die = (msg, extra) => { console.error(`✗ ${msg}`, extra ?? ''); process.exit(1); };
const ok = (msg) => console.log(`✓ ${msg}`);

async function ensureUser({ email, password, name }) {
  const { data: list } = await sb.auth.admin.listUsers({ perPage: 1000 });
  let user = list.users.find((u) => u.email === email);
  if (!user) {
    const { data, error } = await sb.auth.admin.createUser({ email, password, email_confirm: true });
    if (error) die(`createUser ${email}`, error.message);
    user = data.user;
  }
  await sb.from('user_profiles').upsert({ user_id: user.id, display_name: name, sex: 'M', country: 'US' }, { onConflict: 'user_id' });
  for (const kind of ['tos', 'video_license', 'training_data']) {
    await sb.from('consents').insert({ user_id: user.id, kind, version: 'e2e-1', granted: true });
  }
  return user;
}

// 90-second part-0 timeline shared by both attempts.
const SEGMENTS = [
  { seq: 0, exercise: 'pullups', startMs: 5000, endMs: 30000, ai: 99 },
  { seq: 1, exercise: 'pushups', startMs: 31000, endMs: 56000, ai: 198 },
  { seq: 2, exercise: 'squats', startMs: 57000, endMs: 82000, ai: 300 },
];
const NOW = Date.now();
const iso = (msAgo) => new Date(NOW - msAgo).toISOString();

async function seedAttempt(athleteId, eventId, label) {
  const { data: attempt, error } = await sb.from('murph_attempts').insert({
    user_id: athleteId,
    started_at: iso(3_600_000), finished_at: iso(990_000),
    server_started_at: iso(3_600_000), server_finished_at: iso(990_000),
    total_time_seconds: 2610, mile1_time_seconds: 480, mile2_time_seconds: 540,
    transition1_seconds: 30, transition2_seconds: 30,
    status: 'submitted', tier: 'verified_pending', run_source: 'gps',
    division_vest: false, division_partition: 'partitioned',
    sex: 'M', age_bracket: 'open', country: 'US',
    display_name_snapshot: `${ATHLETE.name} (${label})`,
    claimed_pullups: 100, claimed_pushups: 200, claimed_squats: 300,
    ai_pullups: 99, ai_pushups: 198, ai_squats: 300,
    flags: [], submitted_to_leaderboard: true, event_id: eventId,
    notes: `e2e ${label}`,
  }).select().single();
  if (error) die(`insert attempt ${label}`, error.message);
  const id = attempt.id;

  const segRows = SEGMENTS.map((s) => ({
    attempt_id: id, seq: s.seq, exercise: s.exercise,
    started_at: iso(3_000_000 - s.startMs), ended_at: iso(3_000_000 - s.endMs),
    video_part: 0, video_offset_start_ms: s.startMs, video_offset_end_ms: s.endMs,
    ai_reps: s.ai, ai_norep_count: s.exercise === 'squats' ? 0 : 1, pose_quality: 0.88,
  }));
  let r = await sb.from('attempt_segments').insert(segRows);
  if (r.error) die('segments', r.error.message);

  const reps = [];
  let idx = 0;
  for (const s of SEGMENTS) {
    for (let i = 0; i < 5; i++) {
      reps.push({
        attempt_id: id, idx: idx++, t: s.startMs + 2000 + i * 4000, exercise: s.exercise,
        video_part: 0, video_offset_ms: s.startMs + 2000 + i * 4000,
        accepted: true, confidence: 0.92,
      });
    }
    if (s.exercise !== 'squats') { // one flagged no-rep each for pullups/pushups
      reps.push({
        attempt_id: id, idx: idx++, t: s.startMs + 12000, exercise: s.exercise,
        video_part: 0, video_offset_ms: s.startMs + 12000,
        accepted: false, norep_reason: 'rom', confidence: 0.71,
      });
    }
  }
  r = await sb.from('attempt_rep_events').insert(reps);
  if (r.error) die('rep events', r.error.message);

  const loop = (n) => Array.from({ length: 20 }, (_, i) => {
    const a = (i / 19) * 2 * Math.PI;
    return [i * (n === 1 ? 24000 : 27000), 37.7749 + 0.002 * Math.sin(a), -122.4194 + 0.002 * Math.cos(a), 5, 3.3];
  });
  r = await sb.from('gps_tracks').insert([1, 2].map((leg) => ({
    attempt_id: id, leg, distance_m: 1609, duration_seconds: leg === 1 ? 480 : 540,
    sample_count: 20, rejected_count: 0, samples: loop(leg), flags: [],
  })));
  if (r.error) die('gps tracks', r.error.message);

  r = await sb.from('attempt_videos').insert({
    attempt_id: id, part_index: 0, storage_path: `attempts/${id}/part-0.webm`,
    mime: 'video/webm', duration_seconds: 90, status: 'complete',
    settings: { width: 320, height: 240, fps: 5, synthetic: true },
  });
  if (r.error) die('video row', r.error.message);

  ok(`attempt ${label}: ${id}`);
  return id;
}

async function seed() {
  const athlete = await ensureUser(ATHLETE);
  const judge = await ensureUser(JUDGE);
  const { error: revErr } = await sb.from('reviewers')
    .upsert({ user_id: judge.id, role: 'judge' }, { onConflict: 'user_id' });
  if (revErr) die('judge reviewers row', revErr.message);
  ok(`users ready — athlete ${athlete.id}, judge ${judge.id}`);

  // Fresh slate: drop the e2e users' previous attempts (cascades children).
  await sb.from('murph_attempts').delete().eq('user_id', athlete.id);

  const { data: event } = await sb.from('events').select('id').eq('slug', 'founding-summer-2026').maybeSingle();
  const a = await seedAttempt(athlete.id, event?.id ?? null, 'A-scripted');
  const b = await seedAttempt(athlete.id, event?.id ?? null, 'B-console');
  console.log(JSON.stringify({ attemptA: a, attemptB: b, athlete: athlete.id, judge: judge.id }));
}

// ── drive: exercise the server protocol on attempt A ──────────────────
async function signIn(email, password) {
  const anon = createClient(SUPABASE_URL, ANON_KEY || SERVICE_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
  const { data, error } = await anon.auth.signInWithPassword({ email, password });
  if (error) die(`sign-in ${email}`, error.message);
  return data.session.access_token;
}

async function call(token, fn, body) {
  const res = await fetch(`${FUNCTIONS}/${fn}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, apikey: ANON_KEY || SERVICE_KEY },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

async function drive(attemptA) {
  const judgeTok = await signIn(JUDGE.email, JUDGE.password);
  const athleteTok = await signIn(ATHLETE.email, ATHLETE.password);

  // 1a. Non-reviewer athlete is blocked outright.
  let r = await call(athleteTok, 'review-action', { action: 'claim', attempt_id: attemptA });
  if (r.status === 403 && /Reviewer role required/.test(r.body.error)) ok('non-reviewer claim rejected (403)');
  else die('non-reviewer claim should 403', JSON.stringify(r));

  // 1b. Even WITH a reviewer role, you cannot claim your own attempt (§7.2).
  const { data: athleteUsers } = await sb.auth.admin.listUsers({ perPage: 1000 });
  const athleteId = athleteUsers.users.find((u) => u.email === ATHLETE.email).id;
  await sb.from('reviewers').upsert({ user_id: athleteId, role: 'judge' }, { onConflict: 'user_id' });
  r = await call(athleteTok, 'review-action', { action: 'claim', attempt_id: attemptA });
  await sb.from('reviewers').delete().eq('user_id', athleteId);
  if (r.status === 403 && r.body.error === 'own_attempt') ok('own-attempt claim rejected (403 own_attempt)');
  else die('own-attempt claim should 403/own_attempt', JSON.stringify(r));

  // 2. Judge claims; server returns the mandatory watch list.
  r = await call(judgeTok, 'review-action', { action: 'claim', attempt_id: attemptA });
  if (r.status === 200 && r.body.claimed && Array.isArray(r.body.watch_list) && r.body.watch_list.length) {
    ok(`judge claimed; watch list has ${r.body.watch_list.length} windows`);
  } else die('claim failed', JSON.stringify(r));

  // 3. Decide with insufficient coverage → 422 watch_protocol_incomplete.
  r = await call(judgeTok, 'review-action', {
    action: 'decide', attempt_id: attemptA, decision: 'verified',
    watched: [{ part: 0, start_ms: 0, end_ms: 10_000 }], notes: '',
  });
  if (r.status === 422 && r.body.error === 'watch_protocol_incomplete') {
    ok(`incomplete coverage blocked (422, ${r.body.missing.length} windows missing)`);
  } else die('incomplete decide should 422', JSON.stringify(r));

  // 4. Decide with full coverage + adjustment (99 pull-ups) + note + judgments.
  r = await call(judgeTok, 'review-action', {
    action: 'decide', attempt_id: attemptA, decision: 'verified',
    watched: [{ part: 0, start_ms: 0, end_ms: 90_000 }],
    adjusted: { verified_pullups: 99 },
    rep_judgments: [{ idx: 5, verdict: 'confirmed' }, { idx: 11, verdict: 'overturned' }],
    notes: 'e2e: AI count confirmed on replay; one pull-up short of claim.',
  });
  if (r.status === 200 && r.body.decided === 'verified') ok('verified with adjustment + note');
  else die('decide failed', JSON.stringify(r));

  // 5. Final state assertions.
  const { data: a } = await sb.from('murph_attempts').select('*').eq('id', attemptA).single();
  if (a.tier === 'verified' && a.status === 'completed' && a.locked_at &&
      a.verified_pullups === 99 && a.verified_pushups === 200 && a.verified_squats === 300 &&
      a.submitted_to_leaderboard === true) ok('attempt A: tier=verified, locked, adjusted counts, on board');
  else die('final attempt state wrong', JSON.stringify(a));

  const { data: review } = await sb.from('reviews').select('*').eq('attempt_id', attemptA).single();
  if (review.decision === 'verified' && review.watched?.length && review.adjusted?.rep_judgments?.length === 2) {
    ok('review row: decision + watched log + rep judgments persisted');
  } else die('review row wrong', JSON.stringify(review));

  const { data: lb } = await sb.rpc('get_leaderboard', { p_board: 'all_time', p_verified_only: true, p_limit: 50, p_offset: 0 });
  const row = (lb || []).find((x) => x.id === attemptA || x.attempt_id === attemptA);
  if (row) ok(`leaderboard (verified-only): rank ${row.rank}, ${row.total_time_seconds}s`);
  else die('attempt A missing from verified-only leaderboard', JSON.stringify((lb || []).slice(0, 3)));

  console.log('\nALL SERVER-PROTOCOL CHECKS PASSED');
}

// ── edge: needs_info round-trip, claim race, claim expiry, appeal ─────
const JUDGE2 = { email: 'e2e-judge2@utrain.dev', password: 'E2ePass123!', name: 'E2E Judge Two' };

async function edge() {
  const athlete = await ensureUser(ATHLETE);
  const judge2 = await ensureUser(JUDGE2);
  await sb.from('reviewers').upsert({ user_id: judge2.id, role: 'judge' }, { onConflict: 'user_id' });
  // Drop previous edge attempts so reruns start clean (cascade removes children).
  await sb.from('murph_attempts').delete().eq('user_id', athlete.id).like('notes', '%C-edge%');
  const c = await seedAttempt(athlete.id, null, 'C-edge');
  const FULL = [{ part: 0, start_ms: 0, end_ms: 90_000 }];

  // Give C a real playable object: copy the shared 90 s test video, fix the row.
  const srcPath = process.env.E2E_VIDEO_SRC; // e.g. attempts/<attemptA>/part-0.mp4
  if (srcPath) {
    const { error: cpErr } = await sb.storage.from('murph-videos').copy(srcPath, `attempts/${c}/part-0.mp4`);
    if (cpErr && !/already exists/i.test(cpErr.message)) die('video copy', cpErr.message);
    await sb.from('attempt_videos').update({ storage_path: `attempts/${c}/part-0.mp4`, mime: 'video/mp4' })
      .eq('attempt_id', c).eq('part_index', 0);
  }

  const judgeTok = await signIn(JUDGE.email, JUDGE.password);
  const judge2Tok = await signIn(JUDGE2.email, JUDGE2.password);
  const athleteTok = await signIn(ATHLETE.email, ATHLETE.password);

  // 0. Anonymous is rejected.
  let r = await fetch(`${FUNCTIONS}/review-action`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', apikey: ANON_KEY },
    body: JSON.stringify({ action: 'claim', attempt_id: c }),
  });
  if (r.status === 401) ok('anon claim rejected (401)');
  else die('anon should 401', r.status);

  // 1. Concurrent claim race: exactly one should win.
  const [ra, rb] = await Promise.all([
    call(judgeTok, 'review-action', { action: 'claim', attempt_id: c }),
    call(judge2Tok, 'review-action', { action: 'claim', attempt_id: c }),
  ]);
  const wins = [ra, rb].filter((x) => x.status === 200 && x.body.claimed);
  if (wins.length === 1) ok('claim race: exactly one winner');
  else console.log(`⚠ claim race: ${wins.length} winners (${ra.status}/${rb.status}) — TOCTOU window, see SPEC-GAPS`);
  const winnerTok = ra.status === 200 ? judgeTok : judge2Tok;
  const loserTok = ra.status === 200 ? judge2Tok : judgeTok;

  // 2. needs_info round-trip: decide needs_info → athlete responds → requeued.
  r = await call(winnerTok, 'review-action', {
    action: 'decide', attempt_id: c, decision: 'needs_info',
    watched: FULL, notes: 'e2e: was the vest weighed?',
  });
  if (r.status === 200 && r.body.decided === 'needs_info') ok('needs_info decided');
  else die('needs_info decide failed', JSON.stringify(r));
  r = await call(athleteTok, 'review-action', { action: 'respond', attempt_id: c, text: 'No vest — no-vest division.' });
  let { data: cRow } = await sb.from('murph_attempts').select('status, needs_info_response').eq('id', c).single();
  if (r.status === 200 && cRow.status === 'submitted' && cRow.needs_info_response) ok('athlete responded; attempt requeued');
  else die('respond failed', JSON.stringify({ r, cRow }));

  // 3. Claim expiry: fresh claim, age it 31 min, other judge can claim.
  r = await call(winnerTok, 'review-action', { action: 'claim', attempt_id: c });
  if (r.status !== 200) die('re-claim after needs_info failed', JSON.stringify(r));
  r = await call(loserTok, 'review-action', { action: 'claim', attempt_id: c });
  if (r.status === 409 && r.body.error === 'claimed_by_other') ok('active claim locks out other judges (409)');
  else die('locked claim should 409', JSON.stringify(r));
  await sb.from('reviews').update({ claimed_at: new Date(Date.now() - 31 * 60_000).toISOString() })
    .eq('attempt_id', c).is('decided_at', null);
  r = await call(loserTok, 'review-action', { action: 'claim', attempt_id: c });
  if (r.status === 200 && r.body.claimed) ok('expired claim reclaimable by another judge');
  else die('expiry reclaim failed', JSON.stringify(r));

  // 4. Reject → athlete appeals → different reviewer verifies on appeal.
  r = await call(loserTok, 'review-action', {
    action: 'decide', attempt_id: c, decision: 'rejected',
    reject_reason: 'standards', watched: FULL, notes: 'e2e: systematic depth failure.',
  });
  if (r.status === 200 && r.body.decided === 'rejected') ok('rejected (standards)');
  else die('reject failed', JSON.stringify(r));
  ({ data: cRow } = await sb.from('murph_attempts').select('tier, submitted_to_leaderboard').eq('id', c).single());
  if (cRow.tier === 'rejected' && cRow.submitted_to_leaderboard === false) ok('rejection cleared board visibility');
  else die('reject state wrong', JSON.stringify(cRow));

  r = await call(athleteTok, 'review-action', { action: 'appeal', attempt_id: c });
  if (r.status === 200 && r.body.appealed) ok('athlete appealed');
  else die('appeal failed', JSON.stringify(r));

  // Same reviewer who rejected cannot take the appeal…
  r = await call(loserTok, 'review-action', { action: 'claim', attempt_id: c });
  if (r.status === 403 && r.body.error === 'appeal_requires_different_reviewer') ok('appeal routed away from original reviewer (403)');
  else die('appeal routing failed', JSON.stringify(r));
  // …but the other judge can, flagged as an appeal, and verifies.
  r = await call(winnerTok, 'review-action', { action: 'claim', attempt_id: c });
  if (r.status === 200 && r.body.is_appeal === true) ok('appeal claim by different reviewer (is_appeal)');
  else die('appeal claim failed', JSON.stringify(r));
  r = await call(winnerTok, 'review-action', {
    action: 'decide', attempt_id: c, decision: 'verified', watched: FULL,
    notes: 'e2e appeal: standards fine on second look.',
  });
  ({ data: cRow } = await sb.from('murph_attempts').select('tier, submitted_to_leaderboard').eq('id', c).single());
  if (r.status === 200 && cRow.tier === 'verified' && cRow.submitted_to_leaderboard === true) {
    ok('appeal verify restored tier + board visibility');
  } else die('appeal verify failed', JSON.stringify({ r, cRow }));

  // 5. video-url: judge gets a signed URL; access is logged.
  r = await call(judgeTok, 'video-url', { attempt_id: c, part: 0 });
  const { data: log } = await sb.from('video_access_log').select('*').eq('attempt_id', c);
  if (r.status === 200 && r.body.url && (log || []).length >= 1) ok(`video-url signed (${r.body.mime}); access logged (${log.length} rows)`);
  else die('video-url failed', JSON.stringify({ status: r.status, logged: log?.length }));

  console.log('\nALL EDGE-CASE CHECKS DONE');
}

// ── admin: admin-action matrix, labels export, delete-while-in-review ─
const ADMIN = { email: 'e2e-admin@utrain.dev', password: 'E2ePass123!', name: 'E2E Admin' };

async function admin(attemptC) {
  const adminUser = await ensureUser(ADMIN);
  await sb.from('reviewers').upsert({ user_id: adminUser.id, role: 'admin' }, { onConflict: 'user_id' });
  const adminTok = await signIn(ADMIN.email, ADMIN.password);
  const judgeTok = await signIn(JUDGE.email, JUDGE.password);
  const athleteTok = await signIn(ATHLETE.email, ATHLETE.password);

  // 1. Judges are NOT admins: admin-action and export-labels both 403.
  let r = await call(judgeTok, 'admin-action', { action: 'hide', attempt_id: attemptC, reason: 'x' });
  if (r.status === 403) ok('admin-action rejects judge (403)');
  else die('judge should not pass admin-action', JSON.stringify(r));
  r = await call(judgeTok, 'export-labels', {});
  if (r.status === 403) ok('export-labels rejects judge (403)');
  else die('judge should not pass export-labels', JSON.stringify(r));

  // 2. Hide → board flag + visibility off; unhide → restored.
  r = await call(adminTok, 'admin-action', { action: 'hide', attempt_id: attemptC, reason: 'e2e moderation check' });
  let { data: c } = await sb.from('murph_attempts').select('submitted_to_leaderboard, flags').eq('id', attemptC).single();
  const hiddenFlag = (c.flags || []).find((f) => f.code === 'ADMIN_HIDDEN');
  if (r.status === 200 && c.submitted_to_leaderboard === false && hiddenFlag?.detail?.reason === 'e2e moderation check') {
    ok('hide: off board + ADMIN_HIDDEN flag with reason');
  } else die('hide failed', JSON.stringify({ r, c }));
  r = await call(adminTok, 'admin-action', { action: 'unhide', attempt_id: attemptC });
  ({ data: c } = await sb.from('murph_attempts').select('submitted_to_leaderboard, flags').eq('id', attemptC).single());
  if (r.status === 200 && c.submitted_to_leaderboard === true && !(c.flags || []).some((f) => f.code === 'ADMIN_HIDDEN')) {
    ok('unhide: flag removed, visibility restored (verified tier, no other blocks)');
  } else die('unhide failed', JSON.stringify({ r, c }));

  // 3. Strike reset round-trips.
  r = await call(adminTok, 'admin-action', { action: 'reset_strikes', user_id: (await sb.auth.admin.listUsers({ perPage: 1000 })).data.users.find((u) => u.email === ATHLETE.email).id });
  if (r.status === 200) ok('reset_strikes (200)');
  else die('reset_strikes failed', JSON.stringify(r));

  // 4. Labels export for the training-consented, decided attempt C —
  //    validate the artifact against docs/labels-format.md invariants.
  r = await call(adminTok, 'export-labels', { attempt_id: attemptC });
  if (r.status === 200 && r.body.exported_segments >= 3) ok(`export-labels: ${r.body.exported_segments} segments exported`);
  else die('export-labels failed', JSON.stringify(r));
  const { data: blob, error: dlErr } = await sb.storage.from('murph-derived').download(`labels/${attemptC}/segment-0.json`);
  if (dlErr) die('label download', dlErr.message);
  const label = JSON.parse(await blob.text());
  const repKeys = ['idx', 't', 'exercise', 'video_part', 'video_offset_ms', 'accepted', 'norep_reason', 'confidence', 'advisory', 'reviewer_judgment'];
  const shapeOk = label.schema_version === 'labels-v1'
    && ['pullups', 'pushups', 'squats'].includes(label.segment.exercise)
    && label.rep_events.every((e) => repKeys.every((k) => k in e))
    && label.rep_events.every((e) => e.video_offset_ms >= label.segment.video_offset_start_ms && e.video_offset_ms <= label.segment.video_offset_end_ms);
  if (shapeOk) ok('exported label validates against labels-format.md (labels-v1)');
  else die('label shape invalid', JSON.stringify(label).slice(0, 400));

  // 5. Deletion while in_review (gate 2.5 #4): athlete deletes → row gone,
  //    storage gone, queue entry vanishes.
  const d = await seedAttempt((await sb.auth.admin.listUsers({ perPage: 1000 })).data.users.find((u) => u.email === ATHLETE.email).id, null, 'D-delete');
  if (process.env.E2E_VIDEO_SRC) {
    await sb.storage.from('murph-videos').copy(process.env.E2E_VIDEO_SRC, `attempts/${d}/part-0.mp4`);
    await sb.from('attempt_videos').update({ storage_path: `attempts/${d}/part-0.mp4`, mime: 'video/mp4' }).eq('attempt_id', d).eq('part_index', 0);
  }
  r = await call(judgeTok, 'review-action', { action: 'claim', attempt_id: d });
  if (r.status !== 200) die('claim D failed', JSON.stringify(r));
  r = await call(athleteTok, 'delete-attempt', { attempt_id: d });
  // §9.4 semantics: tombstoned (not hard-deleted), PII cleared, off queue/board;
  // reviews anonymized to {decision, date}; storage + derived rows removed.
  const { data: dRow } = await sb.from('murph_attempts').select('status, submitted_to_leaderboard, display_name_snapshot').eq('id', d).maybeSingle();
  const { data: objs } = await sb.storage.from('murph-videos').list(`attempts/${d}`);
  const { data: dReviews } = await sb.from('reviews').select('decision, notes, watched, adjusted').eq('attempt_id', d);
  const { data: dReps } = await sb.from('attempt_rep_events').select('idx').eq('attempt_id', d);
  const tombstoned = r.status === 200 && dRow
    && dRow.status === 'abandoned' && dRow.submitted_to_leaderboard === false && dRow.display_name_snapshot === null
    && (!objs || objs.length === 0)
    && (dReviews || []).every((x) => x.notes === null && x.watched === null && x.adjusted === null)
    && (dReps || []).length === 0;
  if (tombstoned) ok('delete-while-in-review: tombstoned, PII cleared, storage + rep ledger gone, reviews anonymized');
  else die('delete-while-in-review failed', JSON.stringify({ status: r.status, dRow, objs: objs?.length, dReviews, reps: dReps?.length }));

  console.log('\nALL ADMIN/EXPORT/DELETE CHECKS DONE');
}

const [phase, arg] = process.argv.slice(2);
if (phase === 'seed') await seed();
else if (phase === 'drive' && arg) await drive(arg);
else if (phase === 'edge') await edge();
else if (phase === 'admin' && arg) await admin(arg);
else { console.error('usage: seed | drive <attemptA_id> | edge | admin <attemptC_id>'); process.exit(1); }
