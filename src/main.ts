import { pathToFileURL } from 'node:url';
import { check, InputFault, MAX_TICK, ranged } from './binary/core.js';
import { encodeReel, MAX_REEL, readReel } from './binary/reel.js';
import { MAX_INBOX, MAX_SHIPMENTS } from './desk/receiving.js';
import { accessionReport, followUpReport, summarizeInterval } from './desk/inspection.js';
import { stationInventory } from './desk/inventory.js';
import { DELIVERY_BOUNDS, openDelivery, packDelivery, stationReceipt } from './files/handoff.js';
import { issueJoint, MAX_DELIVERIES, MAX_JOINT, openJoint } from './files/joint.js';
import { bindRegistry, workOrderOf } from './desk/registry.js';
import { compareReview, locateTick, reviewInbox } from './desk/review.js';
import { issueAudit, MAX_AUDIT, openAudit } from './files/audit.js';
import { bytesFrom, document, stageOutput } from './files/local.js';

const usage=[
  'pack SPEC_JSON OUTPUT',
  'inspect SHIPMENT',
  'review REGISTRY ORDER SHIPMENT…',
  'issue REGISTRY ORDER OUTPUT SHIPMENT…',
  'verify AUDIT',
  'locate AUDIT WINDOW TICK',
  'compare EARLIER_REGISTRY LATER_REGISTRY ORDER SHIPMENT…',
  'accession REGISTRY STATION SHIPMENT…',
  'inventory REGISTRY STATION SHIPMENT…',
  'follow-up REGISTRY ORDER SHIPMENT…',
  'range AUDIT FIRST_TICK LAST_TICK',
  'handoff DESTINATION RECEIVER AUDIT [RECEIVER AUDIT]…',
  'list-handoff DELIVERY',
  'receipt DELIVERY RECEIVER FIRST_TICK LAST_TICK',
  'joint OUTPUT FIRST_TICK LAST_TICK DELIVERY…',
  'joint-verify JOINT',
];

function arg(args:string[], i:number, label:string):string {
  const value=args[i];
  check(value,'input','missing '+label);
  return value;
}

function exact(args:string[], count:number):void {
  check(args.length===count,'input','wrong number of arguments');
}

function minute(value:string):number {
  check(/^[1-9][0-9]{0,6}$/.test(value),'value','invalid tick');
  return ranged(Number(value),1,MAX_TICK,'requested tick');
}

async function shipments(paths:string[]):Promise<Buffer[]> {
  check(paths.length>=1 && paths.length<=MAX_SHIPMENTS,'limit','shipment count invalid');
  let left=MAX_INBOX;
  const inputs=[];
  for (const file of paths) {
    const raw=await bytesFrom(file,Math.min(left,MAX_REEL));
    left-=raw.length;
    inputs.push(raw);
  }
  return inputs;
}

