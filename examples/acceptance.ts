import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readReel } from '../src/binary/reel.js';
import { stationInventory } from '../src/desk/inventory.js';
import { reviewInbox } from '../src/desk/review.js';
import { issueAudit, openAudit } from '../src/files/audit.js';
import { packDelivery, stationReceipt } from '../src/files/handoff.js';
import { openJoint } from '../src/files/joint.js';
import { command } from '../src/main.js';
import { bench, counter, damage, later, reference, regular, second, shipment, window, work } from '../tests/fixture.js';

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

  const spare=reference('spare-a',100,140,[102,119,120,139]);
  const northAudit=issueAudit([shipment('north-round',[counter('reading-n',[[100,30],[140,50]]),spare])],[bench],work);
  const southAudit=issueAudit([shipment('south-round',[counter('reading-s',[[100,10],[140,30]]),spare],'south')],
    [{...bench,table:'table-b',station:'south'}],{...work,id:'order-b',table:'table-b'});
  const eastAudit=issueAudit([shipment('east-round',[counter('reading-e',[[100,0],[140,20]]),reference('own-e',100,140,[105,115,125,135])],'east')],
    [{...bench,table:'table-c',station:'east'}],{...work,id:'order-c',table:'table-c'});
  const slipOne=join(folder,'slip-one.bcd');
  const slipTwo=join(folder,'slip-two.bcd');
  const round=join(folder,'round.bcj');
  await writeFile(slipOne,packDelivery([{station:'gallery-a',raw:northAudit},{station:'gallery-a',raw:eastAudit}]));
  await writeFile(slipTwo,packDelivery([{station:'gallery-b',raw:southAudit}]));
  const jointSummary=await command('joint',[round,'100','140',slipOne,slipTwo]) as {confirmed:string[];held:string[];competitions:number};
  assert.deepEqual(jointSummary.held,['north','south']);
  assert.deepEqual(jointSummary.confirmed,['east']);
  assert.equal(jointSummary.competitions,1);
  const jointProof=openJoint(await readFile(round));
  assert.equal(jointProof.verified,true);
  assert.equal(jointProof.report.competitions[0]?.role,'reference');
  console.log(JSON.stringify({partialCounts:partial.reviewed[0]?.verifiedCounts,
    verifiedCounts:proof.report.reviewed[0]?.verifiedCounts,
    receivedCoveredTicks:receipt.audited[0]?.range.verified,damagedParts:inventory.physical.damagedParts,
    jointHeld:jointSummary.held,jointConfirmed:jointSummary.confirmed}));
} finally {
  await rm(folder,{recursive:true,force:true});
}
