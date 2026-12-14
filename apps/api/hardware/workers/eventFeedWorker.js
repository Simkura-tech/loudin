'use strict';

/**
 * Event feed worker — the pull side of webhooks, for every hardware provider.
 *
 * For each provider connection (an account's own credential, or a platform
 * fallback) it long-polls the adapter's event feed
 * (adapter.events.feed.poll) with a persisted cursor and feeds each event
 * through the same pipeline the webhook receivers use (routes/webhooks.js
 * insertEvent). Feed and webhook events are interchangeable and dedupe
 * against each other on the event id.
 *
 * Why it exists: a fork needs no public URL, no inbound port, no signing
 * secret and no webhook registration to get live device events — the
 * frictionless default. Webhooks (SIMKURA_EVENTS=webhook) are for push
 * latency when an HTTPS endpoint can be exposed.
 *
 * One loop and one cursor per connection (a Simkura key reaches only its own
 * end user's devices). Cursors live in platform_config
 * (providerCredentials.cursorKey) and are saved AFTER a page is processed
 * (at-least-once; the ingest is idempotent). A fresh start asks the provider
 * for "now" (cursor null) and does not replay history. When a cursor has
 * outlived the provider's retention, the adapter's resumeFrom() says where to
 * pick up.
 *
 * Runs inline in the API process (like the discovery and state-sync
 * workers). Only ONE API process should run it per credential — two would
 * just double-fetch (harmless, deduped) rather than corrupt anything.
 */

const db = require('../../database/db');
const credentials = require('../../services/tenancy/providerCredentials');

// Back-compat name of the original (Simkura platform-key) cursor.
const CURSOR_KEY = 'simkura_event_cursor';

const WAIT_MS      = parseInt(process.env.SIMKURA_EVENT_FEED_WAIT_MS, 10) || 20000; // long-poll, ≤ 25000
const PAGE_SIZE    = parseInt(process.env.SIMKURA_EVENT_FEED_LIMIT, 10)   || 100;
const IDLE_MS      = parseInt(process.env.SIMKURA_EVENT_FEED_IDLE_MS, 10) || 5000;  // pause after a fast empty reply
const ERROR_MIN_MS = 2000;
const ERROR_MAX_MS = 60000;
const UNCONFIGURED_MS = 30000;

let running = false;
let generation = 0;      // bumped by start()/stop() so a stale loop exits
const wakers = new Set(); // resolve every pending sleep early (stop())

// Live state for the Integrations page (in-memory; resets on restart).
const state = {
  startedAt: null,
  lastPollAt: null,      // last poll attempt finished (ok or not)
  lastOkAt: null,
  lastEventAt: null,     // last time a poll actually ingested something
  lastError: null,
  ingested: 0,           // events ingested since start
  sources: 0,            // keys currently being followed
};

function sleep(ms) {
  return new Promise((resolve) => {
    const done = () => { clearTimeout(t); wakers.delete(done); resolve(); };
    const t = setTimeout(done, ms);
    wakers.add(done);
  });
}

async function loadCursor(cursorKey = CURSOR_KEY) {
  const { rows } = await db.query(`SELECT value FROM platform_config WHERE key = $1`, [cursorKey]);
  return rows[0]?.value || null;
}

