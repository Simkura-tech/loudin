'use strict';

/**
 * Simkura event feed worker — the pull side of webhooks.
 *
 * Long-polls GET /api/v2/events with a persisted cursor and feeds each
 * record through the same pipeline the webhook receiver uses
 * (routes/webhooks.js: normalizeEvent → insertEvent). Feed records are the
 * v2 webhook envelope, so the two paths are interchangeable and dedupe
 * against each other on simkura_event_id.
 *
 * Why it exists: a fork needs no public URL, no inbound port, no signing
 * secret and no register-webhook step to get live device events — the
 * frictionless default. Run webhooks (SIMKURA_EVENTS=webhook) when you want
 * push latency and can expose an HTTPS endpoint.
 *
 * Cursor: persisted in platform_config (`simkura_event_cursor`) AFTER a page
 * has been processed (at-least-once; the ingest is idempotent). A fresh
 * install starts from `latest` — it does not replay retained history. A
 * cursor older than the retention window answers 410 `cursor_expired`; the
 * worker resumes from the `oldestCursor` the error carries.
 *
 * Runs inline in the API process (like the discovery and state-sync
 * workers). Only ONE API process should run it per Simkura key — two would
 * just double-fetch (harmless, deduped) rather than corrupt anything.
 */

const db = require('../../database/db');
const { client: simkuraClient } = require('./');

// Platform key's cursor; each end-user key has its own at `<this>:<companyId>`.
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
 * One poll. Returns { count, hasMore }:
 *   count   — events ingested
 *   hasMore — more were already waiting; call again immediately
 */
async function pollOnce(client = simkuraClient, { wait = WAIT_MS, cursorKey = CURSOR_KEY } = {}) {
  const stored = await loadCursor(cursorKey);
  const cursor = stored || 'latest';

  let page;
  try {
    page = await client.getEvents({ cursor, limit: PAGE_SIZE, wait });
  } catch (err) {
    const data = err.response?.data;
    if (err.response?.status === 410 && data?.oldestCursor) {
      console.warn(`[simkura-feed] cursor expired (${data.error ?? 'cursor_expired'}) — resuming from the oldest retained event; older events are gone`);
      await saveCursor(data.oldestCursor, cursorKey);
      return { count: 0, hasMore: true };
    }
    throw err;
  }

  // First poll with 'latest' carries no events — it only establishes the cursor.
  const { normalizeEvent, insertEvent } = ingest();
  let count = 0;
  for (const record of page.events || []) {
    const event = normalizeEvent(record);
    if (!event?.event_type) continue;
    try {
      await insertEvent(event);
      count += 1;
    } catch (err) {
      // Same stance as the webhook path (already ack'd by then): log and
      // move on rather than let one bad row wedge the cursor.
      console.error('[simkura-feed] insert failed for', record?.id, '—', err.message);
    }
  }

  if (page.nextCursor && page.nextCursor !== stored) await saveCursor(page.nextCursor, cursorKey);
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
  const cursorKey = src.companyId == null ? CURSOR_KEY : `${CURSOR_KEY}:${src.companyId}`;
  let errorDelay = ERROR_MIN_MS;
  let lastError = null;
  const alive = () => running && gen === generation && !ctl.stopped;
  while (alive()) {
    const started = Date.now();
    try {
      const { count, hasMore } = await pollOnce(src.client, { cursorKey });
      errorDelay = ERROR_MIN_MS;
      lastError = null;
      sourceErrors.delete(src.id);
      state.lastPollAt = state.lastOkAt = new Date();
      recordError();
      if (count > 0) {
        state.lastEventAt = state.lastOkAt;
        state.ingested += count;
        console.log(`[simkura-feed] ${src.id}: ingested ${count} event${count === 1 ? '' : 's'}`);
      }
      // A reply that came back instantly with nothing (sandbox ignores
      // `wait`; a transient 0-wait) must not turn into a hot loop.
      if (!hasMore && count === 0 && Date.now() - started < 1000) await sleep(IDLE_MS);
    } catch (err) {
      const msg = err.response?.status ? `HTTP ${err.response.status} ${err.message}` : err.message;
      if (msg !== lastError) console.error(`[simkura-feed] ${src.id} poll failed:`, msg);
      lastError = msg;
      sourceErrors.set(src.id, msg);
      state.lastPollAt = new Date();
      recordError();
      await sleep(errorDelay);
      errorDelay = Math.min(errorDelay * 2, ERROR_MAX_MS);
    }
  }
  if (active.get(src.id) === ctl) active.delete(src.id);
  sourceErrors.delete(src.id);
}

/**
 * Keeps one loop per Simkura key: a key reaches only its own end user's
 * devices, so each end user's events come from its own feed (its own cursor,
 * `simkura_event_cursor:<companyId>`). Keys added, replaced or revoked in the
 * UI are picked up within RECONCILE_MS.
 */
async function loop(gen) {
  const keys = require('../../services/tenancy/simkuraKeys');
  while (running && gen === generation) {
    try {
      const sources = await keys.listSources();
      const wanted = new Map(sources.map((s) => [s.id, s]));
      for (const [id, ctl] of active) {
        if (!wanted.has(id) || wanted.get(id).client !== ctl.client) { ctl.stopped = true; active.delete(id); sourceErrors.delete(id); }
      }
      for (const src of sources) {
        if (active.has(src.id)) continue;
        const ctl = { client: src.client, stopped: false };
        active.set(src.id, ctl);
        sourceLoop(src, ctl, gen).catch((err) => console.error(`[simkura-feed] ${src.id} loop crashed:`, err));
      }
      state.sources = sources.length;
    } catch (err) {
      console.error('[simkura-feed] could not list keys:', err.message);
    }
    await sleep(RECONCILE_MS);
  }
}

function start() {
  if (running) return;
  running = true;
  generation += 1;
  state.startedAt = new Date();
  console.log(`[simkura-feed] starting — long-poll ${WAIT_MS}ms, pages of ${PAGE_SIZE}`);
  loop(generation).catch((err) => { running = false; console.error('[simkura-feed] stopped unexpectedly:', err); });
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
  console.log('[simkura-feed] stopped');
}

/** Start or stop to match the configured mode (feed | webhook). Idempotent. */
function applyMode() {
  const { config } = require('./');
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
