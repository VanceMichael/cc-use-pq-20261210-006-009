import { ByteSink, canonical, check, cmp, hex, nameOf, sha, SliceReader } from '../binary/core.js';
import { MAX_AUDIT, openAudit } from './audit.js';
import { summarizeInterval } from '../desk/inspection.js';

const MAX_BUNDLE=24*1024*1024;
const MAX_RECORDS=12;

export interface Receipted {
  station:string;
  id:string;
  raw:Buffer;
}

function record(station:string,raw:Buffer):Receipted {
  const material=openAudit(raw);
  nameOf(station,'receiving station');
  return {station,id:material.archive,raw};
}

function key(item:Receipted):string {
  return item.station+'/'+item.id;
}

export function packDelivery(input:{station:string;raw:Buffer}[]):Buffer {
  check(input.length>=1 && input.length<=MAX_RECORDS,'limit','delivery audit count invalid');
  check(input.reduce((bytes,row)=>bytes+row.raw.length,0)<=MAX_BUNDLE-1200,'limit','delivery exceeds byte budget');
  const rows=input.map(row=>record(row.station,row.raw)).sort((a,b)=>cmp(key(a),key(b)));
  check(new Set(rows.map(key)).size===rows.length,'value','duplicate audit at one receiving station');
  const output=new ByteSink(MAX_BUNDLE-32).append(Buffer.from('BCD1')).byte(rows.length);
  for (const row of rows) {
    output.name(row.station,'receiving station').u32(row.raw.length).append(Buffer.from(row.id,'hex')).append(row.raw);
  }
  const body=output.output();
  return Buffer.concat([body,sha(body)]);
}

export function deliveryRecords(pack:Buffer):Receipted[] {
  check(pack.length<=MAX_BUNDLE,'limit','delivery file exceeds byte budget');
  check(pack.length>32,'short','delivery summary is absent');
  const body=pack.subarray(0,-32);
  check(sha(body).equals(pack.subarray(-32)),'integrity','delivery summary differs',body.length);
  const reader=new SliceReader(body);
  reader.token('BCD1');
  const count=reader.byte();
  check(count>=1 && count<=MAX_RECORDS,'limit','delivery record count invalid',reader.location-1);
  const result:Receipted[]=[];
  let last='';
  for (let n=0;n<count;n++) {
    const station=reader.name('receiving station');
    const size=reader.u32();
    check(size<=MAX_AUDIT,'limit','included audit exceeds its byte budget',reader.location-4);
    const id=reader.read(32).toString('hex');
    const start=reader.location;
    const raw=reader.read(size);
    const actual=hex(raw);
    check(actual===id,'integrity','delivery item differs from its audit id',start);
    const next=station+'/'+id;
    check(cmp(last,next)<0,'format','delivery receipt sequence is not unique and ordered',start);
    last=next;
    result.push({station,id,raw});
  }
  reader.done();
  return result;
}

export function openDelivery(pack:Buffer) {
  const documents=deliveryRecords(pack).map(row=>{
    const proof=openAudit(row.raw);
    return {
      station:row.station,
      id:row.id,
      table:proof.report.table,
      workOrder:proof.report.order,
      reviewed:proof.report.reviewed.map(section=>({window:section.window,start:section.start,end:section.end})),
    };
  });
  return {id:hex(pack),documents};
}

export function stationReceipt(pack:Buffer, station:string, from:number, until:number) {
  nameOf(station,'receiving station');
  const selected=deliveryRecords(pack).filter(row=>row.station===station);
  check(selected.length>0,'value','delivery has no audits for that station');
  const audited=selected.map(entry=>{
    const audit=openAudit(entry.raw);
    return {id:entry.id,table:audit.report.table,order:audit.report.order,range:summarizeInterval(audit.report,from,until)};
  });
  const report={station,from,until,delivery:hex(pack),audited};
  return {...report,fingerprint:hex(canonical(report))};
}

export const DELIVERY_BOUNDS=Object.freeze({maximumBytes:MAX_BUNDLE,records:MAX_RECORDS});