async function saveCursor(cursor, cursorKey = CURSOR_KEY) {
  await db.query(
    `INSERT INTO platform_config (key, value, updated_at)
     VALUES ($1, $2, CURRENT_TIMESTAMP)
     ON CONFLICT (key) DO UPDATE
       SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
    [cursorKey, cursor]
  );
}

/** The webhook pipeline, required lazily (routes/webhooks pulls in express). */
function ingest() {
  return require('../../routes/webhooks')._internal;
}

/**
 * One poll of one connection. `source` is a credentials.listSources() entry
 * ({ adapter, ctx, provider, cursorKey }). Returns { count, hasMore }:
 *   count   — events ingested
 *   hasMore — more were already waiting; call again immediately
 */
async function pollOnce(source, { wait = WAIT_MS, isStale = () => false } = {}) {
  const { adapter, ctx, provider = adapter.id, cursorKey = CURSOR_KEY } = source;
  const stored = await loadCursor(cursorKey);

  let page;
  try {
    page = await adapter.events.feed.poll(ctx, stored, { wait, limit: PAGE_SIZE });
  } catch (err) {
    const resume = adapter.events.feed.resumeFrom?.(err);
    if (resume) {
      console.warn(`[event-feed] ${provider}: cursor expired — resuming from the oldest retained event; older events are gone`);
      await saveCursor(resume, cursorKey);
      return { count: 0, hasMore: true };
    }
    throw err;
  }

  const { insertEvent } = ingest();
  let count = 0;
  for (const event of page.events || []) {
    if (!event?.event_type) continue;
    // Event ids are only unique within a provider; namespace all but Simkura's
    // (whose ids predate providers and must keep matching webhook deliveries).
    const e = provider === 'simkura' || event.event_id == null
      ? event : { ...event, event_id: `${provider}:${event.event_id}` };
    try {
      await insertEvent(e);
      count += 1;
    } catch (err) {
      // Same stance as the webhook path (already ack'd by then): log and
      // move on rather than let one bad row wedge the cursor.
      console.error('[event-feed] insert failed for', event?.event_id, '—', err.message);
    }
  }

  // A replaced/stopped loop must not overwrite the cursor its successor now owns.
  if (page.nextCursor && page.nextCursor !== stored && !isStale()) await saveCursor(page.nextCursor, cursorKey);
  return { count, hasMore: page.hasMore === true };
}

const RECONCILE_MS = 60000;   // how often the set of keys is re-read
const active = new Map();      // source id → { client, stopped }
const sourceErrors = new Map(); // source id → last error text

function recordError() {
  const errs = [...sourceErrors.entries()];
  state.lastError = errs.length === 0 ? null
    : errs.length === 1 && active.size === 1 ? errs[0][1]
    : errs.map(([id, m]) => `${id}: ${m}`).join('; ');
}

/** One key's long-poll loop. Exits when the worker stops or the key is removed/replaced. */
async function sourceLoop(src, ctl, gen) {
  let errorDelay = ERROR_MIN_MS;
  let lastError = null;
  const alive = () => running && gen === generation && !ctl.stopped;
  while (alive()) {
    const started = Date.now();
    try {
      const { count, hasMore } = await pollOnce(src, { wait: WAIT_MS, isStale: () => !alive() });
      errorDelay = ERROR_MIN_MS;
      lastError = null;
      sourceErrors.delete(src.id);
      state.lastPollAt = state.lastOkAt = new Date();
      recordError();
      if (count > 0) {
        state.lastEventAt = state.lastOkAt;
        state.ingested += count;
        console.log(`[event-feed] ${src.id}: ingested ${count} event${count === 1 ? '' : 's'}`);
      }
      // A reply that came back instantly with nothing (sandbox ignores
      // `wait`; a transient 0-wait) must not turn into a hot loop.
      if (!hasMore && count === 0 && Date.now() - started < 1000) await sleep(IDLE_MS);
    } catch (err) {
      const msg = err.response?.status ? `HTTP ${err.response.status} ${err.message}` : err.message;
      if (msg !== lastError) console.error(`[event-feed] ${src.id} poll failed:`, msg);
      lastError = msg;
      sourceErrors.set(src.id, msg);
      state.lastPollAt = new Date();
      recordError();
      await sleep(errorDelay);
      errorDelay = Math.min(errorDelay * 2, ERROR_MAX_MS);
    }
  }
  // Only clean up if no replacement loop has taken this id over.
  if (active.get(src.id) === ctl) { active.delete(src.id); sourceErrors.delete(src.id); }
  else if (!active.has(src.id)) sourceErrors.delete(src.id);
}

/**
 * Keeps one loop per Simkura key: a key reaches only its own end user's
 * devices, so each end user's events come from its own feed (its own cursor,
 * `simkura_event_cursor:<companyId>`). Keys added, replaced or revoked in the
 * UI are picked up within RECONCILE_MS.
 */
async function loop(gen) {
  while (running && gen === generation) {
    try {
      const sources = await credentials.listSources();
      const wanted = new Map(sources.map((s) => [s.id, s]));
      for (const [id, ctl] of active) {
        if (!wanted.has(id) || wanted.get(id).ctx !== ctl.ctx) { ctl.stopped = true; active.delete(id); sourceErrors.delete(id); }
      }
      for (const src of sources) {
        if (active.has(src.id)) continue;
        const ctl = { ctx: src.ctx, stopped: false };
        active.set(src.id, ctl);
        sourceLoop(src, ctl, gen).catch((err) => console.error(`[event-feed] ${src.id} loop crashed:`, err));
      }
      state.sources = sources.length;
    } catch (err) {
      console.error('[event-feed] could not list keys:', err.message);
    }
    await sleep(RECONCILE_MS);
  }
}

function start() {
  if (running) return;
  running = true;
  generation += 1;
  state.startedAt = new Date();
  console.log(`[event-feed] starting — long-poll ${WAIT_MS}ms, pages of ${PAGE_SIZE}`);
  loop(generation).catch((err) => { running = false; console.error('[event-feed] stopped unexpectedly:', err); });
}

function stop() {
  if (!running) return;
  running = false;
  generation += 1; // a poll still in flight finishes, then its loop exits
  state.startedAt = null;
  for (const ctl of active.values()) ctl.stopped = true;
  active.clear();
  sourceErrors.clear();
  state.sources = 0;
  for (const w of [...wakers]) w();
  console.log('[event-feed] stopped');
}

/** Start or stop to match the configured mode (feed | webhook). Idempotent. */
function applyMode() {
  const { config } = require('../simkura'); // the events mode setting lives on the Simkura card
  if (config.eventsMode === 'feed') start();
  else stop();
}

/** Snapshot for the Integrations page. */
function getStatus() {
  const iso = (d) => (d ? d.toISOString() : null);
  return {
    running,
    started_at:    iso(state.startedAt),
    last_poll_at:  iso(state.lastPollAt),
    last_ok_at:    iso(state.lastOkAt),
    last_event_at: iso(state.lastEventAt),
    last_error:    state.lastError,
    ingested:      state.ingested,
    sources:       state.sources,
  };
}

module.exports = { start, stop, applyMode, getStatus, pollOnce, CURSOR_KEY };
