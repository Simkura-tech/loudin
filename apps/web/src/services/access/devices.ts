/**
 * Devices API client (end-user-admin scope).
 *
 * Reads only — mutations land later once we wire device commands back
 * through the Simkura client (rename, unlock, lockdown, reboot).
 */

import api from '../api';

export type DeviceStatus    = 'online' | 'offline' | 'error' | 'maintenance';
export type DoorState       = 'locked' | 'unlocked' | 'lockdown' | 'unknown';
export type DevicePowerMode = 'active' | 'sleep' | 'deep_sleep';
export type ReaderTechnology = 'prox' | 'smartcard' | 'nfc' | 'ble' | 'multi';
/** Simkura v2 capability slugs. The upstream vocabulary is additive, so
 *  unknown strings may appear — keep the type open. */
export type DeviceCapability =
  | 'lock-control' | 'credential-store' | 'schedules' | 'power' | 'connectivity'
  | (string & Record<never, never>);

/**
 * One entry from Simkura's public hardware catalog (GET /v2/boards), as
 * mirrored in the API's `device_boards` table. Identity is (manufacturer,
 * board). Carries the board's capability tiers — the authority for feature
 * gating; a device's own reported tiers are only consulted when its board
 * is not in the catalog.
 */
export interface DeviceBoard {
  manufacturer: string;
  board: string;
  /** e.g. "Simkura SB6". Null when the catalog has no friendly name. */
  display_name: string | null;
  num_doors: number | null;
  power_type: 'battery' | 'plugin' | null;
  capabilities: DeviceCapability[];
  features: Record<string, boolean>;
  supported: Record<string, string[]>;
  /** Last refresh from Simkura; null for the seeded SB6 fallback row. */
  synced_at: string | null;
}

export interface Device {
  id: number;
  /** Catalog entry for this device's board, or null when the board is not
   *  in the catalog. The catalog is the authority for the capability tiers;
   *  the device's own tiers below are the fallback for an unlisted board. */
  board: DeviceBoard | null;
  device_id: string;
  device_type: string;
  firmware_version: string | null;
  device_name: string;
  location: string | null;
  notes: string | null;
  status: DeviceStatus;
  door_state: DoorState;
  battery_percent: number | null;
  /** Firmware-reported health. `dead` = safe mode: the motor cannot move
   *  until the batteries are replaced. Null when unreported / plug-in. */
  battery_health: 'ok' | 'low' | 'dead' | null;
  power_mode: DevicePowerMode;
  /** Cellular carrier + raw signal value. Reported by newer firmwares only —
   *  null means the device hasn't reported connectivity yet. */
  carrier: string | null;
  signal_strength: number | null;
  /** Richer state mirrored from the v2 device resource by the state-sync
   *  poll. Null = not reported yet / not applicable. */
  door_override: boolean | null;
  /** What is overriding the schedule: none (door follows shifts and
   *  holidays), command (an admin set a door mode), holiday (a holiday
   *  window is in effect). Null = never reported. */
  door_override_mode: 'none' | 'command' | 'holiday' | null;
  /** Open / closed. Null unless the board has door-position-sensing. */
  door_position: 'open' | 'closed' | null;
  /** Reader facts for door 1. protocol/connection are reported by the
   *  device; technology is what the installer recorded via Provisioning. */
  reader: {
    protocol: 'osdp' | 'wiegand' | null;
    /** OSDP secure-channel status. Null for wiegand. */
    connection: 'secure' | 'insecure' | null;
    technology: ReaderTechnology | null;
  };
  battery_chemistry: 'alkaline' | 'lithium' | 'li-ion' | null;
  /** Record counts as reported BY the firmware (device-side truth). */
  fw_counts: {
    credentials: number | null;
    shifts: number | null;
    holidays: number | null;
  };
  /** Momentary-unlock hold time in seconds. */
  latch_interval_s: number | null;
  /** Last successful state poll — freshness of the fields above. */
  state_synced_at: string | null;
  /**
   * Hardware profile — provisioning-time facts and the Simkura v2
   * capability tiers (migration 085). These are what feature gating keys
   * off: a feature renders live when its capability / feature / supported
   * value is present, greyed out when the board lacks it. Null on any of
   * them = never reported; treat as "unknown, assume the SB6 fallback",
   * not "unsupported".
   */
  manufacturer: string | null;
  /** Hardware revision (not firmware). */
  hardware_version: string | null;
  /** Doors this controller manages. Loudin mirrors door 1 only today. */
  num_doors: number | null;
  power_type: 'battery' | 'plugin' | null;
  connectivity_transport: 'cellular' | 'wifi' | 'ethernet' | null;
  deployed: boolean | null;
  /** Which capability blocks the device has at all. Additive vocabulary. */
  capabilities: DeviceCapability[] | null;
  /** Boolean flags for fields with no value vocabulary, e.g. door-position-sensing. */
  features: Record<string, boolean> | null;
  /** Allowed values per enum field, keyed by contract path, e.g.
   *  "doors.reader.technology" → ['prox', 'smartcard', …]. */
  supported: Record<string, string[]> | null;
  /** Card formats this device can actually decode (board ∩ firmware). */
  card_formats: string[] | null;
  last_seen: string | null;
  created_at: string;
  updated_at: string;
  /** Deactivation audit. Null on active devices. */
  deleted_at:  string | null;
  released_at: string | null;
  released_by: number | null;
}

