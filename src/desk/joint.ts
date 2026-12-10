import { canonical, check, cmp, hex, InputFault, MAX_TICK, ranged } from '../binary/core.js';
import { readReel } from '../binary/reel.js';
import type { Review } from './review.js';

export interface Placement {
  delivery: string;
  receiver: string;
}

export interface AuditView {
  id: string;
  report: Review;
  placements: Placement[];
}

export interface CensusRecord {
  fingerprint: string;
  reel: string;
  station: string;
  part: number;
  mode: 'counter' | 'reference';
  device: string;
  era: number;
  segment: string;
  start: number;
  end: number;
  ticks: number[] | null;
}

export interface CensusDamage {
  reel: string;
  station: string | null;
  part: number | null;
  offset: number | null;
  code: string;
  detail: string;
}

export interface Census {
  records: CensusRecord[];
  damaged: CensusDamage[];
}

/*
 * A census walks every distinct physical reel once and lists each part by the
 * fingerprint of its actual bytes. Identity here is physical: two parts share
 * an observation only when their byte fingerprints match, never because their
 * decoded values happen to agree. Parts whose bytes fail their directory
 * digest or cannot be decoded keep their location but surrender any identity.
 */
export function census(inputs: readonly Buffer[]): Census {
  const unique = new Map<string, Buffer>();
  for (const raw of inputs) {
    unique.set(hex(raw), raw);
  }
  const records: CensusRecord[] = [];
  const damaged: CensusDamage[] = [];
  for (const [reel, raw] of [...unique].sort(([a], [b]) => cmp(a, b))) {
    let decoded;
    try {
      decoded = readReel(raw);
    } catch (error) {
      if (!(error instanceof InputFault)) {
        throw error;
      }
      damaged.push({ reel, station: null, part: null, offset: error.offset, code: error.code, detail: error.message });
      continue;
    }
    for (const block of decoded.blocks) {
      if (block.state === 'damaged') {
        damaged.push({ reel, station: decoded.station, part: block.part, offset: block.faultOffset, code: block.code, detail: block.detail });
        continue;
      }
      const item = block.block;
      records.push({
        fingerprint: block.fingerprint,
        reel,
        station: decoded.station,
        part: block.part,
        mode: item.mode,
        device: item.device,
        era: item.era,
        segment: item.segment,
        start: item.mode === 'reference' ? item.start : item.rows[0]!.tick,
        end: item.mode === 'reference' ? item.end : item.rows.at(-1)!.tick,
        ticks: item.mode === 'reference' ? [...item.ticks] : null,
      });
    }
  }
  return { records, damaged };
}

interface Use {
  fingerprint: string;
  role: 'counter' | 'reference';
  station: string;
  audit: string;
  window: string;
  start: number;
  end: number;
  reel: string;
  part: number;
}

export interface SegmentVerdict {
  window: string;
  audit: string;
  start: number;
  end: number;
  verdict: 'confirmed' | 'held';
  counts: number | null;
  measured: number;
  expected: number | null;
  competitions: { fingerprint: string; role: 'counter' | 'reference'; withStations: string[] }[];
}

export interface StationConclusion {
  station: string;
  status: 'confirmed' | 'partial' | 'held';
  confirmedTicks: number;
  confirmedCounts: number;
  heldTicks: number;
  fragments: number;
  segments: SegmentVerdict[];
}

/*
 * Joint acceptance over every audit found in the same processing. A section
 * keeps its verified verdict only when every physical record it rests on is
 * exclusive to its station inside [first,last). A record cited by two
 * stations holds both sections and is reported as a competition; stations
 * whose evidence never overlaps keep their own conclusions.
 */
