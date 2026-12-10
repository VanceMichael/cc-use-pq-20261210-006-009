import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InputFault, hex } from '../src/binary/core.js';
import { issueAudit, openAudit } from '../src/files/audit.js';
import { openDelivery, packDelivery, stationReceipt } from '../src/files/handoff.js';
import { bytesFrom, document, stageOutput } from '../src/files/local.js';
import { command } from '../src/main.js';
import { bench, damage, later, regular, second, window, work } from './fixture.js';

const sha=(raw:Buffer)=>createHash('sha256').update(raw).digest();

function resign(raw:Buffer):Buffer {
  const body=raw.subarray(0,-32);
  return Buffer.concat([body,sha(body)]);
}

test('an audit carries the original source and enough state to recompute its claims',()=>{
  const shipping=regular();
  const copy=issueAudit([shipping],[bench],work);
  const opened=openAudit(copy);
  assert.equal(opened.verified,true);
  assert.equal(opened.archive,hex(copy));
  assert.deepEqual(opened.order,work);
  assert.deepEqual(opened.registry,[bench]);
  assert.equal(opened.report.reviewed[0]?.verifiedCounts,20);
  assert.deepEqual(opened.report.sources,[hex(shipping)]);
  assert.deepEqual(issueAudit([shipping],[bench],work),copy);
  assert.throws(()=>issueAudit([damage(shipping,2)],[bench],work),InputFault);
  assert.throws(()=>openAudit(copy.subarray(0,-1)),InputFault);
  assert.throws(()=>openAudit(Buffer.concat([copy,Buffer.from([0])])),InputFault);
});

test('archive verifies inner bytes and computed claim as separate checks',()=>{
  const source=regular();
  const cert=issueAudit([source],[bench],work);
  const inner=Buffer.from(cert);
  const location=inner.indexOf(source);
  assert.ok(location>0);
  inner[location+5]^=1;
  assert.throws(()=>openAudit(resign(inner)),/archived shipment differs/);
  const claim=Buffer.from(cert);
  const originalClaim=Buffer.from(openAudit(cert).report.id,'hex');
  const claimAt=claim.indexOf(originalClaim);
  assert.ok(claimAt>4);
  claim[claimAt]^=1;
  assert.throws(()=>openAudit(resign(claim)),/audit claim does not match/);
  assert.throws(()=>openAudit(Buffer.from('BCA1')),InputFault);
});

test('archive window and order are frozen independently of receiver name',()=>{
  const a=issueAudit([regular()],[bench],work);
  const b=issueAudit([second()],[later],{...work,id:'late',windows:[{tag:'late',start:140,end:170}]});
  const bundle=packDelivery([{station:'desk-b',raw:b},{station:'desk-a',raw:a},{station:'desk-b',raw:a}]);
  const list=openDelivery(bundle);
  assert.equal(list.id,hex(bundle));
  assert.deepEqual(list.documents.map(d=>d.station),['desk-a','desk-b','desk-b']);
  assert.equal(list.documents.filter(item=>item.id===hex(a)).length,2);
  assert.deepEqual(list.documents.find(d=>d.id===hex(b))?.reviewed,[{window:'late',start:140,end:170}]);
  const online=stationReceipt(bundle,'desk-a',110,145);
  assert.equal(online.delivery,hex(bundle));
  assert.equal(online.audited.length,1);
  assert.equal(online.audited[0]?.range.verified,30);
  assert.equal(online.audited[0]?.range.ticksOutside,5);
  assert.equal(online.audited[0]?.range.excludedFragments,1);
  assert.equal(online.audited[0]?.range.windows[0]?.segments[0]?.counts,null);
  assert.equal(stationReceipt(bundle,'desk-b',140,170).audited.length,2);
  assert.throws(()=>stationReceipt(bundle,'desk-c',100,140),InputFault);
});

test('receiver ordering is deterministic and each receiver may claim an audit only once',()=>{
  const a=issueAudit([regular()],[bench],work);
  const records=[{station:'desk-b',raw:a},{station:'desk-a',raw:a}];
  assert.deepEqual(packDelivery(records),packDelivery([...records].reverse()));
  assert.throws(()=>packDelivery([records[0]!,records[0]!]),InputFault);
  assert.throws(()=>packDelivery([]),InputFault);
  assert.throws(()=>packDelivery([{station:'invalid name',raw:a}]),InputFault);
  assert.throws(()=>packDelivery([{station:'desk-a',raw:Buffer.from('not a certificate')}]),InputFault);
  const sealed=packDelivery(records);
  assert.throws(()=>openDelivery(sealed.subarray(0,-1)),InputFault);
  const repacked=Buffer.from(sealed);
  const point=repacked.indexOf(a);
  assert.ok(point>0);
  repacked[point+12]^=1;
  assert.throws(()=>openDelivery(resign(repacked)),/delivery item differs/);
});

test('file limits, strict UTF-8 and replacement preserve a destination on malformed input',async()=>{
  const root=await mkdtemp(join(tmpdir(),'bench-file-'));
  try {
    const real=join(root,'real');
    const link=join(root,'shortcut');
    await writeFile(real,Buffer.from([0xc3,0x28]));
    await symlink(real,link);
    await assert.rejects(()=>bytesFrom(link,2),InputFault);
    await assert.rejects(()=>bytesFrom(root,2),InputFault);
    await assert.rejects(()=>bytesFrom(real,1),InputFault);
    await assert.rejects(()=>document(real,2));
    await stageOutput(real,Buffer.from('{"ok":true}'));
    assert.deepEqual(await document(real),{ok:true});
    await stageOutput(link,Buffer.from('other file'));
    assert.equal(await readFile(link,'utf-8'),'other file');
    assert.equal(await readFile(real,'utf-8'),'{"ok":true}');
    assert.deepEqual((await readdir(root)).sort(),['real','shortcut']);
  } finally {
    await rm(root,{recursive:true,force:true});
  }
});

test('issue, verification and handoff commands reopen the exact files created at each step',async()=>{
  const root=await mkdtemp(join(tmpdir(),'bench-commands-'));
  try {
    const reg=join(root,'roster.json');
    const order=join(root,'order.json');
    const left=join(root,'early.bct');
    const right=join(root,'late.bct');
    const output=join(root,'review.bca');
    const transfer=join(root,'delivery.bcd');
    await writeFile(reg,JSON.stringify([{...bench,end:140},later]));
    await writeFile(order,JSON.stringify({...work,windows:[{...window,end:170}]}));
    await writeFile(left,regular());
    await writeFile(right,second());
    const preview=await command('review',[reg,order,left,right]);
    assert.ok(preview && typeof preview==='object' && 'complete' in preview && preview.complete);
    await command('issue',[reg,order,output,left,right]);
    const original=await readFile(output);
    const certified=openAudit(original);
    assert.equal(certified.report.reviewed[0]?.verifiedCounts,35);
    await command('handoff',[transfer,'reader',output]);
    const receipt=stationReceipt(await readFile(transfer),'reader',100,170);
    assert.equal(receipt.audited[0]?.id,hex(original));
    assert.equal(receipt.audited[0]?.range.verified,70);
    await writeFile(left,damage(regular(),2));
    await assert.rejects(()=>command('issue',[reg,order,output,left,right]),InputFault);
    assert.deepEqual(await readFile(output),original);
  } finally {
    await rm(root,{recursive:true,force:true});
  }
});