export async function command(action:string|undefined,args:string[]):Promise<unknown> {
  if (action===undefined || action==='help' || action==='--help') {
    return {usage};
  }
  if (action==='pack') {
    exact(args,2);
    const raw=encodeReel(await document(args[0]!,MAX_REEL*4));
    const reel=readReel(raw);
    await stageOutput(args[1]!,raw);
    return {source:reel.fingerprint,blocks:reel.blocks.length,bytes:reel.length};
  }
  if (action==='inspect') {
    exact(args,1);
    return readReel(await bytesFrom(args[0]!,MAX_REEL));
  }
  if (action==='verify' || action==='locate') {
    exact(args,action==='verify'?1:3);
    const result=openAudit(await bytesFrom(args[0]!,MAX_AUDIT));
    return action==='verify'?result:locateTick(result.report,args[1]!,minute(args[2]!));
  }
  if (action==='inventory') {
    check(args.length>=3,'input','inventory needs a registry, station and shipments');
    const roster=await document(args[0]!);
    return stationInventory(await shipments(args.slice(2)),roster,args[1]!);
  }
  if (action==='range') {
    exact(args,3);
    const audit=openAudit(await bytesFrom(args[0]!,MAX_AUDIT));
    return summarizeInterval(audit.report,minute(args[1]!),minute(args[2]!));
  }
  if (action==='list-handoff' || action==='receipt') {
    exact(args,action==='list-handoff'?1:4);
    const delivery=await bytesFrom(args[0]!,DELIVERY_BOUNDS.maximumBytes);
    return action==='list-handoff'?openDelivery(delivery):stationReceipt(delivery,args[1]!,minute(args[2]!),minute(args[3]!));
  }
  if (action==='handoff') {
    const output=arg(args,0,'delivery destination');
    const count=(args.length-1)/2;
    check(Number.isInteger(count) && count>=1 && count<=DELIVERY_BOUNDS.records,'limit','delivery must name its receivers and audits');
    const records=[];
    let remaining=DELIVERY_BOUNDS.maximumBytes;
    for (let i=1;i<args.length;i+=2) {
      const raw=await bytesFrom(args[i+1]!,Math.min(remaining,MAX_AUDIT));
      remaining-=raw.length;
      records.push({station:args[i]!,raw});
    }
    const packed=packDelivery(records);
    const receipt=openDelivery(packed);
    await stageOutput(output,packed);
    return receipt;
  }
  if (action==='joint') {
    check(args.length>=4,'input','joint needs a destination, a tick range and deliveries');
    const output=arg(args,0,'joint destination');
    const first=minute(arg(args,1,'first tick'));
    const last=minute(arg(args,2,'last tick'));
    const paths=args.slice(3);
    check(paths.length<=MAX_DELIVERIES,'limit','delivery count invalid');
    const deliveries=[];
    for (const path of paths) {
      deliveries.push(await bytesFrom(path,DELIVERY_BOUNDS.maximumBytes));
    }
    const raw=issueJoint(deliveries,first,last);
    const receipt=openJoint(raw);
    await stageOutput(output,raw);
    const stations=receipt.report.stations;
    return {
      joint:receipt.archive,
      report:receipt.report.id,
      bytes:raw.length,
      confirmed:stations.filter(row=>row.status==='confirmed').map(row=>row.station),
      partial:stations.filter(row=>row.status==='partial').map(row=>row.station),
      held:stations.filter(row=>row.status==='held').map(row=>row.station),
      competitions:receipt.report.competitions.length,
    };
  }
  if (action==='joint-verify') {
    exact(args,1);
    return openJoint(await bytesFrom(arg(args,0,'joint credential'),MAX_JOINT));
  }
  if (action==='accession') {
    const registry=bindRegistry(await document(arg(args,0,'registry')));
    return accessionReport(await shipments(args.slice(2)),registry,arg(args,1,'station'));
  }
  if (action==='follow-up') {
    const registry=bindRegistry(await document(arg(args,0,'registry')));
    const order=workOrderOf(await document(arg(args,1,'work order')));
    return followUpReport(await shipments(args.slice(2)),registry,order);
  }
  if (action==='compare') {
    const earlier=bindRegistry(await document(arg(args,0,'earlier registry')));
    const later=bindRegistry(await document(arg(args,1,'later registry')));
    const order=workOrderOf(await document(arg(args,2,'work order')));
    return compareReview(await shipments(args.slice(3)),earlier,later,order);
  }
  check(action==='issue' || action==='review','input','unknown command');
  const registry=await document(arg(args,0,'registry'));
  const order=await document(arg(args,1,'work order'));
  if (action==='review') {
    return reviewInbox(await shipments(args.slice(2)),registry,order);
  }
  const output=arg(args,2,'audit destination');
  const raw=issueAudit(await shipments(args.slice(3)),registry,order);
  const receipt=openAudit(raw);
  await stageOutput(output,raw);
  return {audit:receipt.archive,report:receipt.report.id,bytes:raw.length};
}

export async function main(args:string[]):Promise<number> {
  try {
    const result=await command(args[0],args.slice(1));
    process.stdout.write(JSON.stringify(result,null,2)+'\n');
    return 0;
  } catch(error) {
    const text=error instanceof Error?error.message:'could not process input';
    const fault=error instanceof InputFault?{code:error.code,offset:error.offset,message:text}:{code:'input',message:text};
    process.stderr.write(JSON.stringify(fault)+'\n');
    return 1;
  }
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  process.exitCode=await main(process.argv.slice(2));
}