export function jointReview(views: readonly AuditView[], physical: Census, first: number, last: number) {
  const a = ranged(first, 1, MAX_TICK - 1, 'joint range first');
  const b = ranged(last, a + 1, MAX_TICK, 'joint range last');

  const uses: Use[] = [];
  const seenUse = new Set<string>();
  interface Section {
    station: string;
    audit: string;
    window: string;
    start: number;
    end: number;
    measured: number;
    expected: number | null;
    origins: { fingerprint: string; role: 'counter' | 'reference' }[];
  }
  const sections: Section[] = [];
  for (const view of views) {
    for (const win of view.report.reviewed) {
      if (win.end <= a || win.start >= b) {
        continue;
      }
      for (const sec of win.sections) {
        if (sec.status !== 'verified' || sec.end <= a || sec.start >= b) {
          continue;
        }
        const station = sec.station;
        check(station !== null, 'format', 'verified section is missing its station');
        check(sec.measured !== null, 'format', 'verified section is missing its counts');
        const origins = [
          ...sec.counterOrigins.map(row => ({ fingerprint: row.fingerprint, role: 'counter' as const, reel: row.reel, part: row.part })),
          ...sec.referenceOrigins.map(row => ({ fingerprint: row.fingerprint, role: 'reference' as const, reel: row.reel, part: row.part })),
        ];
        for (const origin of origins) {
          const key = [origin.fingerprint, station, view.id, win.window, sec.start, sec.end].join('/');
          if (seenUse.has(key)) {
            continue;
          }
          seenUse.add(key);
          uses.push({
            fingerprint: origin.fingerprint, role: origin.role, station,
            audit: view.id, window: win.window, start: sec.start, end: sec.end, reel: origin.reel, part: origin.part,
          });
        }
        sections.push({
          station, audit: view.id, window: win.window, start: sec.start, end: sec.end,
          measured: sec.measured, expected: sec.expected,
          origins: origins.map(({ fingerprint, role }) => ({ fingerprint, role })),
        });
      }
    }
  }

  const usesByRecord = new Map<string, Use[]>();
  for (const use of uses) {
    const list = usesByRecord.get(use.fingerprint) ?? [];
    list.push(use);
    usesByRecord.set(use.fingerprint, list);
  }
  const contested = new Map<string, Use[]>();
  for (const [fingerprint, list] of usesByRecord) {
    if (new Set(list.map(use => use.station)).size > 1) {
      contested.set(fingerprint, list);
    }
  }

  const stationMap = new Map<string, {
    segments: SegmentVerdict[];
    confirmedTicks: number;
    confirmedCounts: number;
    heldTicks: number;
    fragments: number;
  }>();
  for (const item of sections) {
    const heldBy = [...new Map(item.origins
      .filter(origin => contested.has(origin.fingerprint))
      .map(origin => [origin.fingerprint, {
        fingerprint: origin.fingerprint,
        role: origin.role,
        withStations: [...new Set(contested.get(origin.fingerprint)!.map(use => use.station))]
          .filter(station => station !== item.station)
          .sort(cmp),
      }])).values()];
    const verdict = heldBy.length ? 'held' : 'confirmed';
    const full = item.start >= a && item.end <= b;
    let entry = stationMap.get(item.station);
    if (!entry) {
      entry = { segments: [], confirmedTicks: 0, confirmedCounts: 0, heldTicks: 0, fragments: 0 };
      stationMap.set(item.station, entry);
    }
    entry.segments.push({
      window: item.window,
      audit: item.audit,
      start: item.start,
      end: item.end,
      verdict,
      counts: verdict === 'confirmed' && full ? item.measured : null,
      measured: item.measured,
      expected: item.expected,
      competitions: heldBy.sort((x, y) => cmp(x.fingerprint, y.fingerprint)),
    });
    const covered = Math.min(item.end, b) - Math.max(item.start, a);
    if (verdict === 'confirmed') {
      entry.confirmedTicks += covered;
      if (full) {
        entry.confirmedCounts += item.measured;
      } else {
        entry.fragments++;
      }
    } else {
      entry.heldTicks += covered;
    }
  }
  const stations: StationConclusion[] = [...stationMap.entries()].sort(([x], [y]) => cmp(x, y)).map(([station, entry]) => {
    entry.segments.sort((x, y) => x.start - y.start || cmp(x.window, y.window) || cmp(x.audit, y.audit));
    const confirmed = entry.segments.filter(row => row.verdict === 'confirmed').length;
    return {
      station,
      status: confirmed === entry.segments.length ? 'confirmed' : confirmed ? 'partial' : 'held',
      confirmedTicks: entry.confirmedTicks,
      confirmedCounts: entry.confirmedCounts,
      heldTicks: entry.heldTicks,
      fragments: entry.fragments,
      segments: entry.segments,
    };
  });

  const competitions = [...contested.entries()].sort(([x], [y]) => cmp(x, y)).map(([fingerprint, list]) => ({
    fingerprint,
    role: list[0]!.role,
    stations: [...new Set(list.map(use => use.station))].sort(cmp),
    uses: [...list]
      .sort((x, y) => cmp(x.station, y.station) || cmp(x.audit, y.audit) || x.start - y.start || cmp(x.window, y.window))
      .map(({ station, audit, window, start, end, reel, part }) => ({ station, audit, window, start, end, reel, part })),
  }));

  const copies = new Map<string, CensusRecord[]>();
  for (const record of physical.records) {
    const list = copies.get(record.fingerprint) ?? [];
    list.push(record);
    copies.set(record.fingerprint, list);
  }
  const forwarded = [...copies.entries()]
    .filter(([, list]) => list.length > 1)
    .sort(([x], [y]) => cmp(x, y))
    .map(([fingerprint, list]) => ({
      fingerprint,
      mode: list[0]!.mode,
      device: list[0]!.device,
      era: list[0]!.era,
      segment: list[0]!.segment,
      copies: list
        .map(({ reel, station, part }) => ({ reel, station, part }))
        .sort((x, y) => cmp(x.reel, y.reel) || x.part - y.part),
    }));

  const identical = new Map<string, CensusRecord[]>();
  for (const record of physical.records) {
    if (record.mode !== 'reference') {
      continue;
    }
    const key = [record.device, record.era, record.start, record.end, (record.ticks ?? []).join(',')].join('/');
    const list = identical.get(key) ?? [];
    list.push(record);
    identical.set(key, list);
  }
  const coincident = [...identical.values()]
    .filter(list => new Set(list.map(record => record.fingerprint)).size > 1)
    .map(list => {
      const head = list[0]!;
      return {
        device: head.device,
        era: head.era,
        start: head.start,
        end: head.end,
        pulses: head.ticks?.length ?? 0,
        records: list
          .map(({ fingerprint, reel, station, part }) => ({ fingerprint, reel, station, part }))
          .sort((x, y) => cmp(x.reel, y.reel) || x.part - y.part || cmp(x.fingerprint, y.fingerprint)),
      };
    })
    .sort((x, y) => cmp(x.device, y.device) || x.era - y.era || x.start - y.start || x.end - y.end);

  const unverifiable = [...physical.damaged].sort((x, y) => cmp(x.reel, y.reel) || (x.part ?? 0) - (y.part ?? 0));

  const audits = views.map(view => ({
    id: view.id,
    table: view.report.table,
    order: view.report.order,
    placements: [...view.placements].sort((x, y) => cmp(x.delivery, y.delivery) || cmp(x.receiver, y.receiver)),
  })).sort((x, y) => cmp(x.id, y.id));

  const facts = { range: { first: a, last: b }, audits, stations, competitions, forwarded, coincident, unverifiable };
  return { ...facts, id: hex(canonical(facts)) };
}

export type JointReport = ReturnType<typeof jointReview>;
