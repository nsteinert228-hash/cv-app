// consent.js — consent ledger client (Spec §9.2). Append-only writes to the
// `consents` table; latest row per kind wins. Copy/versions come from
// consentCopy.js (the lawyer-editable file).
import { getSupabaseClient } from './supabase.js';
import { CONSENT, CONSENT_KINDS } from './consentCopy.js';

async function _session() {
  const client = getSupabaseClient();
  if (!client) return null;
  const { data: { session } } = await client.auth.getSession();
  return session;
}

// Current consent state: { tos, video_license, training_data } booleans +
// the version each was granted at. Latest row per kind wins.
export async function getConsentState() {
  const client = getSupabaseClient();
  const session = await _session();
  if (!client || !session) return { tos: false, video_license: false, training_data: false, versions: {} };

  const { data } = await client
    .from('consents')
    .select('kind, granted, version, created_at')
    .eq('user_id', session.user.id)
    .order('created_at', { ascending: false });

  const state = { tos: false, video_license: false, training_data: false, versions: {} };
  const seen = new Set();
  for (const row of data || []) {
    if (seen.has(row.kind)) continue;        // first (latest) row per kind wins
    seen.add(row.kind);
    state[row.kind] = row.granted;
    state.versions[row.kind] = row.version;
  }
  return state;
}

// Append a consent grant/revocation. version defaults to the current copy.
export async function setConsent(kind, granted) {
  if (!CONSENT_KINDS.includes(kind)) throw new Error(`unknown consent kind ${kind}`);
  const client = getSupabaseClient();
  const session = await _session();
  if (!client || !session) throw new Error('Not authenticated');
  const version = CONSENT[kind].version;
  const { error } = await client.from('consents').insert({
    user_id: session.user.id, kind, version, granted: !!granted,
  });
  if (error) throw error;
  return { kind, granted: !!granted, version };
}

// Record the required signup consents (TOS + video license) in one shot.
export async function grantSignupConsents() {
  await setConsent('tos', true);
  await setConsent('video_license', true);
}

export async function hasRequiredConsents() {
  const s = await getConsentState();
  return s.tos && s.video_license;
}
