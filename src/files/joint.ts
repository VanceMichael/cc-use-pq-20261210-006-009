import { ByteSink, check, cmp, hex, MAX_TICK, ranged, sha, SliceReader } from '../binary/core.js';
import { auditInputs, openAudit } from './audit.js';
import { deliveryRecords, DELIVERY_BOUNDS } from './handoff.js';
import { census, jointReview, type AuditView, type JointReport } from '../desk/joint.js';

export const MAX_DELIVERIES = 12;
export const MAX_JOINT = 32 * 1024 * 1024;

function analyze(deliveries: readonly Buffer[], first: number, last: number): { report: JointReport; packed: Buffer[] } {
  const unique = new Map<string, Buffer>();
  for (const raw of deliveries) {
    check(raw.length <= DELIVERY_BOUNDS.maximumBytes, 'limit', 'delivery exceeds its byte budget');
    unique.set(hex(raw), raw);
  }
  check(unique.size >= 1 && unique.size <= MAX_DELIVERIES, 'limit', 'joint delivery count invalid');
  const packed = [...unique].sort(([x], [y]) => cmp(x, y));
  const views = new Map<string, AuditView>();
  const reels = new Map<string, Buffer>();
  for (const [delivery, raw] of packed) {
    for (const record of deliveryRecords(raw)) {
      const proof = openAudit(record.raw);
      const view = views.get(record.id);
      if (view) {
        view.placements.push({ delivery, receiver: record.station });
      } else {
        views.set(record.id, { id: record.id, report: proof.report, placements: [{ delivery, receiver: record.station }] });
      }
      for (const input of auditInputs(record.raw)) {
        reels.set(hex(input), input);
      }
    }
  }
  check(views.size >= 1, 'value', 'deliveries contain no audits');
  const report = jointReview([...views.values()], census([...reels.values()]), first, last);
  return { report, packed: packed.map(([, raw]) => raw) };
}

export function issueJoint(deliveries: readonly Buffer[], first: number, last: number): Buffer {
  const a = ranged(first, 1, MAX_TICK - 1, 'joint range first');
  const b = ranged(last, a + 1, MAX_TICK, 'joint range last');
  const { report, packed } = analyze(deliveries, a, b);
  const writer = new ByteSink(MAX_JOINT - 32)
    .append(Buffer.from('BCJ1'))
    .u32(a)
    .u32(b)
    .append(Buffer.from(report.id, 'hex'))
    .byte(packed.length);
  for (const raw of packed) {
    writer.u32(raw.length).append(sha(raw)).append(raw);
  }
  const body = writer.output();
  return Buffer.concat([body, sha(body)]);
}

export function openJoint(raw: Buffer) {
  check(raw.length <= MAX_JOINT, 'limit', 'joint file exceeds byte budget');
  check(raw.length > 32, 'short', 'joint summary is absent');
  const content = raw.subarray(0, -32);
  check(sha(content).equals(raw.subarray(-32)), 'integrity', 'joint summary differs', content.length);
  const reader = new SliceReader(content);
  reader.token('BCJ1');
  const first = reader.u32();
  const last = reader.u32();
  check(first > 0 && last > first && last <= MAX_TICK, 'value', 'joint range is invalid', 4);
  const expected = reader.read(32).toString('hex');
  const count = reader.byte();
  check(count >= 1 && count <= MAX_DELIVERIES, 'limit', 'joint delivery count invalid', reader.location - 1);
  const deliveries: Buffer[] = [];
  let left = MAX_JOINT;
  for (let n = 0; n < count; n++) {
    const size = reader.u32();
    check(size <= DELIVERY_BOUNDS.maximumBytes && size <= left, 'limit', 'archived delivery exceeds byte budget', reader.location - 4);
    left -= size;
    const digest = reader.read(32);
    const start = reader.location;
    const data = reader.read(size);
    check(sha(data).equals(digest), 'integrity', 'archived delivery differs from its fingerprint', start);
    deliveries.push(data);
  }
  reader.done();
  const { report } = analyze(deliveries, first, last);
  check(report.id === expected, 'integrity', 'joint claim does not match the original processing');
  return { verified: true, archive: hex(raw), range: { first, last }, report };
}
