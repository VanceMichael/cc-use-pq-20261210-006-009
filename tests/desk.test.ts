import assert from 'node:assert/strict';
import test from 'node:test';
import { InputFault, hex } from '../src/binary/core.js';
import { accessionReport, followUpReport, summarizeInterval } from '../src/desk/inspection.js';
import { stationInventory } from '../src/desk/inventory.js';
import { MAX_INBOX, MAX_SHIPMENTS, counterEvidence, receive } from '../src/desk/receiving.js';
import { bindRegistry, activeBinding, boundaries, workOrderOf } from '../src/desk/registry.js';
import { compareReview, locateTick, reviewInbox } from '../src/desk/review.js';
import { bench, counter, damage, later, pair, reference, regular, second, shipment, window, work } from './fixture.js';

test('a clean shipment reconciles a measured interval with its reference ticks',()=>{
  const raw=regular();
  const report=reviewInbox([raw],[bench],work);
  assert.equal(report.complete,true);
  assert.deepEqual(report.issues,[]);
  assert.deepEqual(report.sources,[hex(raw)]);
  const item=report.reviewed[0]!;
  assert.equal(item.status,'verified');
  assert.equal(item.verifiedTicks,40);
  assert.equal(item.verifiedCounts,20);
  const span=item.sections[0]!;
  assert.deepEqual([span.start,span.end,span.from,span.to],[100,140,30,50]);
  assert.equal(span.pulseCount,4);
  assert.equal(span.measured,20);
  assert.equal(span.expected,20);
  assert.equal(span.counterOrigins.length,2);
  assert.equal(span.referenceOrigins.length,1);
});

test('explicit binding replacement keeps two independent cumulative eras at the seam',()=>{
  const order={...work,windows:[{...window,end:170}]};
  const report=reviewInbox([regular(),second()],[later,{...bench,end:140}],order);
  assert.equal(report.complete,true);
  const row=report.reviewed[0]!;
  assert.equal(row.verifiedCounts,35);
  assert.equal(row.verifiedTicks,70);
  assert.deepEqual(row.sections.map(span=>[span.start,span.end,span.era,span.from,span.to]),
    [[100,140,1,30,50],[140,170,2,2,17]]);
  assert.deepEqual(row.sections.map(span=>span.referenceOrigins.length),[1,1]);
  const seam=locateTick(report,'morning',140);
  assert.ok(seam.found);
  assert.equal(seam.part.era,2);
  assert.deepEqual(locateTick(report,'morning',170),{found:false,reason:'outside-window'});
  assert.deepEqual(locateTick(report,'afternoon',150),{found:false,reason:'no-window'});
});

test('the damaged reference degrades only the bound section that needed it',()=>{
  const original=regular();
  const altered=damage(original,2);
  const order={...work,windows:[{...window,end:170}]};
  const report=reviewInbox([altered,second()],[{...bench,end:140},later],order);
  assert.equal(report.complete,false);
  assert.equal(report.reviewed[0]?.status,'partial');
  const [a,b]=report.reviewed[0]!.sections;
  assert.equal(a?.reason,'reference-gap');
  assert.equal(a?.measured,20);
  assert.equal(a?.expected,null);
  assert.equal(b?.status,'verified');
  assert.equal(report.reviewed[0]!.verifiedTicks,30);
  assert.equal(report.reviewed[0]!.verifiedCounts,15);
  const alert=report.issues[0]!;
  assert.equal(alert.code,'damaged-block');
  assert.equal(alert.part,2);
  assert.equal(alert.reel,hex(altered));
  const follow=followUpReport([altered,second()],[{...bench,end:140},later],order);
  assert.equal(follow.open[0]?.unknown,40);
  assert.equal(follow.open[0]?.known,30);
  assert.deepEqual(follow.byReason['reference-gap'],{sections:1,ticks:40});
  assert.deepEqual(follow.dependencies[0]?.windows,['morning']);
});

test('received bytes, shipment identity and semantic segment identity are distinct',()=>{
  const clean=regular();
  const replay=receive([clean,clean]);
  assert.equal(replay.retries,1);
  assert.equal(replay.counter.length,1);
  assert.equal(replay.reference.length,1);
  const textChange=shipment('delivery-a',pair(25));
  const sameName=receive([clean,textChange]);
  assert.equal(sameName.counter.length,0);
  assert.equal(sameName.reference.length,0);
  assert.equal(sameName.issues.length,2);
  assert.ok(sameName.issues.every(issue=>issue.code==='shipment-conflict'));
  const counterChange=shipment('revision-b',pair(25));
  const sameSegment=receive([clean,counterChange]);
  assert.equal(sameSegment.counter.length,0);
  assert.equal(sameSegment.reference.length,1);
  assert.ok(sameSegment.issues.every(issue=>issue.segment==='reading-a'));
  assert.equal(sameSegment.issues.length,2);
  const mirrored=receive([clean,shipment('mirror',pair())]);
  assert.equal(mirrored.counter.length,1);
  assert.equal(mirrored.reference.length,1);
  assert.equal(mirrored.retries,0);
  assert.deepEqual(receive([clean,counterChange]),receive([counterChange,clean]));
});

