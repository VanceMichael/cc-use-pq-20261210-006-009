import { ByteSink, canonical, check, hex, sha, SliceReader } from '../binary/core.js';
import { MAX_REEL } from '../binary/reel.js';
import { MAX_INBOX, MAX_SHIPMENTS } from '../desk/receiving.js';
import { bindRegistry, workOrderOf } from '../desk/registry.js';
import { reviewInbox } from '../desk/review.js';

const METADATA=128000;
export const MAX_AUDIT=MAX_INBOX+2*METADATA+MAX_SHIPMENTS*36+256;

function writeJSON(sink:ByteSink,input:unknown):void {
  const raw=canonical(input);
  check(raw.length<=METADATA,'limit','document too large for audit');
  sink.u32(raw.length).append(raw);
}

function json(reader:SliceReader):unknown {
  const len=reader.u32();
  check(len<=METADATA,'limit','document too large for audit',reader.location-4);
  const start=reader.location;
  const raw=reader.read(len);
  let data;
  try {
    data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw));
  } catch(error) {
    check(false,'format','audit includes invalid UTF-8 or JSON',start);
    throw error;
  }
  check(canonical(data).equals(raw),'format','document digest syntax is not canonical',start);
  return data;
}

export function issueAudit(inputs:readonly Buffer[],roster:unknown,request:unknown):Buffer {
  const registry=bindRegistry(roster);
  const order=workOrderOf(request);
  const facts=reviewInbox(inputs,registry,order);
  check(facts.complete,'qualification','review must cover all requested windows to issue an audit');
  const writer=new ByteSink(MAX_AUDIT-32).append(Buffer.from('BCA1'));
  writeJSON(writer,registry);
  writeJSON(writer,order);
  writer.append(Buffer.from(facts.id,'hex')).byte(inputs.length);
  for (const raw of inputs) {
    check(raw.length<=MAX_REEL,'limit','one shipment exceeds its archive budget');
    writer.u32(raw.length).append(sha(raw)).append(raw);
  }
  const body=writer.output();
  return Buffer.concat([body,sha(body)]);
}

function inputSources(reader:SliceReader):Buffer[] {
  const count=reader.byte();
  check(count>=1 && count<=MAX_SHIPMENTS,'limit','invalid audit shipment count',reader.location-1);
  let left=MAX_INBOX;
  const inputs:Buffer[]=[];
  for (let n=0;n<count;n++) {
    const size=reader.u32();
    check(size<=left && size<=MAX_REEL,'limit','archived shipment exceeds byte budget',reader.location-4);
    left-=size;
    const digest=reader.read(32);
    const start=reader.location;
    const data=reader.read(size);
    check(sha(data).equals(digest),'integrity','archived shipment differs from its fingerprint',start);
    inputs.push(data);
  }
  return inputs;
}

function parseAudit(raw:Buffer) {
  check(raw.length<=MAX_AUDIT,'limit','audit file exceeds byte budget');
  check(raw.length>32,'short','audit summary is absent');
  const content=raw.subarray(0,-32);
  check(sha(content).equals(raw.subarray(-32)),'integrity','audit summary differs',content.length);
  const reader=new SliceReader(content);
  reader.token('BCA1');
  const registry=bindRegistry(json(reader));
  const order=workOrderOf(json(reader));
  const expected=reader.read(32).toString('hex');
  const inputs=inputSources(reader);
  reader.done();
  return {registry,order,expected,inputs};
}

export function openAudit(raw:Buffer) {
  const {registry,order,expected,inputs}=parseAudit(raw);
  const actual=reviewInbox(inputs,registry,order);
  check(actual.complete && actual.id===expected,'integrity','audit claim does not match the original review');
  return {verified:true,archive:hex(raw),order,registry,report:actual};
}

export function auditInputs(raw:Buffer):Buffer[] {
  return parseAudit(raw).inputs;
}
