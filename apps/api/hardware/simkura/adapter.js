'use strict';

/**
 * Simkura — the reference hardware provider.
 *
 * Implements the contract in hardware/provider.js on top of SimkuraClient.
 * Everything Simkura-specific lives under hardware/simkura/: the wire
 * format, firmware quirks (1–255 slots, wholesale shift rebuilds), the
 * command queue, and the webhook signature scheme. Loudin's core only ever
 * calls the methods below.
 *
 * `ctx` is a SimkuraClient: either the platform fallback singleton or one
 * built from an account's own API key.
 */

const simkura = require('./index');
const { SimkuraClient, upstreamErrorMessage } = simkura;
const { fieldsFromState } = require('./deviceState');
const map = require('./accessMapping');

const KEY_PATTERN = /^\S{16,200}$/;
const SENT_STATUSES   = new Set(['sent', 'acked']);
const FAILED_STATUSES = new Set(['failed', 'cancelled', 'expired']);
const MAX_LOOKUPS_PER_SETTLE = 25;

/** Surface the HTTP status as `err.status`, per the contract. */
async function wrap(fn) {
  try {
    return await fn();
  } catch (err) {
    if (err && err.status == null && err.response?.status != null) err.status = err.response.status;
    if (err && err.response && !err.userMessage) err.userMessage = upstreamErrorMessage(err);
    throw err;
  }
}

/** One vendor call → a StepResult plus the raw record. Never throws. */
async function fire(label, call) {
  try {
    const record = await call();
    const commandRef = typeof record?.id === 'string' && record.id ? record.id : undefined;
    return { ok: true, record, step: { command: label, status: 'ok', ...(commandRef ? { command_ref: commandRef, command_id: commandRef } : {}) }, commandRef };
  } catch (err) {
    const detail = upstreamErrorMessage(err, 'unknown');
    return { ok: false, detail, step: { command: label, status: 'failed', detail } };
  }
}

// ── fleet ─────────────────────────────────────────────────────────────────────

function factsFromSpine(s) {
  if (!s?.device_id) return null;
  const columns = {
    device_type:      s.device_type || undefined,
    firmware_version: s.firmware_version || undefined,
    last_seen:        s.last_seen || undefined,
  };
  if (s.status === 'online' || s.status === 'offline') columns.status = s.status;
  for (const [k, v] of Object.entries(s.profile ?? {})) if (v !== undefined) columns[k] = v;
  for (const k of Object.keys(columns)) if (columns[k] === undefined) delete columns[k];
  return { device_id: s.device_id, columns };
}

const fleet = {
  async list(ctx) {
    const r = await wrap(() => ctx.getDevices());
    return (Array.isArray(r?.devices) ? r.devices : []).map(factsFromSpine).filter(Boolean);
  },

  async get(ctx, id) {
    const resource = await wrap(() => ctx.getDevice(id));
    const columns = fieldsFromState(resource ?? {});
    // The full resource also names the board generation and firmware.
    if (resource?.device?.firmware && !columns.firmware_version) columns.firmware_version = resource.device.firmware;
    return { device_id: id, columns };
  },

  async claim(ctx, id) {
    await wrap(() => ctx.claimDevice(id));
  },

  async refreshCatalog(ctx) {
    return require('./boardCatalog').refreshFromSimkura(ctx);
  },
};

// ── commands ──────────────────────────────────────────────────────────────────