test('unknown envelope cannot claim a station while other files stay usable',()=>{
  const clean=regular();
  const unreadable=clean.subarray(0,19);
  const report=reviewInbox([unreadable,clean],[bench],work);
  assert.equal(report.complete,true);
  assert.equal(report.issues.length,1);
  assert.equal(report.issues[0]?.code,'reel-broken');
  assert.equal(report.issues[0]?.station,undefined);
  assert.equal(report.issues[0]?.reel,hex(unreadable));
  assert.throws(()=>receive([]),InputFault);
  assert.throws(()=>receive(Array(MAX_SHIPMENTS+1).fill(clean)),InputFault);
  assert.throws(()=>receive([Buffer.alloc(MAX_INBOX+1)]),InputFault);
});

test('covered zero pulses, reference gap, and overlap disagreement remain distinguishable',()=>{
  const track=counter('readings',[[100,20],[140,20]]);
  const nothing=reference('zero',100,140,[]);
  const full=reviewInbox([shipment('zero-pulses',[track,nothing])],[bench],work);
  assert.equal(full.complete,true);
  assert.equal(full.reviewed[0]?.sections[0]?.pulseCount,0);
  const hole=reference('gap',100,139,[]);
  const gap=reviewInbox([shipment('gap-pulses',[track,hole])],[bench],work);
  assert.equal(gap.reviewed[0]?.sections[0]?.reason,'reference-gap');
  const a=reference('overlap-left',100,135,[127]);
  const b=reference('overlap-right',125,140,[128]);
  const mismatch=reviewInbox([shipment('two-claims',[track,a,b])],[bench],work);
  assert.equal(mismatch.reviewed[0]?.sections[0]?.reason,'reference-conflict');
  assert.ok(mismatch.reviewed[0]?.sections[0]?.referenceOrigins.length===2);
});

test('two overlapping observations can corroborate the same pulse without doubling the count',()=>{
  const track=counter('track-a',[[100,20],[140,35]]);
  const a=reference('early',100,135,[101,127]);
  const b=reference('late',125,140,[127,138]);
  const accept=reviewInbox([shipment('overlap',[track,a,b])],[bench],work);
  const entry=accept.reviewed[0]?.sections[0];
  assert.equal(entry?.status,'verified');
  assert.equal(entry?.pulseCount,3);
  assert.equal(entry?.expected,15);
  assert.equal(entry?.referenceOrigins.length,2);
});

test('uncertain edge and two firm contradictory edges do not produce a verdict',()=>{
  const ref=reference('pulse',100,140,[102,119,120,139]);
  const uncertain=counter('maybe',[[100,30,'uncertain'],[140,50]]);
  const first=reviewInbox([shipment('uncertain',[uncertain,ref])],[bench],work);
  assert.equal(first.reviewed[0]?.sections[0]?.reason,'edge-uncertain');
  assert.equal(first.reviewed[0]?.sections[0]?.from,null);
  const a=counter('left-a',[[100,30],[140,50]]);
  const b=counter('left-b',[[100,31],[140,50]]);
  const second=reviewInbox([shipment('conflicting',[a,b,ref])],[bench],work);
  assert.equal(second.reviewed[0]?.sections[0]?.reason,'edge-conflict');
  assert.equal(second.reviewed[0]?.sections[0]?.counterOrigins.length,4);
});

test('edge evidence is scoped to station, device, era and binding dates',()=>{
  const a=counter('ok',[[90,15],[100,20],[140,40],[201,50]]);
  const b=counter('old',[[100,3],[140,23]],2);
  const c=counter('unwired',[[100,3],[140,23]],1,'counter-z');
  const north=shipment('several',[a,b,c]);
  const south=shipment('foreign',[counter('ok',[[100,4],[140,24]])],'south');
  const indexed=counterEvidence(receive([north,south]),bench);
  assert.deepEqual([...indexed.keys()],[100,140]);
  assert.equal(indexed.get(100)?.length,1);
  assert.equal(indexed.get(100)?.[0]?.item.total,20);
  assert.equal(indexed.get(100)?.[0]?.source.station,'north');
});

test('regression across separate blocks and capacity failure are reported independently',()=>{
  const down=shipment('reverse',[
    counter('one',[[100,20]]),
    counter('two',[[140,5]]),
    reference('zero',100,140,[]),
  ]);
  const regression=reviewInbox([down],[bench],work);
  assert.equal(regression.reviewed[0]?.sections[0]?.reason,'counter-regressed');
  assert.equal(regression.reviewed[0]?.sections[0]?.measured,-15);
  const cap=reviewInbox([shipment('too-high',pair(41))],[{...bench,capacity:1}],{...work,holdLimit:100});
  assert.equal(cap.reviewed[0]?.sections[0]?.reason,'capacity');
  assert.equal(cap.reviewed[0]?.sections[0]?.measured,41);
  assert.equal(cap.reviewed[0]?.sections[0]?.expected,null);
});