/**
 * Sync summary returned alongside the device on GET /api/devices/:id.
 *
 * Per-junction counts (credentials + shifts):
 *   add       — active rows that haven't been submitted to the firmware yet
 *   submitted — accepted by Simkura (202), awaiting device confirmation
 *               (NB: v2 doesn't correlate device acks to command records
 *                yet, so for cred/shift this is the terminal state)
 *   remove    — soft-deleted rows still cached on the firmware
 *   total     — active rows in the junction
 *
 * Banner copy:
 *   has_pending  → orange "Device is out of sync" (action required)
 *   has_awaiting → blue "Pushed; device confirmation pending" (no action)
 */
export interface DeviceSync {
  has_pending: boolean;
  has_awaiting: boolean;
  credentials: { add: number; submitted: number; remove: number; total: number };
  shifts:      { add: number; submitted: number; remove: number; total: number };
  holidays:    { add: number; submitted: number; remove: number; total: number };
}

/** Response from POST /api/devices/:id/push (and /clear, same shape minus
 *  mode/noop). `sequence` is the per-step log. */
export interface PushResult {
  ok: boolean;
  hwId: string | null;
  /** 'delta' sends only pending changes; 'rebuild' (force) wipes and re-pushes everything. */
  mode?: 'delta' | 'rebuild';
  /** True when a delta push found nothing pending — no commands were sent. */
  noop?: boolean;
  sequence: Array<{
    command: string;
    status: 'ok' | 'failed' | 'skipped';
    detail?: string;
  }>;
  /** True when the push was refused because a previous rebuild is still
   *  queued on Simkura's side (sleeping device). `queued` is how many
   *  commands are waiting. POST body { force: true } overrides. */
  blocked?: boolean;
  queued?: number;
  error?: string;
}

export interface DeviceListResponse {
  devices: Device[];
  total: number;
  limit: number;
  offset: number;
}

export interface ListParams {
  search?: string;
  status?: DeviceStatus;
  limit?: number;
  offset?: number;
  /** When true, include soft-deleted (deactivated) devices in the result. */
  include_deactivated?: boolean;
}

export interface DevicePatch {
  device_name?: string;
  location?: string | null;
  notes?: string | null;
}

export type EventSeverity = 'info' | 'warning' | 'error';

export interface DeviceEvent {
  id: number;
  device_id: string;
  event_type: string;
  event_category: string | null;
  severity: EventSeverity;
  event_data: Record<string, unknown>;
  metadata: Record<string, unknown>;
  simkura_event_id: string | null;
  simkura_webhook_id: number | null;
  event_timestamp: string | null;
  received_at: string;
  /** Credential/person the presented PIN/card resolved to (access events only, null if unmatched). */
  credential_id: number | null;
  person_id: number | null;
  person_name: string | null;
  credential_name: string | null;
}

export interface EventsResponse {
  events: DeviceEvent[];
  total: number;
  limit: number;
  offset: number;
}

