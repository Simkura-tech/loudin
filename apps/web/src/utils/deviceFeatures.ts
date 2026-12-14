/**
 * Human-readable summary of what a device can do, from its capability tiers.
 *
 * Works on any hardware provider: it reads Loudin's neutral vocabulary
 * (documented in apps/api/hardware/provider.js) and never a vendor's. Names it
 * doesn't know are shown prettified instead of dropped, so a provider that
 * adds a capability is visible before the UI learns a nicer label.
 */

import type { LookupDevice } from '../services/access/devices';

export interface FeatureChip {
  key: string;
  label: string;
  /** Extra detail, e.g. the card formats behind "Cards". */
  detail?: string;
}

const CAPABILITY_LABELS: Record<string, string> = {
  'lock-control':     'Remote lock control',
  'credential-store': 'Stores PINs & cards',
  'schedules':        'Schedules & holidays',
  'power':            'Power reporting',
  'connectivity':     'Network reporting',
};

const FEATURE_LABELS: Record<string, string> = {
  'door-position-sensing': 'Door position sensing',
};

const TRANSPORT_LABELS = { cellular: 'Cellular', wifi: 'Wi-Fi', ethernet: 'Ethernet' } as const;

const CARD_FORMAT_LABELS: Record<string, string> = {
  pin: 'PIN', '26-bit': '26-bit', 'mifare-1k': 'Mifare', 'hid-34': 'HID 34-bit', 'hid-37': 'HID 37-bit',
};

function pretty(slug: string): string {
  const words = slug.replace(/[-_.]+/g, ' ').trim();
  return words ? words[0].toUpperCase() + words.slice(1) : slug;
}

type Facts = Pick<LookupDevice,
  'capabilities' | 'features' | 'supported' | 'card_formats' | 'num_doors' | 'power_type' | 'connectivity_transport'>;

/**
 * Chips describing the hardware, most important first. An empty list means the
 * provider reported nothing — callers should say "capabilities unknown", not
 * "none".
 */
export function summarizeFeatures(d: Facts): FeatureChip[] {
  const chips: FeatureChip[] = [];

  if (d.num_doors != null) {
    chips.push({ key: 'doors', label: d.num_doors === 1 ? '1 door' : `${d.num_doors} doors` });
  }
  if (d.power_type) {
    chips.push({ key: 'power_type', label: d.power_type === 'battery' ? 'Battery powered' : 'Plug-in power' });
  }
  if (d.connectivity_transport) {
    chips.push({ key: 'transport', label: TRANSPORT_LABELS[d.connectivity_transport] });
  }

  const formats = d.card_formats ?? d.supported?.cardFormats ?? null;
  for (const cap of d.capabilities ?? []) {
    // 'power' and 'connectivity' are already covered by the facts above when known.
    if (cap === 'power' && d.power_type) continue;
    if (cap === 'connectivity' && d.connectivity_transport) continue;
    const chip: FeatureChip = { key: `cap:${cap}`, label: CAPABILITY_LABELS[cap] ?? pretty(cap) };
    if (cap === 'credential-store' && formats?.length) {
      chip.detail = formats.map((f) => CARD_FORMAT_LABELS[f] ?? f).join(', ');
    }
    chips.push(chip);
  }

  for (const [flag, on] of Object.entries(d.features ?? {})) {
    if (on) chips.push({ key: `feat:${flag}`, label: FEATURE_LABELS[flag] ?? pretty(flag) });
  }

  const readers = d.supported?.['doors.reader.technology'];
  if (readers?.length) {
    chips.push({ key: 'readers', label: 'Readers', detail: readers.join(', ') });
  }

  return chips;
}
