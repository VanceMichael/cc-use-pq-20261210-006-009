import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { InputFault, hex } from '../src/binary/core.js';
import { type Pulses, type Track } from '../src/binary/block.js';
import { type Binding, type WorkOrder } from '../src/desk/registry.js';
import { issueAudit, openAudit } from '../src/files/audit.js';
import { packDelivery } from '../src/files/handoff.js';
import { issueJoint, openJoint } from '../src/files/joint.js';
import { command } from '../src/main.js';
import { counter, damage, reference, shipment } from './fixture.js';

const POSITIONS = [110, 120, 130, 140, 150];

function resign(raw: Buffer): Buffer {
  const body = raw.subarray(0, -32);
  return Buffer.concat([body, createHash('sha256').update(body).digest()]);
}

function bindingFor(table: string, station: string, start = 100, end = 200): Binding {
  return { table, station, device: 'counter-a', era: 1, start, end, scale: 10, capacity: 10 };
}

function orderFor(id: string, table: string, start = 100, end = 200): WorkOrder {
  return { id, table, holdLimit: 0, windows: [{ tag: 'round', start, end }] };
}

function auditOf(station: string, table: string, shipmentName: string, blocks: (Track | Pulses)[], extra: Buffer[] = []) {
  return issueAudit([shipment(shipmentName, blocks, station), ...extra], [bindingFor(table, station)], orderFor(`order-${table}`, table));
}

function stationsOf(report: ReturnType<typeof openJoint>['report']) {
  return new Map(report.stations.map(row => [row.station, row]));
}

test('one physical record backing two stations holds both while an unrelated station stays confirmed', () => {
  const shared = reference('spare-pulses', 100, 200, POSITIONS);
  const auditN = auditOf('north', 'table-n', 'ship-n', [counter('reading-n', [[100, 10], [200, 60]]), shared]);
  const auditS = auditOf('south', 'table-s', 'ship-s', [counter('reading-s', [[100, 5], [200, 55]]), shared]);
  const auditE = auditOf('east', 'table-e', 'ship-e', [
    counter('reading-e', [[100, 0], [200, 40]]),
    reference('own-pulses', 100, 200, [105, 135, 165, 195]),
  ]);
  const slipA = packDelivery([{ station: 'gallery-a', raw: auditN }, { station: 'gallery-a', raw: auditE }]);
  const slipB = packDelivery([{ station: 'gallery-b', raw: auditS }]);

  const credential = issueJoint([slipA, slipB], 100, 200);
  assert.deepEqual(issueJoint([slipB, slipA], 100, 200), credential);
  const joint = openJoint(credential);
  assert.equal(joint.verified, true);
  assert.equal(joint.archive, hex(credential));
  assert.deepEqual(joint.range, { first: 100, last: 200 });
  assert.equal(joint.report.audits.length, 3);

  const stations = stationsOf(joint.report);
  assert.equal(stations.get('north')?.status, 'held');
  assert.equal(stations.get('south')?.status, 'held');
  assert.equal(stations.get('east')?.status, 'confirmed');
  assert.equal(stations.get('east')?.confirmedCounts, 40);
  assert.equal(stations.get('east')?.confirmedTicks, 100);

  assert.equal(joint.report.competitions.length, 1);
  const competition = joint.report.competitions[0]!;
  assert.equal(competition.role, 'reference');
  assert.deepEqual(competition.stations, ['north', 'south']);
  assert.equal(competition.uses.length, 2);

  const northSegment = stations.get('north')?.segments[0];
  assert.equal(northSegment?.verdict, 'held');
  assert.equal(northSegment?.counts, null);
  assert.deepEqual(northSegment?.competitions[0]?.withStations, ['south']);

  const forwarded = joint.report.forwarded.find(row => row.segment === 'spare-pulses');
  assert.equal(forwarded?.copies.length, 2);
  assert.deepEqual(forwarded?.copies.map(row => row.station).sort(), ['north', 'south']);

  // each handed-out station credential still reviews on its own
  assert.equal(openAudit(auditN).verified, true);
  assert.equal(openAudit(auditN).report.complete, true);
});

