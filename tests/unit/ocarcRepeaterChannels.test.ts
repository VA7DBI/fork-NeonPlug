import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  extractOcarcJsonArray,
  findNearbyOcarcRepeaters,
  generateOcarcChannels,
  describeOcarcRepeater,
  type OcarcRepeater,
} from '../../src/services/ocarcRepeaterChannels';

// Kelowna, BC -- near all three fixture repeaters below.
const HERE = { lat: 49.888, lon: -119.496 };

// A realistic slice of ocarc.ca/frequencies.json's own shape, with the same
// leaked PHP/Symfony debug trace the real endpoint appends after its JSON
// array (confirmed live against ocarc.ca, not assumed).
const WIRE_WITH_TRACE = `[
  {
    "field_callsign": "VE7RAA",
    "field_base_frequency": "146.940",
    "field_transmit_offset": "-0.60 MHz",
    "field_tx_tone": "103.5",
    "field_rx_tone": "103.5",
    "field_mode_1": "FM Voice",
    "field_lat_long": "49.888,-119.496",
    "field_s": "On Air",
    "field_location": "Kelowna",
    "title_1": "<a href=\\"/node/1\\">Kelowna</a>",
    "uuid": "u-1"
  },
  {
    "field_callsign": "VA7DMR",
    "field_base_frequency": "443.825",
    "field_transmit_offset": "+5.00 MHz",
    "field_tx_tone": "",
    "field_rx_tone": "",
    "field_mode_1": "DMR, FM Voice",
    "field_lat_long": "49.900,-119.500",
    "field_s": "On Air*",
    "field_location": "Kelowna",
    "title_1": "<a href=\\"/node/2\\">Kelowna DMR</a>",
    "uuid": "u-2"
  },
  {
    "field_callsign": "VE7OFF",
    "field_base_frequency": "146.760",
    "field_transmit_offset": "-0.60 MHz",
    "field_tx_tone": "",
    "field_rx_tone": "",
    "field_mode_1": "FM Voice",
    "field_lat_long": "49.700,-119.300",
    "field_s": "Off Air",
    "field_location": "Vernon",
    "title_1": "<a href=\\"/node/3\\">Vernon</a>",
    "uuid": "u-3"
  }
]
#0 Drupal\\Core\\EventSubscriber\\FinishResponseSubscriber->onKernelTerminate() called at [/var/www/html/vendor/symfony/event-dispatcher/EventDispatcher.php:xxx]`;

describe('OCARC JSON extraction', () => {
  it('finds the array even with the trailing debug trace', () => {
    const records = extractOcarcJsonArray(WIRE_WITH_TRACE);
    expect(records).toHaveLength(3);
    expect(records[0].field_callsign).toBe('VE7RAA');
  });

  it('refuses text with no array at all', () => {
    expect(() => extractOcarcJsonArray('not json')).toThrow();
  });

  it('refuses an array that never closes', () => {
    expect(() => extractOcarcJsonArray('[{"a": 1}')).toThrow();
  });

  it('is not fooled by brackets inside quoted fields', () => {
    const records = extractOcarcJsonArray('[{"field_location": "Site [north]"}]');
    expect(records).toHaveLength(1);
    expect(records[0].field_location).toBe('Site [north]');
  });
});

describe('finding nearby OCARC repeaters', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('only keeps operational repeaters within radius by default', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, text: async () => WIRE_WITH_TRACE })));
    const nearby = await findNearbyOcarcRepeaters(HERE.lat, HERE.lon, 50);
    // name comes from title_1 (stripped of its anchor tag), not the callsign.
    expect(nearby.map((r) => r.name)).toEqual(['Kelowna', 'Kelowna DMR']);
  });

  it('includes off-air repeaters when asked', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, text: async () => WIRE_WITH_TRACE })));
    const nearby = await findNearbyOcarcRepeaters(HERE.lat, HERE.lon, 50, true);
    expect(nearby.map((r) => r.name)).toContain('Vernon');
  });

  it('raises a plain-language error when the network fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('network down');
    }));
    await expect(findNearbyOcarcRepeaters(HERE.lat, HERE.lon, 50)).rejects.toThrow(/internet connection/);
  });

  it('raises when the proxy itself answers with an error status', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 502, text: async () => '' })));
    await expect(findNearbyOcarcRepeaters(HERE.lat, HERE.lon, 50)).rejects.toThrow(/502/);
  });
});

describe('channels from OCARC repeaters', () => {
  const repeaters: OcarcRepeater[] = [
    {
      name: 'Kelowna',
      mhz: 146.94,
      offsetMhz: -0.6,
      encodeTone: { type: 'CTCSS', value: 103.5 },
      decodeTone: { type: 'CTCSS', value: 103.5 },
      modes: ['FM'],
      operational: true,
      lat: 49.888,
      lon: -119.496,
      distance: 0.4,
      remoteId: 'u-1',
    },
    {
      name: 'Kelowna DMR',
      mhz: 443.825,
      offsetMhz: 5,
      modes: ['DMR', 'FM'],
      operational: true,
      lat: 49.9,
      lon: -119.5,
      distance: 1.1,
      remoteId: 'u-2',
    },
  ];

  it('listens on the output and transmits on the shifted input', () => {
    const { channels } = generateOcarcChannels(1, repeaters);
    expect(channels[0]).toMatchObject({ number: 1, name: 'Kelowna', mode: 'Analog' });
    expect(channels[0].rxFrequency).toBe(146.94);
    expect(channels[0].txFrequency).toBeCloseTo(146.34, 5);
    expect(channels[1].txFrequency).toBeCloseTo(448.825, 5);
  });

  it('sends the tone a radio needs to open the repeater, direct from the feed', () => {
    const { channels } = generateOcarcChannels(1, repeaters);
    expect(channels[0].txCtcssDcs).toEqual({ type: 'CTCSS', value: 103.5 });
    expect(channels[0].rxCtcssDcs).toEqual({ type: 'CTCSS', value: 103.5 });
    // No tone on the feed: receive stays open.
    expect(channels[1].txCtcssDcs).toEqual({ type: 'None' });
    expect(channels[1].rxCtcssDcs).toEqual({ type: 'None' });
  });

  it('puts them in one zone named for the source', () => {
    const { zones } = generateOcarcChannels(1, repeaters);
    expect(zones).toHaveLength(1);
    expect(zones[0].name).toBe('OCARC Repeaters');
    expect(zones[0].channels).toEqual([1, 2]);
    expect(generateOcarcChannels(1, []).zones).toEqual([]);
  });

  it('describes a repeater the way a ham writes it', () => {
    expect(describeOcarcRepeater(repeaters[0])).toBe('146.9400 MHz-0.600 · 103.5');
    expect(describeOcarcRepeater(repeaters[1])).toBe('443.8250 MHz+5.000');
  });
});
