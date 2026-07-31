// Murph data layer — Supabase CRUD for murph_attempts + user_profiles
import { getSupabaseClient, SUPABASE_URL, SUPABASE_ANON_KEY } from './supabase.js';

const FUNCTIONS_BASE = `${SUPABASE_URL}/functions/v1`;

async function _getSession() {
  const client = getSupabaseClient();
  if (!client) return null;
  const { data: { session } } = await client.auth.getSession();
  return session;
}

async function _callEdgeFunction(name, body = {}) {
  const session = await _getSession();
  if (!session) throw new Error('Not authenticated');
  const res = await fetch(`${FUNCTIONS_BASE}/${name}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${session.access_token}`,
      'apikey': SUPABASE_ANON_KEY,
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Edge function ${name} failed: ${text}`);
  }
  return res.json();
}

// ── User Profiles ──

export async function getProfile() {
  const client = getSupabaseClient();
  if (!client) return null;
  const session = await _getSession();
  if (!session) return null;
  const { data } = await client
    .from('user_profiles')
    .select('*')
    .eq('user_id', session.user.id)
    .maybeSingle();
  return data;
}

export async function upsertProfile(displayName) {
  return updateProfile({ display_name: displayName });
}

// General profile upsert (display_name, sex, birthdate, country, units, …).
export async function updateProfile(fields) {
  const client = getSupabaseClient();
  if (!client) throw new Error('Supabase not configured');
  const session = await _getSession();
  if (!session) throw new Error('Not authenticated');
  const { data, error } = await client
    .from('user_profiles')
    .upsert({ user_id: session.user.id, ...fields, updated_at: new Date().toISOString() }, { onConflict: 'user_id' })
    .select()
    .single();
  if (error) throw error;
  return data;
}

// ── Events (public read) ──
export async function getEvents() {
  const client = getSupabaseClient();
  if (!client) return [];
  const { data } = await client.from('events').select('*').order('starts_at', { ascending: false });
  return data || [];
}

// ── Honor quick-log (Spec §4.4) — owner insert, immediately on the board ──
export async function createHonorAttempt(fields) {
  const client = getSupabaseClient();
  if (!client) throw new Error('Supabase not configured');
  const session = await _getSession();
  if (!session) throw new Error('Not authenticated');
  const { data, error } = await client
    .from('murph_attempts')
    .insert({
      user_id: session.user.id,
      tier: 'honor', status: 'completed', run_source: 'none',
      submitted_to_leaderboard: true,
      ...fields,
    })
    .select()
    .single();
  if (error) throw error;
  return data;
}

// ── Public attempt page (Spec §4.2) — RLS gates visibility ──
export async function getPublicAttempt(id) {
  const client = getSupabaseClient();
  if (!client) return null;
  const { data } = await client.from('murph_attempts').select('*').eq('id', id).maybeSingle();
  return data;
}

// Map polyline for a leg — returns samples only for owner/reviewer or an
// opted-in public attempt (SECURITY DEFINER RPC; never a public table read).
export async function getAttemptMap(attemptId, leg) {
  const client = getSupabaseClient();
  if (!client) return null;
  const { data, error } = await client.rpc('get_attempt_map', { p_attempt_id: attemptId, p_leg: leg });
  if (error) return null;
  return data;
}

// ── Deletion & export (Spec §9.4) — edge functions, not client best-effort ──
export async function deleteAttempt(attemptId) {
  return _callEdgeFunction('delete-attempt', { attempt_id: attemptId });
}

export async function exportMyData() {
  return _callEdgeFunction('export-my-data', {});
}

// ── Murph Attempts ──

export async function createAttempt(startedAt) {
  const client = getSupabaseClient();
  if (!client) throw new Error('Supabase not configured');
  const session = await _getSession();
  if (!session) throw new Error('Not authenticated');
  const { data, error } = await client
    .from('murph_attempts')
    .insert({
      user_id: session.user.id,
      started_at: startedAt,
      status: 'in_progress',
    })
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function updateAttempt(id, updates) {
  const client = getSupabaseClient();
  if (!client) throw new Error('Supabase not configured');
  const { data, error } = await client
    .from('murph_attempts')
    .update({ ...updates, updated_at: new Date().toISOString() })
    .eq('id', id)
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function getAttempt(id) {
  const client = getSupabaseClient();
  if (!client) return null;
  const { data } = await client
    .from('murph_attempts')
    .select('*')
    .eq('id', id)
    .single();
  return data;
}

export async function getMyAttempts() {
  const client = getSupabaseClient();
  if (!client) return [];
  const session = await _getSession();
  if (!session) return [];
  const { data } = await client
    .from('murph_attempts')
    .select('*')
    .eq('user_id', session.user.id)
    .order('created_at', { ascending: false });
  return data || [];
}

export async function abandonAttempt(id) {
  return updateAttempt(id, { status: 'abandoned' });
}

// ── Attempt children persistence (Spec §6.1 owner-manage RLS) ──
// The session journal is local-first; these push the final artifacts to the
// server at submit time so finalize-submission and the review console can see
// them. All idempotent (upsert on each table's UNIQUE key) so the My-Attempts
// resume path can safely re-run them.

export async function upsertGpsTracks(attemptId, legResults) {
  const client = getSupabaseClient();
  if (!client) throw new Error('Supabase not configured');
  const rows = [];
  for (const leg of [1, 2]) {
    const r = legResults[leg];
    if (!r) continue;
    rows.push({
      attempt_id: attemptId, leg,
      distance_m: r.distanceM, duration_seconds: r.durationS,
      sample_count: r.sampleCount, rejected_count: r.rejectedCount,
      samples: r.samples || [], flags: r.flags || [],
    });
  }
  if (!rows.length) return [];
  const { data, error } = await client.from('gps_tracks')
    .upsert(rows, { onConflict: 'attempt_id,leg' }).select('leg');
  if (error) throw error;
  return data;
}

export async function upsertSegments(attemptId, segments) {
  const client = getSupabaseClient();
  if (!client) throw new Error('Supabase not configured');
  const rows = (segments || []).filter((s) => s.ended_at).map((s) => ({
    attempt_id: attemptId, seq: s.seq, exercise: s.exercise,
    started_at: s.started_at, ended_at: s.ended_at,
    video_part: s.video_part ?? 0,
    video_offset_start_ms: s.video_offset_start_ms ?? null,
    video_offset_end_ms: s.video_offset_end_ms ?? null,
    ai_reps: s.ai_reps ?? 0, ai_norep_count: s.ai_norep_count ?? 0,
    pose_quality: s.pose_quality ?? null,
  }));
  if (!rows.length) return [];
  const { data, error } = await client.from('attempt_segments')
    .upsert(rows, { onConflict: 'attempt_id,seq' }).select('seq');
  if (error) throw error;
  return data;
}

export async function upsertRepEvents(attemptId, repEvents) {
  const client = getSupabaseClient();
  if (!client) throw new Error('Supabase not configured');
  const rows = (repEvents || []).map((e, idx) => ({
    attempt_id: attemptId, idx,
    t: e.t ?? null, exercise: e.exercise,
    video_part: e.video_part ?? null, video_offset_ms: e.video_offset_ms ?? null,
    accepted: !!e.accepted, norep_reason: e.norep_reason ?? null,
    confidence: e.confidence ?? null, advisory: e.advisory ?? null,
  })).filter((r) => ['pullups', 'pushups', 'squats'].includes(r.exercise));
  if (!rows.length) return [];
  const { data, error } = await client.from('attempt_rep_events')
    .upsert(rows, { onConflict: 'attempt_id,idx' }).select('idx');
  if (error) throw error;
  return data;
}

// ── Review actions (Spec §7) ──
export async function reviewAction(payload) {
  return _callEdgeFunction('review-action', payload);
}

export async function getVideoUrl(attemptId, part) {
  return _callEdgeFunction('video-url', { attempt_id: attemptId, part });
}

// ── Review console reads (Spec §7.2, §7.3) ──
// All of these ride the reviewer-read RLS policies from 013/016 — a
// non-reviewer gets empty results, not errors, so callers gate on role first.

// The caller's reviewers row ('judge' | 'admin'), or null (self-read RLS).
export async function getMyReviewerRole() {
  const client = getSupabaseClient();
  if (!client) return null;
  const session = await _getSession();
  if (!session) return null;
  const { data } = await client
    .from('reviewers').select('role').eq('user_id', session.user.id).maybeSingle();
  return data ? data.role : null;
}

// Queue: submitted/in_review attempts oldest-first (§7.2), plus each
// attempt's reviews so the console can show claim locks and appeal state.
export async function getReviewQueue() {
  const client = getSupabaseClient();
  if (!client) return [];
  const { data: attempts } = await client
    .from('murph_attempts')
    .select('*')
    .in('status', ['submitted', 'in_review'])
    .neq('tier', 'honor')
    .order('server_finished_at', { ascending: true, nullsFirst: false })
    .order('created_at', { ascending: true });
  if (!attempts || !attempts.length) return [];
  const { data: reviews } = await client
    .from('reviews')
    .select('*')
    .in('attempt_id', attempts.map((a) => a.id));
  const byAttempt = new Map();
  for (const r of reviews || []) {
    if (!byAttempt.has(r.attempt_id)) byAttempt.set(r.attempt_id, []);
    byAttempt.get(r.attempt_id).push(r);
  }
  return attempts.map((a) => ({ ...a, reviews: byAttempt.get(a.id) || [] }));
}

// Everything the review workspace needs for one attempt, in one round trip.
export async function getAttemptChildren(attemptId) {
  const client = getSupabaseClient();
  if (!client) return null;
  const [segments, repEvents, videos, reviews, tracks] = await Promise.all([
    client.from('attempt_segments').select('*').eq('attempt_id', attemptId).order('seq'),
    client.from('attempt_rep_events').select('*').eq('attempt_id', attemptId).order('idx'),
    client.from('attempt_videos').select('*').eq('attempt_id', attemptId).order('part_index'),
    client.from('reviews').select('*').eq('attempt_id', attemptId).order('claimed_at', { ascending: false }),
    // meta only — samples stay behind the get_attempt_map RPC
    client.from('gps_tracks').select('leg, distance_m, duration_seconds, sample_count, rejected_count, flags').eq('attempt_id', attemptId).order('leg'),
  ]);
  return {
    segments: segments.data || [],
    repEvents: repEvents.data || [],
    videos: videos.data || [],
    reviews: reviews.data || [],
    tracks: tracks.data || [],
  };
}

// ── Admin panel (Spec §4.8, §8.6) ──
// Table ops ride the is_admin() RLS policies from 013; privileged moves
// (hide/ban/strikes) go through the admin-action edge function.

export async function adminAction(payload) {
  return _callEdgeFunction('admin-action', payload);
}

// Any signed-in user may report an entry (§8.6).
export async function reportEntry(attemptId, reason) {
  const client = getSupabaseClient();
  if (!client) throw new Error('Supabase not configured');
  const session = await _getSession();
  if (!session) throw new Error('Not authenticated');
  const { error } = await client.from('entry_reports').insert({
    attempt_id: attemptId, reporter_id: session.user.id, reason: String(reason).slice(0, 500),
  });
  if (error) throw error;
}

export async function getReports() {
  const client = getSupabaseClient();
  if (!client) return [];
  const { data } = await client
    .from('entry_reports')
    .select('*, murph_attempts(id, user_id, display_name_snapshot, total_time_seconds, tier, submitted_to_leaderboard, flags)')
    .order('created_at', { ascending: true });
  return data || [];
}

export async function resolveReport(reportId, resolution) {
  const client = getSupabaseClient();
  if (!client) throw new Error('Supabase not configured');
  const session = await _getSession();
  const { error } = await client.from('entry_reports')
    .update({ resolution: String(resolution).slice(0, 500), resolved_by: session?.user?.id })
    .eq('id', reportId);
  if (error) throw error;
}

export async function listReviewers() {
  const client = getSupabaseClient();
  if (!client) return [];
  const { data: rows } = await client.from('reviewers').select('*').order('created_at');
  if (!rows || !rows.length) return [];
  const { data: profiles } = await client
    .from('user_profiles').select('user_id, display_name')
    .in('user_id', rows.map((r) => r.user_id));
  const names = new Map((profiles || []).map((p) => [p.user_id, p.display_name]));
  return rows.map((r) => ({ ...r, display_name: names.get(r.user_id) || null }));
}

export async function upsertReviewer(userId, role) {
  const client = getSupabaseClient();
  if (!client) throw new Error('Supabase not configured');
  const session = await _getSession();
  const { error } = await client.from('reviewers')
    .upsert({ user_id: userId, role, added_by: session?.user?.id }, { onConflict: 'user_id' });
  if (error) throw error;
}

export async function removeReviewer(userId) {
  const client = getSupabaseClient();
  if (!client) throw new Error('Supabase not configured');
  const { error } = await client.from('reviewers').delete().eq('user_id', userId);
  if (error) throw error;
}

export async function searchProfiles(q) {
  const client = getSupabaseClient();
  if (!client) return [];
  const { data } = await client
    .from('user_profiles')
    .select('user_id, display_name, integrity_strikes, created_at')
    .ilike('display_name', `%${q}%`)
    .limit(20);
  return data || [];
}

export async function getAppConfig() {
  const client = getSupabaseClient();
  if (!client) return [];
  const { data } = await client.from('app_config').select('*').order('key');
  return data || [];
}

export async function setAppConfig(key, value) {
  const client = getSupabaseClient();
  if (!client) throw new Error('Supabase not configured');
  const { error } = await client.from('app_config').update({ value }).eq('key', key);
  if (error) throw error;
}

export async function upsertEvent(fields) {
  const client = getSupabaseClient();
  if (!client) throw new Error('Supabase not configured');
  const { error } = await client.from('events').upsert(fields, { onConflict: 'slug' });
  if (error) throw error;
}

// ── Session engine edge functions (Spec §5.1, §6.4) ──
// session-event records server timestamps + guards duplicate sessions (E2);
// finalize-submission runs plausibility, denormalizes, sets tier/visibility.
export async function sessionEvent(payload) {
  return _callEdgeFunction('session-event', payload);
}

export async function finalizeSubmission(payload) {
  return _callEdgeFunction('finalize-submission', payload);
}

// ── Leaderboard ──
// Points at the `get_leaderboard` RPC (migration 013, Spec §6.2). The old
// `murph-leaderboard` and `murph-match-miles` edge functions are DEPRECATED
// (Garmin mile-matching dropped from MVP per Spec §1 decision 4 / §2.1);
// their code remains in git history. `matchMiles()`/`triggerGarminSync()`
// call paths are removed.
//
// Accepts the v2 filter object; also tolerates a legacy period string from
// the shelved `murphLeaderboard.js` (mapped to a v2 board, degraded display).
export async function getLeaderboard(opts = {}) {
  const client = getSupabaseClient();
  if (!client) return { entries: [], total: 0 };

  if (typeof opts === 'string') {
    opts = { board: opts === 'all' ? 'all_time' : 'rolling_30d' };
  }
  const {
    board = 'all_time', event = null, vest = null, partition = null,
    sex = null, bracket = null, country = null,
    verifiedOnly = false, limit = 50, offset = 0,
  } = opts;

  const { data, error } = await client.rpc('get_leaderboard', {
    p_board: board, p_event: event, p_vest: vest, p_partition: partition,
    p_sex: sex, p_bracket: bracket, p_country: country,
    p_verified_only: verifiedOnly, p_limit: limit, p_offset: offset,
  });
  if (error) throw error;

  const rows = data || [];
  const total = rows.length ? Number(rows[0].total_count) : 0;
  const entries = rows.map((r) => ({
    ...r,
    verified: r.tier === 'verified',
    pending: r.tier === 'verified_pending',
    total_time_formatted: formatDuration(r.total_time_seconds),
  }));
  return { entries, total };
}

export function formatDuration(seconds) {
  if (seconds == null) return '--';
  const s = Math.round(Number(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(ss)}` : `${m}:${pad(ss)}`;
}
