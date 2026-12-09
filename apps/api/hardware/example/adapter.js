'use strict';

/**
 * Example hardware provider — a complete, in-memory fake panel.
 *
 * Copy this directory to hardware/<yourvendor>/ and replace the in-memory
 * `world` with calls to your vendor's API. It implements the whole contract
 * in hardware/provider.js in the simplest possible way, and doubles as the
 * test double for Loudin's own provider tests.
 *
 * It models an always-on, hard-wired panel: commands apply immediately
 * (status 'done', no queue), and events are pulled from a feed. The
 * "secret" is any string of 8+ characters; it names an isolated fake site,
 * so two accounts with different secrets see different panels.
 *
 * Not registered at boot (it is not real hardware). Enable it for local
 * experiments with LOUDIN_EXAMPLE_PROVIDER=true.
 */

const sites = new Map(); // secret → { devices: Map, events: [], seq: number }

function site(secret) {
  if (!sites.has(secret)) {
    const devices = new Map();
    // Every fake site starts with one two-door panel.
    devices.set(`example-${secret.slice(0, 4)}-1`, newDevice(`example-${secret.slice(0, 4)}-1`));
    sites.set(secret, { devices, events: [], seq: 0 });
  }
  return sites.get(secret);
}

function newDevice(id) {
  return {
    id, claimed: false, doors: { 1: 'locked', 2: 'locked' },
    credentials: new Map(), shifts: [], holidays: [],
  };
}

function notFound(id) {
  return Object.assign(new Error(`device ${id} not found`), { status: 404 });
}

function device(ctx, id) {
  const d = site(ctx.secret).devices.get(id);
  if (!d) throw notFound(id);
  return d;
}

function emit(ctx, type, deviceId, data = {}) {
  const s = site(ctx.secret);
  s.seq += 1;
  s.events.push({
    event_type: type, device_id: deviceId, event_id: `ex-${s.seq}`,
    timestamp: new Date().toISOString(), data, metadata: {},
  });
}

const ok = (command, extra = {}) => ({ command, status: 'ok', ...extra });

module.exports = {
  id: 'example',
  label: 'Example panel',

  credentials: {
    label: 'Site key',
    help: 'Any string of 8 or more characters. Each key is its own fake site.',
    validate: (secret) => (typeof secret === 'string' && secret.trim().length >= 8 ? null : 'Use at least 8 characters.'),
    verify: async () => ({ ok: true }),
  },

  connect: (secret) => ({ secret: secret.trim() }),
  fallback: () => null, // no platform-wide credential: every account brings its own

  fleet: {
    async list(ctx) {
      return [...site(ctx.secret).devices.values()].map((d) => ({
        device_id: d.id,
        columns: { device_type: 'example-panel', status: 'online', num_doors: 2, last_seen: new Date() },
      }));
    },
    async get(ctx, id) {
      const d = device(ctx, id);
      return {
        device_id: d.id,
        columns: {
          device_type: 'example-panel', status: 'online', num_doors: 2,
          door_state: d.doors[1], power_mode: 'active', last_seen: new Date(),
          fw_credential_count: d.credentials.size,
        },
      };
    },
    // Optional pre-claim lookup: what is this device, and could I claim it?
    async lookup(ctx, id) {
      const d = site(ctx.secret).devices.get(id);
      if (!d) return { claimable: false, reason: 'No such device at this site.' };
      return {
        claimable: !d.claimed,
        reason: d.claimed ? 'Already claimed.' : undefined,
        facts: {
          device_id: d.id,
          columns: {
            device_type: 'example-panel', num_doors: 2, power_type: 'plugin',
            connectivity_transport: 'ethernet',
            capabilities: ['lock-control', 'credential-store', 'schedules'],
            features: { 'door-position-sensing': true },
            supported: { cardFormats: ['pin', '26-bit'] },
          },
        },
      };
    },
    async claim(ctx, id) {
      const d = device(ctx, id);
      if (d.claimed) throw Object.assign(new Error('already claimed'), { status: 409 });
      d.claimed = true;
    },
  },

  commands: {
    async run(ctx, id, { name, payload = {} }) {
      const d = device(ctx, id);
      if (name === 'lock.unlock') { emit(ctx, 'door.unlocked', id, { door: 1 }); }
      else if (name === 'lock.set-state') { d.doors[1] = payload.state; }
      // lock.configure and device.reboot are accepted and do nothing here.
      return { status: 'done' }; // always-on: applied immediately, nothing to wait for
    },
    // No queue / settle: commands are never 'queued'.
  },

  access: {
    async addCredential(ctx, id, cred) {
      device(ctx, id).credentials.set(cred.card_number ?? cred.credential_value, cred);
      return { ok: true, steps: [ok('credentials.add')] };
    },
    async removeCredential(ctx, id, cred) {
      device(ctx, id).credentials.delete(cred.card_number ?? cred.credential_value);
      return { ok: true, steps: [ok('credentials.remove')] };
    },
    async clearCredentials(ctx, id) {
      device(ctx, id).credentials.clear();
      return { ok: true, steps: [ok('credentials.clear')] };
    },
    async replaceShifts(ctx, id, shifts) {
      device(ctx, id).shifts = shifts.slice();
      return {
        steps: [ok('shifts.replace')], cleared: true, failure: null,
        submitted: shifts.map((s) => ({ junctionId: s.junction_id })), // no commandRef → applied now
      };
    },
    async replaceHolidays(ctx, id, holidays) {
      device(ctx, id).holidays = holidays.slice();
      return {
        steps: [ok('holidays.replace')], cleared: true, failure: null,
        submitted: holidays.map((h) => ({ junctionId: h.junction_id })),
      };
    },
  },

  events: {
    feed: {
      async poll(ctx, cursor, { limit }) {
        const s = site(ctx.secret);
        if (cursor == null) return { events: [], nextCursor: String(s.events.length), hasMore: false };
        const from = Number(cursor) || 0;
        const page = s.events.slice(from, from + limit);
        return { events: page, nextCursor: String(from + page.length), hasMore: from + page.length < s.events.length };
      },
    },
  },

  /** Test helper: push an event onto a fake site's feed. */
  _emit: (secret, type, deviceId, data) => emit({ secret }, type, deviceId, data),
  _reset: () => sites.clear(),
};