test('identical pulse positions in independently held records are not the same observation', () => {
  const auditN = auditOf('north', 'table-n', 'ship-n2', [
    counter('reading-n', [[100, 10], [200, 60]]),
    reference('spare-pulses', 100, 200, POSITIONS),
  ]);
  const auditS = auditOf('south', 'table-s', 'ship-s2', [
    counter('reading-s', [[100, 5], [200, 55]]),
    reference('spare-copy', 100, 200, POSITIONS),
  ]);
  const slip = packDelivery([{ station: 'gallery-a', raw: auditN }, { station: 'gallery-b', raw: auditS }]);
  const joint = openJoint(issueJoint([slip], 100, 200));
  assert.equal(joint.report.competitions.length, 0);
  assert.deepEqual(joint.report.stations.map(row => row.status), ['confirmed', 'confirmed']);
  assert.equal(joint.report.forwarded.length, 0);
  assert.equal(joint.report.coincident.length, 1);
  const coincident = joint.report.coincident[0]!;
  assert.equal(coincident.pulses, 5);
  assert.equal(coincident.records.length, 2);
  assert.equal(new Set(coincident.records.map(row => row.fingerprint)).size, 2);
  assert.deepEqual(coincident.records.map(row => row.station).sort(), ['north', 'south']);
});

test('damaged and unreadable parts are unverifiable but disqualify nobody', () => {
  const westReel = shipment('ship-w', [
    counter('reading-w', [[100, 0], [200, 50]]),
    reference('west-pulses', 100, 200, POSITIONS),
    counter('spare-counter', [[300, 0], [400, 10]]),
  ], 'west');
  const auditW = issueAudit(
    [damage(westReel, 3), Buffer.from('not a reel')],
    [bindingFor('table-w', 'west')],
    orderFor('order-table-w', 'table-w'),
  );
  const auditE = auditOf('east', 'table-e', 'ship-e2', [
    counter('reading-e', [[100, 0], [200, 40]]),
    reference('own-pulses', 100, 200, [105, 135, 165, 195]),
  ]);
  const slip = packDelivery([{ station: 'gallery-a', raw: auditW }, { station: 'gallery-b', raw: auditE }]);
  const joint = openJoint(issueJoint([slip], 100, 200));
  const stations = stationsOf(joint.report);
  assert.equal(stations.get('west')?.status, 'confirmed');
  assert.equal(stations.get('east')?.status, 'confirmed');
  assert.equal(joint.report.competitions.length, 0);
  assert.equal(joint.report.unverifiable.length, 2);
  const damagedPart = joint.report.unverifiable.find(row => row.station === 'west');
  assert.equal(damagedPart?.part, 3);
  const brokenReel = joint.report.unverifiable.find(row => row.station === null);
  assert.equal(brokenReel?.reel, hex(Buffer.from('not a reel')));
  assert.equal(brokenReel?.part, null);
});

test('a station reusing its own record across windows is not a competition', () => {
  const order: WorkOrder = {
    id: 'order-two', table: 'table-n', holdLimit: 0,
    windows: [{ tag: 'first', start: 100, end: 200 }, { tag: 'second', start: 200, end: 300 }],
  };
  const audit = issueAudit([shipment('ship-n3', [
    counter('reading-n', [[100, 10], [200, 30], [300, 50]]),
    reference('spanning-pulses', 100, 300, [110, 150, 210, 260]),
  ], 'north')], [bindingFor('table-n', 'north', 100, 300)], order);
  const joint = openJoint(issueJoint([packDelivery([{ station: 'gallery-a', raw: audit }])], 100, 300));
  assert.equal(joint.report.competitions.length, 0);
  const station = joint.report.stations[0]!;
  assert.equal(station.status, 'confirmed');
  assert.equal(station.segments.length, 2);
  assert.equal(station.confirmedCounts, 40);
  assert.equal(station.confirmedTicks, 200);
});