/**
 * Company-wide event row (GET /api/devices/events). Same shape as
 * DeviceEvent plus the owning device's internal id + name so feed rows
 * can link to /app/devices/:device_pk.
 */
export interface CompanyEvent extends DeviceEvent {
  device_pk: number;
  device_name: string;
}

export interface CompanyEventsResponse {
  events: CompanyEvent[];
  total: number;
  limit: number;
  offset: number;
}

export interface EventsParams {
  limit?: number;
  offset?: number;
  type?: string;
}

/**
 * A command still in flight to the lock, from simkura-core's per-device
 * queue (GET /api/devices/:id/queue proxies it — the app stores nothing).
 * 'queued' rows sit until a sleeping device's next wake; an empty queue
 * means the lock has everything we've sent. command_type carries the v2
 * operation name (e.g. 'lock.unlock', 'credentials.add').
 */
export interface QueuedCommand {
  id: number | string;
  command_type: string;
  status: 'queued' | 'sending';
  attempts: number;
  created_at: string | null;
  expires_at: string | null;
  error_message: string | null;
}

export interface QueueResponse {
  /** False when Simkura is unconfigured/unreachable — queue state unknown. */
  available: boolean;
  queue: QueuedCommand[];
}

export const devicesApi = {
  list: (params: ListParams = {}) =>
    api.get<DeviceListResponse, DeviceListResponse>('/api/devices', { params }),

  get: (id: number) =>
    api.get<{ device: Device; sync: DeviceSync }, { device: Device; sync: DeviceSync }>(
      `/api/devices/${id}`,
    ),

  update: (id: number, payload: DevicePatch) =>
    api.patch<{ device: Device }, { device: Device }>(`/api/devices/${id}`, payload)
       .then((r) => r.device),

  events: (id: number, params: EventsParams = {}) =>
    api.get<EventsResponse, EventsResponse>(`/api/devices/${id}/events`, { params }),

  /** Recent events across every device in the company (overview feed). */
  recentEvents: (params: Pick<EventsParams, 'limit' | 'offset'> = {}) =>
    api.get<CompanyEventsResponse, CompanyEventsResponse>('/api/devices/events', { params }),

  /** Commands still in flight to the lock (Simkura per-device queue). */
  queue: (id: number) =>
    api.get<QueueResponse, QueueResponse>(`/api/devices/${id}/queue`),

  /**
   * Forward a command to the device via Simkura's v2 API.
   * Whitelisted server-side: lock.unlock | lock.set-state | lock.configure |
   * device.reboot.
   * lock.set-state requires payload.state ∈ {'locked','unlocked','lockdown','normal'}
   * — 'normal' clears the override and returns the door to its schedule;
   * the other values pin the door in that state until changed.
   * lock.configure accepts ≥1 of payload.latchInterval (1–255 s, queued to
   * the device) and payload.readerTechnology
   * ('prox'|'smartcard'|'nfc'|'ble'|'multi', platform-recorded — which
   * reader the installer wired to the door). Card formats are not
   * configurable in v2 — firmware implements them.
   *
   * @param hwId Hardware device_id (unique at the source). Platform admins
   *   can target devices not yet claimed by any tenant.
   */
  sendCommand: (hwId: string, command: string, payload?: Record<string, unknown>) =>
    api.post<
      { success: boolean; command: string; device_id: string; simkura?: unknown },
      { success: boolean; command: string; device_id: string; simkura?: unknown }
    >(`/api/devices/${encodeURIComponent(hwId)}/commands`, { command, payload }),

  /**
   * Push the device's pending credential + shift changes to the firmware.
   * By default the server sends a delta — credentials.remove for removals,
   * credentials.add for new attachments, and a shifts-only rebuild when any
   * schedule changed (the firmware has no per-shift delete). With force:true it
   * instead wipes the lock and re-pushes the full active state (also
   * skipping the queued-rebuild pre-flight) — the escape hatch for a lock
   * that has drifted from the DB.
   *
   * Returns PushResult with a per-step log even on failure, so the UI can
   * show what succeeded before the sequence stopped.
   */
  pushDevice: (id: number, opts: { force?: boolean } = {}) =>
    api.post<PushResult, PushResult>(`/api/devices/${id}/push`, opts.force ? { force: true } : {}),

  /**
   * Wipe the lock: clears schedules, credentials, and shifts on the firmware
   * and removes the matching assignments from the DB. The device stays
   * claimed — the lock reports 0 credentials / 0 shifts on its next check-in.
   */
  clearDevice: (id: number) =>
    api.post<PushResult, PushResult>(`/api/devices/${id}/clear`, {}),

  /**
   * Search Simkura's device pool for unclaimed devices whose hardware id
   * ends with the given suffix. Suffix is matched case-insensitively;
   * fewer than 3 chars returns an empty list.
   */
  searchUnclaimed: (suffix: string, provider?: string) =>
    api.get<
      { devices: UnclaimedDevice[]; match_suffix: string },
      { devices: UnclaimedDevice[]; match_suffix: string }
    >('/api/devices/unclaimed', { params: { suffix, ...(provider ? { provider } : {}) } }),

  /** Hardware providers this deployment offers, and which the caller's company can use. */
  providers: () =>
    api.get<
      { providers: HardwareProvider[]; default: string },
      { providers: HardwareProvider[]; default: string }
    >('/api/devices/providers'),

  /**
   * "Find device" before claiming: what is it and what can it do? See
   * DeviceLookup.status for the outcomes. Never claims anything.
   */
  lookup: (deviceId: string, provider?: string) =>
    api.get<DeviceLookup, DeviceLookup>('/api/devices/lookup', {
      params: { device_id: deviceId, ...(provider ? { provider } : {}) },
    }),

  /**
   * Claim a device for the caller's company. Returns the new device row.
   * 409 if the device is already claimed; 404 if Simkura doesn't know it.
   */
  claim: (payload: { device_id: string; device_name: string; provider?: string }) =>
    api.post<{ device: Device }, { device: Device }>(
      '/api/devices/claim',
      payload,
    ).then((r) => r.device),

  /**
   * Soft-delete (deactivate) a claimed device.
   * Cannot be reversed from the end-user UI — re-claiming requires a
   * platform-admin restore.
   */
  release: (id: number) =>
    api.post<{ device: Device }, { device: Device }>(
      `/api/devices/${id}/release`,
    ).then((r) => r.device),
};

