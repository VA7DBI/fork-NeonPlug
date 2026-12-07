/**
 * BC Interior amateur repeaters from ocarc.ca/frequencies.json (Okanagan Amateur Radio Club),
 * and the channels they make: each repeater's output to listen on, its input to transmit on,
 * and the tones to open it.
 *
 * Unlike data.ferritefw.dev (services/ferrite/client.ts), this endpoint sends no CORS headers
 * at all (confirmed live, not assumed) and, as served, appends a leaked PHP/Symfony debug trace
 * after the real JSON array -- so this fork's deployment proxies it same-origin at /api/ocarc
 * (see docker/Caddyfile-apps in the deployment repo), and extractOcarcJsonArray below finds the
 * bracket that actually closes the array rather than trusting JSON.parse on the raw body.
 */
import type { Channel, CTCSSDCS, Zone } from '../models';
import { createDefaultChannel } from '../utils/channelHelpers';
import { generateZoneId } from '../utils/zoneHelpers';
import { calculateDistance } from './repeaterFinder';

export const OCARC_API_PATH = '/api/ocarc';

interface OcarcWireRecord {
  field_callsign?: string;
  field_base_frequency?: string;
  field_tx_tone?: string;
  field_transmit_offset?: string;
  field_rx_tone?: string;
  field_mode_1?: string;
  field_lat_long?: string;
  field_coordinated_by?: string;
  field_s?: string;
  field_location?: string;
  title_1?: string;
  uuid?: string;
  nid?: string;
}

export interface OcarcRepeater {
  name: string;
  /** Output frequency in MHz -- what a radio receives, listed on the air. */
  mhz: number;
  /** Signed offset in MHz from output to input; 0 for simplex. */
  offsetMhz: number;
  /** What a radio must transmit to access the repeater. */
  encodeTone?: CTCSSDCS;
  /** What the repeater transmits back, for an optional receive squelch. */
  decodeTone?: CTCSSDCS;
  modes: string[];
  operational: boolean;
  lat: number | null;
  lon: number | null;
  distance: number;
  remoteId: string;
}

/**
 * Finds the `]` that actually closes the top-level array, tracking string/escape state so a
 * `]` or `[` inside a quoted field does not miscount, then parses only that prefix. See the
 * file header for why: the real endpoint appends non-JSON text after the array.
 */
export function extractOcarcJsonArray(raw: string): OcarcWireRecord[] {
  const text = String(raw ?? '');
  const start = text.indexOf('[');
  if (start < 0) throw new Error("OCARC response didn't contain a JSON array.");
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && inString) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === '[') depth++;
    else if (ch === ']') {
      depth--;
      if (depth === 0) {
        const parsed = JSON.parse(text.slice(start, i + 1));
        return Array.isArray(parsed) ? parsed : [];
      }
    }
  }
  throw new Error("OCARC response's JSON array was never closed.");
}

function offsetToMhz(value: string | undefined): number {
  if (!value?.trim()) return 0;
  const mhz = Number.parseFloat(value.replace(/[^\d.+-]/g, ''));
  return Number.isFinite(mhz) ? mhz : 0;
}

function toneFrom(value: string | undefined): CTCSSDCS | undefined {
  const trimmed = value?.trim() ?? '';
  if (!trimmed) return undefined;
  const hz = Number.parseFloat(trimmed.replace(/[^\d.]/g, ''));
  return Number.isFinite(hz) && hz > 0 ? { type: 'CTCSS', value: hz } : undefined;
}

function latLongFrom(value: string | undefined): { lat: number; lon: number } | null {
  if (!value?.trim()) return null;
  const parts = value.split(',').map((p) => Number.parseFloat(p.trim()));
  if (parts.length !== 2 || !parts.every((p) => Number.isFinite(p))) return null;
  return { lat: parts[0], lon: parts[1] };
}

function nameFrom(record: OcarcWireRecord): string {
  const stripped = String(record.title_1 ?? '').replace(/<[^>]*>/g, '').trim();
  return stripped || String(record.field_location ?? '').trim() || String(record.field_callsign ?? '').trim();
}