test('competition is scoped to the requested range', () => {
  const shared = reference('spare-wide', 100, 400, [110, 150, 310, 350]);
  const auditN = issueAudit(
    [shipment('ship-n4', [counter('reading-n', [[100, 0], [200, 20]]), shared], 'north')],
    [bindingFor('table-n', 'north', 100, 200)],
    orderFor('order-n', 'table-n', 100, 200),
  );
  const auditS = issueAudit(
    [shipment('ship-s4', [counter('reading-s', [[300, 0], [400, 20]]), shared], 'south')],
    [bindingFor('table-s', 'south', 300, 400)],
    orderFor('order-s', 'table-s', 300, 400),
  );
  const slipA = packDelivery([{ station: 'gallery-a', raw: auditN }]);
  const slipB = packDelivery([{ station: 'gallery-b', raw: auditS }]);

  const narrow = openJoint(issueJoint([slipA, slipB], 100, 200));
  assert.equal(narrow.report.audits.length, 2);
  assert.equal(narrow.report.competitions.length, 0);
  assert.deepEqual(narrow.report.stations.map(row => row.station), ['north']);
  assert.equal(narrow.report.stations[0]?.status, 'confirmed');

  const wide = openJoint(issueJoint([slipA, slipB], 100, 400));
  assert.equal(wide.report.competitions.length, 1);
  assert.deepEqual(wide.report.stations.map(row => row.status), ['held', 'held']);
});

test('a shared counter record holds both sides just like a shared reference', () => {
  const sharedTrack = counter('shared-reading', [[100, 10], [200, 60]]);
  const auditN = auditOf('north', 'table-n', 'ship-n5', [sharedTrack, reference('n-pulses', 100, 200, POSITIONS)]);
  const auditS = auditOf('south', 'table-s', 'ship-s5', [sharedTrack, reference('s-pulses', 100, 200, POSITIONS)]);
  const slip = packDelivery([{ station: 'gallery-a', raw: auditN }, { station: 'gallery-b', raw: auditS }]);
  const joint = openJoint(issueJoint([slip], 100, 200));
  assert.equal(joint.report.competitions.length, 1);
  assert.equal(joint.report.competitions[0]?.role, 'counter');
  assert.deepEqual(joint.report.stations.map(row => row.status), ['held', 'held']);
});

test('the joint credential rejects truncation and tampering', () => {
  const audit = auditOf('north', 'table-n', 'ship-n6', [
    counter('reading-n', [[100, 10], [200, 60]]),
    reference('own-pulses', 100, 200, POSITIONS),
  ]);
  const slip = packDelivery([{ station: 'gallery-a', raw: audit }]);
  const credential = issueJoint([slip], 100, 200);
  assert.throws(() => openJoint(credential.subarray(0, -1)), InputFault);
  assert.throws(() => issueJoint([slip], 200, 200), InputFault);
  assert.throws(() => issueJoint([], 100, 200), InputFault);

  const claim = Buffer.from(credential);
  claim[20]! ^= 1;
  assert.throws(() => openJoint(resign(claim)), /joint claim does not match/);

  const body = Buffer.from(credential);
  const at = body.indexOf(slip);
  assert.ok(at > 0);
  body[at + 10]! ^= 1;
  assert.throws(() => openJoint(resign(body)), /archived delivery differs/);
});

