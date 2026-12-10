import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readReel } from '../src/binary/reel.js';
import { stationInventory } from '../src/desk/inventory.js';
import { reviewInbox } from '../src/desk/review.js';
import { openAudit } from '../src/files/audit.js';
import { stationReceipt } from '../src/files/handoff.js';
import { command } from '../src/main.js';
import { bench, damage, later, regular, second, window, work } from '../tests/fixture.js';

const folder=await mkdtemp(join(tmpdir(),'bench-accept-'));
try {
  const early=regular();
  const late=second();
  const broken=damage(early,2);
  const roster=[{...bench,end:140},later];
  const request={...work,windows:[{...window,end:170}]};
  assert.deepEqual(readReel(broken).blocks.map(row=>row.state),['decoded','damaged']);
  const inventory=stationInventory([broken,late],roster,'north');
  assert.equal(inventory.physical.damagedParts,1);
  const partial=reviewInbox([broken,late],roster,request);
  assert.deepEqual(partial.reviewed[0]?.sections.map(row=>[row.era,row.reason]),[[1,'reference-gap'],[2,null]]);
  assert.equal(partial.reviewed[0]?.verifiedCounts,15);

  const reg=join(folder,'registry.json');
  const order=join(folder,'order.json');
  const first=join(folder,'first.bct');
  const next=join(folder,'second.bct');
  const audit=join(folder,'confirmed.bca');
  const dispatch=join(folder,'confirmed.bcd');
  await writeFile(reg,JSON.stringify(roster));
  await writeFile(order,JSON.stringify(request));
  await writeFile(first,early);
  await writeFile(next,late);
  await command('issue',[reg,order,audit,first,next]);
  await command('handoff',[dispatch,'gallery-desk',audit]);
  const proof=openAudit(await readFile(audit));
  assert.equal(proof.report.reviewed[0]?.verifiedCounts,35);
  await rm(first);
  await rm(next);
  const receipt=stationReceipt(await readFile(dispatch),'gallery-desk',100,170);
  assert.equal(receipt.audited[0]?.range.verified,70);
  assert.deepEqual(receipt.audited[0]?.range.windows[0]?.segments.map(row=>row.counts),[20,15]);
  console.log(JSON.stringify({partialCounts:partial.reviewed[0]?.verifiedCounts,
    verifiedCounts:proof.report.reviewed[0]?.verifiedCounts,
    receivedCoveredTicks:receipt.audited[0]?.range.verified,damagedParts:inventory.physical.damagedParts}));
} finally {
  await rm(folder,{recursive:true,force:true});
}