export interface HardwareProvider {
  id: string;
  label: string;
  /** What this provider's credential is called, e.g. "API key". */
  credential_label: string;
  has_own_credential: boolean;
  /** The company can use it now (own credential, or a platform fallback). */
  usable: boolean;
  can_lookup: boolean;
}

/** The hardware facts a lookup can show before a device is added. */
export interface LookupDevice {
  device_type: string | null;
  display_name: string | null;
  manufacturer: string | null;
  firmware_version: string | null;
  num_doors: number | null;
  power_type: 'battery' | 'plugin' | null;
  connectivity_transport: 'cellular' | 'wifi' | 'ethernet' | null;
  capabilities: DeviceCapability[] | null;
  features: Record<string, boolean> | null;
  supported: Record<string, string[]> | null;
  card_formats: string[] | null;
}

export interface DeviceLookup {
  provider: string;
  device_id: string;
  /**
   * claimable   — the provider says this company can add it
   * available   — the company already holds it at the provider; not yet added here
   * unverified  — the provider can't tell without adding it; the user may still try
   * unavailable — cannot be added (held elsewhere / unknown); `reason` says why
   * added       — already on this company's list
   */
  status: 'claimable' | 'available' | 'unverified' | 'unavailable' | 'added';
  reason?: string;
  device: LookupDevice | null;
}

export interface UnclaimedDevice {
  device_id: string;
  device_type: string;
  firmware_version: string | null;
  status: string;
  last_seen: string | null;
  registered_at: string | null;
}

// ── Platform Admin fleet view (Simkura + DB merge) ───────────────────────────

export interface PlatformDevice {
  hardware_device_id: string;
  device_name: string | null;
  device_type: string | null;
  firmware_version: string | null;
  company_id: number | null;
  company_name: string | null;
  claimed: boolean;
  in_simkura: boolean;
  status: DeviceStatus | 'unknown';
  door_state: DoorState | null;
  battery_percent: number | null;
  carrier: string | null;
  signal_strength: number | null;
  last_seen: string | null;
  registered_at: string | null;
}