function modesFrom(value: string | undefined): string[] {
  const lower = String(value ?? '').toLowerCase();
  const found: string[] = [];
  const add = (keyword: string, mode: string) => {
    if (lower.includes(keyword) && !found.includes(mode)) found.push(mode);
  };
  add('dmr', 'DMR');
  add('d-star', 'D-STAR');
  add('fusion', 'Fusion');
  add('p25', 'P25');
  add('nxdn', 'NXDN');
  add('fm voice', 'FM');
  add('aprs', 'FM');
  add('packet', 'FM');
  return found.length ? found : ['Other'];
}

/** Every repeater in OCARC's catalogue, parsed into OcarcRepeater, distance from `latitude,longitude`. */
export async function fetchOcarcRepeaters(latitude: number, longitude: number): Promise<OcarcRepeater[]> {
  let response: Response;
  try {
    response = await fetch(OCARC_API_PATH);
  } catch {
    throw new Error("Couldn't reach the OCARC repeater directory. This search needs an internet connection.");
  }
  if (!response.ok) throw new Error(`OCARC repeater directory answered ${response.status}.`);
  const records = extractOcarcJsonArray(await response.text());

  const repeaters: OcarcRepeater[] = [];
  for (const record of records) {
    const callsign = String(record.field_callsign ?? '').trim().toUpperCase();
    const mhz = Number.parseFloat(record.field_base_frequency ?? '');
    if (!callsign || !Number.isFinite(mhz) || mhz <= 0) continue;

    const position = latLongFrom(record.field_lat_long);
    const status = String(record.field_s ?? '').trim();

    repeaters.push({
      name: nameFrom(record) || callsign,
      mhz,
      offsetMhz: offsetToMhz(record.field_transmit_offset),
      // field_tx_tone/field_rx_tone are confirmed to already be from the subscriber radio's
      // point of view (tx = what you transmit to access the repeater), not the repeater's --
      // verified directly against OCARC rather than assumed, so no flip is applied.
      encodeTone: toneFrom(record.field_tx_tone),
      decodeTone: toneFrom(record.field_rx_tone),
      modes: modesFrom(record.field_mode_1),
      operational: status === 'On Air' || status === 'On Air*',
      lat: position?.lat ?? null,
      lon: position?.lon ?? null,
      distance: position ? calculateDistance(latitude, longitude, position.lat, position.lon) : Number.POSITIVE_INFINITY,
      remoteId: String(record.uuid ?? record.nid ?? `${callsign}@${mhz}`),
    });
  }
  return repeaters;
}

/** OCARC repeaters within `radius` miles of a point, operational ones first unless `includeOffline`, nearest first. */
export async function findNearbyOcarcRepeaters(
  latitude: number,
  longitude: number,
  radius: number,
  includeOffline = false
): Promise<OcarcRepeater[]> {
  const all = await fetchOcarcRepeaters(latitude, longitude);
  return all
    .filter((r) => (includeOffline || r.operational) && r.distance <= radius)
    .sort((a, b) => a.distance - b.distance);
}

/** "146.920- 123.0" style text for the list. */
export function describeOcarcRepeater(r: OcarcRepeater): string {
  const shift = r.offsetMhz === 0 ? ' simplex' : `${r.offsetMhz > 0 ? '+' : '-'}${Math.abs(r.offsetMhz).toFixed(3)}`;
  const tone = r.encodeTone ? ` · ${r.encodeTone.value?.toFixed(1)}` : '';
  return `${r.mhz.toFixed(4)} MHz${shift}${tone}`;
}

/** One channel per repeater, in one zone. */
export function generateOcarcChannels(
  startChannelNumber: number,
  repeaters: OcarcRepeater[],
  zoneName = 'OCARC Repeaters'
): { channels: Channel[]; zones: Zone[] } {
  const channels = repeaters.map((r, i) =>
    createDefaultChannel({
      number: startChannelNumber + i,
      name: r.name.slice(0, 16),
      rxFrequency: r.mhz,
      txFrequency: Math.round((r.mhz + r.offsetMhz) * 100000) / 100000,
      mode: 'Analog',
      bandwidth: '25kHz',
      power: 'High',
      scanAdd: true,
      txCtcssDcs: r.encodeTone ?? { type: 'None' },
      rxCtcssDcs: r.decodeTone ?? { type: 'None' },
    })
  );
  const zones: Zone[] =
    channels.length > 0 ? [{ id: generateZoneId(), name: zoneName, channels: channels.map((c) => c.number) }] : [];
  return { channels, zones };
}