const commands = {
  async run(ctx, id, { name, payload = {} }) {
    const door = map.DOOR;
    const record = await wrap(async () => {
      switch (name) {
        case 'lock.unlock':    return ctx.unlockDoor(id, door);
        case 'lock.set-state': return ctx.setLockState(id, door, payload.state);
        case 'lock.configure': {
          const { readerTechnology, latchInterval } = payload;
          return ctx.configureDoor(id, door, {
            ...(readerTechnology != null ? { readerTechnology } : {}),
            ...(latchInterval != null ? { latchInterval } : {}),
          });
        }
        case 'device.reboot':  return ctx.rebootDevice(id);
        default: throw Object.assign(new Error(`Unsupported command ${name}`), { status: 400 });
      }
    });
    return { status: 'queued', commandRef: record?.id, raw: record };
  },

  async queue(ctx, id) {
    const list = await wrap(() => ctx.listCommands(id, { limit: 100 }));
    return list.map((c) => ({
      id:            c.id,
      command_type:  c.operation,
      status:        c.status,
      attempts:      c.attempts ?? 0,
      created_at:    c.createdAt ?? null,
      expires_at:    c.expiresAt ?? null,
      error_message: c.error ?? null,
    }));
  },

  async settle(ctx, id, refs) {
    const pending = new Set(refs);
    const out = new Map();
    const status = new Map();
    const history = await ctx.listCommands(id, { status: 'all', limit: 100 });
    for (const c of history) if (c?.id && pending.has(c.id)) status.set(c.id, c.status);

    let lookups = 0;
    for (const ref of pending) {
      if (status.has(ref) || lookups >= MAX_LOOKUPS_PER_SETTLE) continue;
      lookups += 1;
      try {
        const c = await ctx.getCommand(id, ref);
        if (c?.status) status.set(ref, c.status);
      } catch (err) {
        if (err.response?.status === 404) continue; // unknown upstream — leave alone
        throw err;
      }
    }
    for (const [ref, st] of status) {
      if (SENT_STATUSES.has(st)) out.set(ref, 'sent');
      else if (FAILED_STATUSES.has(st)) out.set(ref, 'failed');
    }
    return out;
  },
};

// ── access ────────────────────────────────────────────────────────────────────

const access = {
  /** Rebuild commands still queued on the device (data records stack, so pushing again would double them). */
  async inFlight(ctx, id) {
    try {
      const list = await ctx.listCommands(id, { limit: 100 });
      return list.filter((c) => map.REBUILD_OPERATIONS.has(c.operation)).length;
    } catch (err) {
      console.warn('[simkura] queue pre-flight check failed for', id, '—', err.message);
      return 0; // fail open
    }
  },

  async addCredential(ctx, id, cred) {
    const body = map.credentialAddBody(cred);
    if (!body) {
      return { ok: true, skipped: true, steps: [{ command: 'credentials.add', status: 'skipped', detail: `credential ${cred.id}: unmappable` }] };
    }
    const r = await fire('credentials.add', () => ctx.addCredential(id, map.DOOR, body));
    return { ok: r.ok, commandRef: r.commandRef, detail: r.detail, steps: [r.step] };
  },

  async removeCredential(ctx, id, cred) {
    const args = map.credentialRemoveArgs(cred);
    if (!args) {
      // Unmappable rows were skipped at add time too, so the lock almost
      // certainly never held them. A force rebuild wipes it if it somehow does.
      return { ok: true, skipped: true, steps: [{
        command: 'credentials.remove', status: 'skipped',
        detail: `credential ${cred.id ?? `(junction ${cred.junction_id})`}: unmappable — run a full re-sync if the lock still holds it`,
      }] };
    }
    const r = await fire('credentials.remove', () => ctx.removeCredential(id, map.DOOR, args.credentialId, args.opts));
    return { ok: r.ok, detail: r.detail, steps: [r.step] };
  },

  async clearCredentials(ctx, id) {
    const r = await fire('credentials.clear', () => ctx.clearCredentials(id, map.DOOR));
    return { ok: r.ok, detail: r.detail, steps: [r.step] };
  },

  /**
   * Single-shift removal is unsupported by firmware, so the shift table is
   * always rebuilt wholesale: unbind the door schedule (firmware refuses to
   * wipe shifts it still references), clear, re-add on fresh slots 1..N,
   * rebind. No shifts = no schedule binding (credentials-only is the
   * correct default; an empty binding is undefined firmware behaviour).
   */
  async replaceShifts(ctx, id, shifts) {
    const steps = [];
    const out = { steps, cleared: false, submitted: [], failure: null };

    const r1 = await fire('schedule.clear', () => ctx.clearDoorSchedule(id, map.DOOR));
    steps.push(r1.step);
    if (!r1.ok) { out.failure = r1.detail; return out; }
    const r2 = await fire('shifts.clear', () => ctx.clearShifts(id, map.DOOR));
    steps.push(r2.step);
    if (!r2.ok) { out.failure = r2.detail; return out; }
    out.cleared = true;

    const slots = [];
    for (const [idx, s] of shifts.entries()) {
      const slot = idx + 1;
      const r = await fire('shifts.add', () => ctx.addShift(id, map.DOOR, map.shiftAddBody(s, slot)));
      steps.push(r.step);
      if (!r.ok) { out.failure = r.detail; return out; }
      out.submitted.push({ junctionId: s.junction_id, commandRef: r.commandRef });
      slots.push(slot);
    }

    if (slots.length > 0) {
      const r3 = await fire('schedule.set', () => ctx.setDoorSchedule(id, map.DOOR, slots));
      steps.push(r3.step);
      if (!r3.ok) out.failure = r3.detail;
    }
    return out;
  },

  async replaceHolidays(ctx, id, holidays) {
    const steps = [];
    const out = { steps, cleared: false, submitted: [], failure: null };

    const r = await fire('holidays.clear', () => ctx.clearHolidays(id, map.DOOR));
    steps.push(r.step);
    if (!r.ok) { out.failure = r.detail; return out; }
    out.cleared = true;

    for (const [idx, h] of holidays.entries()) {
      const body = map.holidayAddBody(h, idx + 1);
      if (!body) {
        steps.push({ command: 'holidays.add', status: 'skipped', detail: `holiday ${h.id}: unmappable (${h.access_mode})` });
        continue;
      }
      const rr = await fire('holidays.add', () => ctx.addHoliday(id, map.DOOR, body));
      steps.push(rr.step);
      if (!rr.ok) { out.failure = rr.detail; return out; }
      out.submitted.push({ junctionId: h.junction_id, commandRef: rr.commandRef });
    }
    return out;
  },
};