test('tolerance does not change measured or expected counts',()=>{
  const raw=shipment('slight-drift',pair(22));
  const strict=reviewInbox([raw],[bench],{...work,holdLimit:1});
  const within=reviewInbox([raw],[bench],{...work,holdLimit:2});
  assert.equal(strict.reviewed[0]?.sections[0]?.reason,'comparison');
  assert.equal(within.complete,true);
  assert.equal(within.reviewed[0]?.sections[0]?.measured,22);
  assert.equal(within.reviewed[0]?.sections[0]?.expected,20);
  assert.notEqual(strict.id,within.id);
});

test('roster boundaries preserve gaps and allow a device to move at an exact boundary',()=>{
  const first={...bench,end:120};
  const second={...bench,era:2,start:125,end:150};
  const next={...second,table:'table-b',start:150,end:180};
  const bound=bindRegistry([next,second,first]);
  assert.deepEqual(bound.map(b=>b.start),[100,125,150]);
  assert.deepEqual(boundaries(bound,'table-a',100,160),[100,120,125,150,160]);
  assert.deepEqual(activeBinding(bound,'table-a',100,120),first);
  assert.equal(activeBinding(bound,'table-a',120,125),undefined);
  assert.equal(activeBinding(bound,'table-a',150,160),undefined);
  assert.throws(()=>bindRegistry([first,{...first,start:119,end:125}]),InputFault);
  assert.throws(()=>bindRegistry([first,{...first,start:119,end:125,table:'other'}]),InputFault);
  assert.throws(()=>workOrderOf({...work,windows:[window,{...window,start:140,end:150}]}),InputFault);
  assert.throws(()=>workOrderOf({...work,windows:[window,{tag:'other',start:139,end:150}]}),InputFault);
});

test('registry comparison exposes which outcome and bounds changed',()=>{
  const raw=regular();
  const old=bench;
  const revised={...bench,scale:4};
  const difference=compareReview([raw],[old],[revised],work);
  assert.notEqual(difference.earlier,difference.later);
  assert.deepEqual(difference.complete,[true,false]);
  assert.equal(difference.changed.length,1);
  assert.deepEqual(difference.changed[0]?.priorSources,[['north',1,null]]);
  assert.deepEqual(difference.changed[0]?.nextSources,[['north',1,'comparison']]);
  assert.equal(difference.changed[0]?.earlierCounts,20);
  assert.equal(difference.changed[0]?.laterCounts,0);
  assert.deepEqual(compareReview([raw],[old],[old],work).changed,[]);
});

test('range distinguishes interior coverage from counts that can be quoted',()=>{
  const report=reviewInbox([regular(),second()],[{...bench,end:140},later],
    {...work,windows:[{...window,end:170}]});
  const sub=summarizeInterval(report,120,180);
  assert.equal(sub.verified,50);
  assert.equal(sub.pending,0);
  assert.equal(sub.ticksOutside,10);
  assert.equal(sub.excludedFragments,1);
  assert.deepEqual(sub.windows[0]?.segments.map(row=>row.counts),[null,15]);
  assert.equal(summarizeInterval(report,90,100).ticksOutside,10);
  assert.throws(()=>summarizeInterval(report,140,140),InputFault);
});

test('inventory separates assignment, quarantined material and unknown sources',()=>{
  const clean=regular();
  const old=shipment('unassigned',[counter('stale',[[100,30],[140,50]],9)]);
  const damaged=damage(second(),1);
  const unknown=Buffer.from('broken reel');
  const result=stationInventory([unknown,clean,old,damaged],[{...bench,end:140},{...later,table:'table-b'}],'north');
  assert.equal(result.deliverables.length,3);
  assert.equal(result.physical.filesWithDamage,1);
  assert.equal(result.physical.namedParts,5);
  assert.deepEqual(result.deliverables.find(row=>row.shipment==='delivery-b')?.damaged,[1]);
  assert.deepEqual(result.assignments.map(row=>[row.table,row.counterSegments,row.referenceSegments]),[
    ['table-a',1,1],['table-b',0,1],
  ]);
  assert.deepEqual(result.unassigned.map(row=>row.segment),['stale']);
  assert.equal(result.unknown[0]?.fingerprint,hex(unknown));
  assert.deepEqual(result,stationInventory([damaged,old,clean,unknown],[{...bench,end:140},{...later,table:'table-b'}],'north'));
  const physical=accessionReport([unknown,clean,old,damaged],[{...bench,end:140},{...later,table:'table-b'}],'north');
  assert.equal(physical.unresolved.length,1);
  assert.equal(physical.unknownSources[0],hex(unknown));
  assert.equal(physical.devices[0]?.unbound,1);
});