export interface PlatformFleetResponse {
  devices: PlatformDevice[];
  total: number;
  claimed_count: number;
  unclaimed_count: number;
  simkura: { available: boolean; error: string | null; count: number };
}

export interface PlatformSyncResult {
  ok:       boolean;
  fetched:  number;
  inserted: number;
  skipped:  number;
  /** Set when the worker couldn't run (e.g. Simkura key missing). */
  skipped_reason?: string;
  /** True when a sync was already in progress on the server. */
  busy?:    boolean;
}

export const platformDevicesApi = {
  list: () =>
    api.get<PlatformFleetResponse, PlatformFleetResponse>('/api/platform/devices'),

  /** Triggers the device-discovery worker on demand. Same code path as the
   *  daily scheduled tick — pulls Simkura's full list and inserts any
   *  newcomers into our `devices` table as unclaimed rows. */
  syncNow: () =>
    api.post<PlatformSyncResult, PlatformSyncResult>('/api/platform/devices/sync'),
};

// ── Per-device schedules (shifts) ────────────────────────────────────────────

/** Day numbers: 0=Sun, 1=Mon, … 6=Sat. */
export type DayOfWeek = 0 | 1 | 2 | 3 | 4 | 5 | 6;

export interface DeviceShift {
  id: number;
  shift_name: string;
  description: string | null;
  /** 'HH:MM' (24h). */
  start_time: string;
  /** 'HH:MM' (24h). Cross-midnight is allowed (start_time > end_time). */
  end_time: string;
  days_of_week: DayOfWeek[];
  status: 'active' | 'inactive';
  /** Sync trail — see `syncStateOf()` in components/devices/syncState. */
  applied_at: string | null;
  submitted_at: string | null;
  synced_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface DeviceShiftPayload {
  shift_name: string;
  description?: string | null;
  start_time: string;
  end_time: string;
  days_of_week: DayOfWeek[];
  status?: 'active' | 'inactive';
}

export const deviceShiftsApi = {
  list: (deviceId: number) =>
    api.get<{ shifts: DeviceShift[] }, { shifts: DeviceShift[] }>(
      `/api/devices/${deviceId}/shifts`,
    ).then((r) => r.shifts),

  create: (deviceId: number, payload: DeviceShiftPayload) =>
    api.post<{ shift: DeviceShift }, { shift: DeviceShift }>(
      `/api/devices/${deviceId}/shifts`, payload,
    ).then((r) => r.shift),

  update: (deviceId: number, shiftId: number, payload: Partial<DeviceShiftPayload>) =>
    api.patch<{ shift: DeviceShift }, { shift: DeviceShift }>(
      `/api/devices/${deviceId}/shifts/${shiftId}`, payload,
    ).then((r) => r.shift),

  remove: (deviceId: number, shiftId: number) =>
    api.delete<void, void>(`/api/devices/${deviceId}/shifts/${shiftId}`),
};

// ── Per-device holidays (date windows that override the schedule) ────────────

/**
 * What the door does for the whole holiday window. Maps to Simkura's
 * holidays.add `behavior`: open → unlocked, locked → locked, lockdown →
 * lockdown. (The schema's 'restricted' custom-hours mode has no firmware
 * equivalent and is not offered.)
 */
export type HolidayBehavior = 'open' | 'locked' | 'lockdown';

export interface DeviceHoliday {
  id: number;
  holiday_name: string;
  description: string | null;
  /** ISO 8601, UTC. */
  start_datetime: string;
  end_datetime: string;
  access_mode: HolidayBehavior;
  status: 'active' | 'inactive';
  /** Sync trail — see `syncStateOf()` in components/devices/syncState. */
  applied_at: string | null;
  submitted_at: string | null;
  synced_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface DeviceHolidayPayload {
  holiday_name: string;
  description?: string | null;
  start_datetime: string;
  end_datetime: string;
  access_mode: HolidayBehavior;
  status?: 'active' | 'inactive';
}

export const deviceHolidaysApi = {
  list: (deviceId: number) =>
    api.get<{ holidays: DeviceHoliday[] }, { holidays: DeviceHoliday[] }>(
      `/api/devices/${deviceId}/holidays`,
    ).then((r) => r.holidays),

  create: (deviceId: number, payload: DeviceHolidayPayload) =>
    api.post<{ holiday: DeviceHoliday }, { holiday: DeviceHoliday }>(
      `/api/devices/${deviceId}/holidays`, payload,
    ).then((r) => r.holiday),

  update: (deviceId: number, holidayId: number, payload: Partial<DeviceHolidayPayload>) =>
    api.patch<{ holiday: DeviceHoliday }, { holiday: DeviceHoliday }>(
      `/api/devices/${deviceId}/holidays/${holidayId}`, payload,
    ).then((r) => r.holiday),

  remove: (deviceId: number, holidayId: number) =>
    api.delete<void, void>(`/api/devices/${deviceId}/holidays/${holidayId}`),
};

// ── Per-device credentials (which credentials are installed on this door) ────

import type { CredentialStatus, CredentialType } from './credentials';

/**
 * A credential attached to a device, returned by the device-credentials
 * endpoints. Same shape as a regular Credential but enriched with the
 * junction's applied_at / synced_at and a snapshot of the owning person
 * (left-joined; null when the credential has no person assigned).
 */
export interface AttachedCredential {
  id: number;
  person_id: number | null;
  person_first_name: string | null;
  person_last_name: string | null;
  person_employee_id: string | null;
  credential_name: string;
  credential_type: CredentialType;
  credential_value: string | null;
  facility_code: string | null;
  card_number: string | null;
  status: CredentialStatus;
  /** Sync trail — see `syncStateOf()` in components/devices/syncState. */
  applied_at: string | null;
  submitted_at: string | null;
  synced_at: string | null;
}

export const deviceCredentialsApi = {
  list: (deviceId: number) =>
    api.get<{ credentials: AttachedCredential[] }, { credentials: AttachedCredential[] }>(
      `/api/devices/${deviceId}/credentials`,
    ).then((r) => r.credentials),

  attach: (deviceId: number, credentialId: number) =>
    api.post<{ credential: AttachedCredential }, { credential: AttachedCredential }>(
      `/api/devices/${deviceId}/credentials`,
      { credential_id: credentialId },
    ).then((r) => r.credential),

  /**
   * Attach every credential owned by `personId` to the device in one call.
   * Idempotent — already-attached credentials are skipped server-side.
   * 409 if the person has no credentials yet.
   */
  attachByPerson: (deviceId: number, personId: number) =>
    api.post<
      { attached: number; already_attached: number; credentials: AttachedCredential[] },
      { attached: number; already_attached: number; credentials: AttachedCredential[] }
    >(`/api/devices/${deviceId}/credentials/bulk`, { person_id: personId }),

  /**
   * Attach every credential owned by any active member of `groupId` to
   * the device. Same idempotent + revive semantics as attachByPerson.
   * 409 if the group has no member credentials.
   */
  attachByGroup: (deviceId: number, groupId: number) =>
    api.post<
      { attached: number; already_attached: number; credentials: AttachedCredential[] },
      { attached: number; already_attached: number; credentials: AttachedCredential[] }
    >(`/api/devices/${deviceId}/credentials/bulk-group`, { group_id: groupId }),

  detach: (deviceId: number, credentialId: number) =>
    api.delete<void, void>(`/api/devices/${deviceId}/credentials/${credentialId}`),

  /**
   * Detach every credential owned by `personId` from the device. Synced
   * attachments become pending removals (deactivated on the next push);
   * never-synced ones are removed immediately. Idempotent — detached is 0
   * when nothing of theirs was on the door.
   */
  detachByPerson: (deviceId: number, personId: number) =>
    api.post<
      { detached: number; credentials: AttachedCredential[] },
      { detached: number; credentials: AttachedCredential[] }
    >(`/api/devices/${deviceId}/credentials/bulk-detach`, { person_id: personId }),

  /**
   * Detach every credential owned by any member of `groupId` from the
   * device. Same semantics as detachByPerson, fanned out across the group.
   */
  detachByGroup: (deviceId: number, groupId: number) =>
    api.post<
      { detached: number; credentials: AttachedCredential[] },
      { detached: number; credentials: AttachedCredential[] }
    >(`/api/devices/${deviceId}/credentials/bulk-group-detach`, { group_id: groupId }),
};