test('joint and joint-verify commands round-trip through files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bench-joint-'));
  try {
    const shared = reference('spare-pulses', 100, 200, POSITIONS);
    const auditN = auditOf('north', 'table-n', 'ship-n7', [counter('reading-n', [[100, 10], [200, 60]]), shared]);
    const auditS = auditOf('south', 'table-s', 'ship-s7', [counter('reading-s', [[100, 5], [200, 55]]), shared]);
    const auditE = auditOf('east', 'table-e', 'ship-e7', [
      counter('reading-e', [[100, 0], [200, 40]]),
      reference('own-pulses', 100, 200, [105, 135, 165, 195]),
    ]);
    const auditPath = join(root, 'north.bca');
    const slipAPath = join(root, 'slip-a.bcd');
    const slipBPath = join(root, 'slip-b.bcd');
    const jointPath = join(root, 'round.bcj');
    await writeFile(auditPath, auditN);
    await writeFile(slipAPath, packDelivery([{ station: 'gallery-a', raw: auditN }, { station: 'gallery-a', raw: auditE }]));
    await writeFile(slipBPath, packDelivery([{ station: 'gallery-b', raw: auditS }]));

    const summary = await command('joint', [jointPath, '100', '200', slipAPath, slipBPath]);
    assert.ok(summary && typeof summary === 'object');
    const receipt = summary as { confirmed: string[]; held: string[]; competitions: number; joint: string };
    assert.deepEqual(receipt.held, ['north', 'south']);
    assert.deepEqual(receipt.confirmed, ['east']);
    assert.equal(receipt.competitions, 1);
    assert.equal(receipt.joint, hex(await readFile(jointPath)));

    const verified = await command('joint-verify', [jointPath]) as { verified: boolean; report: ReturnType<typeof openJoint>['report'] };
    assert.equal(verified.verified, true);
    assert.equal(verified.report.competitions.length, 1);

    const standalone = await command('verify', [auditPath]);
    assert.ok(standalone && typeof standalone === 'object' && 'verified' in standalone && standalone.verified);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('joint verification of forty 100-block shipments peaks under 128 MiB', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bench-joint-scale-'));
  try {
    const sharedRef = reference('ref-st-01-0', 1, 43, [6, 9]);
    const audits: Buffer[] = [];
    for (let n = 1; n <= 40; n++) {
      const name = `st-${String(n).padStart(2, '0')}`;
      const blocks: (Track | Pulses)[] = [
        counter(`trk-${name}-0`, [[1, 0], [2000, 500]]),
        counter(`trk-${name}-1`, [[2000, 500], [4000, 1000]]),
        counter(`trk-${name}-2`, [[1000, 250], [3000, 750]]),
        counter(`trk-${name}-3`, [[1500, 400], [3500, 900]]),
      ];
      for (let k = 0; k < 96; k++) {
        const start = 1 + 42 * k;
        const end = Math.min(start + 42, 4000);
        blocks.push(k === 0 && name === 'st-02' ? sharedRef : reference(`ref-${name}-${k}`, start, end, [start + 5, start + 8]));
      }
      let reel = shipment(`ship-${name}`, blocks, name);
      if (name === 'st-05') {
        reel = damage(reel, 3);
      }
      const table = `table-${name}`;
      const binding: Binding = { table, station: name, device: 'counter-a', era: 1, start: 1, end: 4000, scale: 2, capacity: 100 };
      const order: WorkOrder = {
        id: `order-${name}`, table, holdLimit: 1000000,
        windows: [{ tag: 'w1', start: 1, end: 2000 }, { tag: 'w2', start: 2000, end: 4000 }],
      };
      audits.push(issueAudit([reel], [binding], order));
    }
    const deliveries: string[] = [];
    for (let d = 0; d < 4; d++) {
      const records = audits.slice(d * 10, d * 10 + 10).map((raw, i) => ({ station: `desk-${String(i + 1).padStart(2, '0')}`, raw }));
      const path = join(root, `slip-${d}.bcd`);
      await writeFile(path, packDelivery(records));
      deliveries.push(path);
    }
    const out = join(root, 'round.bcj');
    const here = fileURLToPath(new URL('.', import.meta.url));
    const run = spawnSync(process.execPath, [join(here, 'peak.js'), out, '1', '4000', ...deliveries], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    const peak = JSON.parse(run.stdout.trim().split('\n').at(-1)!) as { peakKB: number };
    assert.ok(peak.peakKB <= 128 * 1024, `peak memory ${peak.peakKB} KiB exceeds 128 MiB`);

    const joint = openJoint(await readFile(out));
    assert.equal(joint.report.stations.length, 40);
    assert.equal(joint.report.competitions.length, 1);
    assert.deepEqual(joint.report.competitions[0]?.stations, ['st-01', 'st-02']);
    assert.deepEqual(joint.report.stations.filter(row => row.status === 'partial').map(row => row.station), ['st-01', 'st-02']);
    assert.equal(joint.report.stations.filter(row => row.status === 'confirmed').length, 38);
    assert.equal(joint.report.unverifiable.length, 1);
    assert.deepEqual(
      [joint.report.unverifiable[0]?.station, joint.report.unverifiable[0]?.part],
      ['st-05', 3],
    );
    // identical pulse positions everywhere else did not merge distinct records
    assert.ok(joint.report.coincident.length > 0);
    assert.ok(joint.report.forwarded.some(row => row.copies.length === 2));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
