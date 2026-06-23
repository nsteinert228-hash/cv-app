// leaderboard2.js — the leaderboard home (Spec §4.1, §8). Board selector
// (all-time / event / 30-day), division filters (vest, partition, sex, bracket,
// country) + verified-only toggle, ✓/pending badges, neutral extraordinary-time
// marker, ties (shared rank), pagination via the get_leaderboard RPC. Tapping a
// row opens the public attempt page. a11y floor: ≥44px targets, labeled.
import * as data from './murphData.js';
import { BRAND, TAGLINE } from './brand.js';
import { isExtraordinaryUnreviewed } from './plausibility.js';

const PAGE = 50;

export async function mountBoard(container, ctx) {
  const events = await data.getEvents().catch(() => []);
  const state = { board: 'all_time', event: events[0]?.slug || null, vest: null, partition: null, sex: null, bracket: null, country: null, verifiedOnly: false, offset: 0 };
  let entries = [];
  let total = 0;

  container.innerHTML = `
    <section class="view">
      <div class="hero">
        <h1 class="hero-title">${esc(BRAND)}</h1>
        <p class="hero-sub">${esc(TAGLINE)}</p>
        <div class="cta-row">
          <button class="btn btn-primary btn-lg" id="ctaRecord" type="button">Record Murph</button>
          <button class="btn btn-ghost btn-lg" id="ctaLog" type="button">Log a time</button>
        </div>
      </div>

      <div class="lb-filters" role="group" aria-label="Board">
        <button class="lb-filter active" data-board="all_time">All-time</button>
        ${events[0] ? `<button class="lb-filter" data-board="event">${esc(events[0].name)}</button>` : ''}
        <button class="lb-filter" data-board="rolling_30d">Last 30 days</button>
      </div>
      <div class="lb-filters" role="group" aria-label="Filters">
        <select class="lb-filter" id="fVest" aria-label="Vest division"><option value="">All vests</option><option value="rx">Vest (Rx)</option><option value="light">Vest (light)</option><option value="none">No vest</option></select>
        <select class="lb-filter" id="fPartition" aria-label="Partition"><option value="">Any partition</option><option value="partitioned">Partitioned</option><option value="unbroken">Unbroken</option></select>
        <select class="lb-filter" id="fSex" aria-label="Sex"><option value="">All</option><option value="M">Men</option><option value="F">Women</option></select>
        <select class="lb-filter" id="fBracket" aria-label="Age bracket"><option value="">All ages</option>${['open', '35-39', '40-44', '45-49', '50-54', '55+'].map((b) => `<option value="${b}">${b}</option>`).join('')}</select>
        <input class="lb-filter" id="fCountry" placeholder="Country (e.g. US)" aria-label="Country" maxlength="2" style="width:120px">
        <label class="lb-filter" style="display:inline-flex;gap:6px;align-items:center"><input type="checkbox" id="fVerified"> Verified only</label>
      </div>

      <div id="lbStatus" class="muted" aria-live="polite" style="margin:var(--space-3) 0"></div>
      <div class="lb-table" id="lbTable" role="list"></div>
      <button class="btn btn-ghost btn-block mt-4" id="lbMore" type="button" hidden>Load more</button>
    </section>`;

  container.querySelector('#ctaRecord').addEventListener('click', () => ctx.navigate('record'));
  container.querySelector('#ctaLog').addEventListener('click', () => ctx.navigate('log'));

  const tableEl = container.querySelector('#lbTable');
  const statusEl = container.querySelector('#lbStatus');
  const moreBtn = container.querySelector('#lbMore');

  async function load(reset = true) {
    if (reset) { state.offset = 0; entries = []; }
    statusEl.textContent = 'Loading…';
    try {
      const res = await data.getLeaderboard({
        board: state.board, event: state.board === 'event' ? state.event : null,
        vest: state.vest, partition: state.partition, sex: state.sex, bracket: state.bracket,
        country: state.country, verifiedOnly: state.verifiedOnly, limit: PAGE, offset: state.offset,
      });
      total = res.total;
      entries = reset ? res.entries : entries.concat(res.entries);
    } catch (err) {
      statusEl.innerHTML = `<span class="field-error">Couldn’t load the board: ${esc(err.message)}</span>`;
      return;
    }
    render();
  }

  function render() {
    statusEl.textContent = total === 0 ? '' : `${total} athlete${total === 1 ? '' : 's'}`;
    if (!entries.length) {
      tableEl.innerHTML = `<div class="empty-state"><h3>No entries yet</h3><p class="muted">Be the first — log a time in 60 seconds.</p></div>`;
      moreBtn.hidden = true;
      return;
    }
    tableEl.innerHTML = entries.map(rowHtml).join('');
    tableEl.querySelectorAll('[data-attempt]').forEach((el) => el.addEventListener('click', () => ctx.navigate(`attempt/${el.dataset.attempt}`)));
    moreBtn.hidden = entries.length >= total;
  }

  function rowHtml(e) {
    const me = ctx.user && e.user_id === ctx.user.id;
    const rankCls = e.rank <= 3 ? `lb-rank-${e.rank}` : '';
    const badge = e.tier === 'verified'
      ? '<span class="chip chip-verified">✓ Verified</span>'
      : e.tier === 'verified_pending'
        ? '<span class="chip chip-pending">Review pending</span>'
        : '<span class="chip chip-honor">Honor</span>';
    const extraordinary = isExtraordinaryUnreviewed(e.tier, e.flags || []) ? '<span class="chip chip-extraordinary" title="Unreviewed extraordinary time">⚠ Unreviewed</span>' : '';
    return `
      <div class="lb-row ${me ? 'lb-row-me' : ''}" role="listitem" tabindex="0" data-attempt="${esc(e.attempt_id)}" aria-label="Rank ${e.rank}, ${esc(e.display_name)}, ${esc(e.total_time_formatted)}">
        <div class="lb-rank ${rankCls}">${e.rank}</div>
        <div class="lb-name-col">
          <span class="lb-name">${esc(e.display_name || 'Anonymous')}${me ? ' <span class="chip chip-verified">YOU</span>' : ''}</span>
          <span class="lb-chips">${divisionChips(e)} ${badge} ${extraordinary}</span>
        </div>
        <div class="lb-time">${esc(e.total_time_formatted)}</div>
      </div>`;
  }

  // Wire filters.
  container.querySelectorAll('[data-board]').forEach((b) => b.addEventListener('click', () => {
    container.querySelectorAll('[data-board]').forEach((x) => x.classList.remove('active'));
    b.classList.add('active');
    state.board = b.dataset.board; load();
  }));
  const bind = (id, key, transform = (v) => v || null) => container.querySelector(id).addEventListener('change', (e) => { state[key] = transform(e.target.value); load(); });
  bind('#fVest', 'vest'); bind('#fPartition', 'partition'); bind('#fSex', 'sex'); bind('#fBracket', 'bracket');
  container.querySelector('#fCountry').addEventListener('change', (e) => { state.country = e.target.value.trim().toUpperCase() || null; load(); });
  container.querySelector('#fVerified').addEventListener('change', (e) => { state.verifiedOnly = e.target.checked; load(); });
  moreBtn.addEventListener('click', () => { state.offset += PAGE; load(false); });

  await load();
  return () => {};
}

function divisionChips(e) {
  const chips = [];
  if (e.vest_division === 'rx') chips.push('<span class="chip chip-vest">Vest Rx</span>');
  else if (e.vest_division === 'light') chips.push(`<span class="chip chip-vest">Vest ${e.vest_weight_lb ? Math.round(e.vest_weight_lb) + 'lb' : 'light'}</span>`);
  if (e.division_partition === 'unbroken') chips.push('<span class="chip">Unbroken</span>');
  if (e.country) chips.push(`<span class="chip">${esc(e.country)}</span>`);
  return chips.join(' ');
}

function esc(s) { const d = document.createElement('div'); d.textContent = s == null ? '' : String(s); return d.innerHTML; }