// ── events ────────────────────────────────────────────────────────────────────

/** The webhook pipeline's normalizer, required lazily (routes/webhooks pulls in express). */
const hooks = () => require('../../routes/webhooks')._internal;

const events = {
  feed: {
    async poll(ctx, cursor, { wait, limit }) {
      const page = await ctx.getEvents({ cursor: cursor || 'latest', limit, wait });
      const { normalizeEvent } = hooks();
      const out = [];
      for (const record of page.events || []) {
        const e = normalizeEvent(record);
        if (e?.event_type) out.push(e);
      }
      return { events: out, nextCursor: page.nextCursor ?? null, hasMore: page.hasMore === true };
    },
    resumeFrom(err) {
      return err?.response?.status === 410 ? (err.response.data?.oldestCursor ?? null) : null;
    },
  },

  webhook: {
    verify(raw, headers) {
      return hooks().verifySignature(raw, headers['x-webhook-signature']);
    },
    parse(raw, headers) {
      const e = hooks().normalizeEvent(JSON.parse(raw.toString('utf8')), { webhookId: headers['x-webhook-id'] ?? null });
      return e?.event_type ? [e] : [];
    },
  },
};

module.exports = {
  id: 'simkura',
  label: 'Simkura',

  credentials: {
    label: 'API key',
    help: 'A Simkura API key for this end user (Generate API Key on the end user\'s page in the Simkura dashboard).',
    validate(secret) {
      return typeof secret === 'string' && KEY_PATTERN.test(secret.trim()) ? null : 'That does not look like a Simkura API key.';
    },
    async verify(secret) {
      const probe = new SimkuraClient({ apiKey: secret });
      if (!probe.isAvailable()) return { ok: false, error: 'Simkura is not configured' };
      return probe.ping();
    },
  },

  connect(secret) { return new SimkuraClient({ apiKey: secret }); },
  fallback() { return simkura.client.isAvailable() ? simkura.client : null; },

  fleet, commands, access, events,

  get descriptor() { return require('./integration'); },
};
