import { ByteSink, check, hex, InputFault, listOf, nameOf, objectOf, sha, SliceReader } from './core.js';
import { MAX_BLOCK, readBlock, writeBlock, type Block } from './block.js';

export const MAX_BLOCKS = 160;
export const MAX_REEL = 3*1024*1024;
const ENTRY_SIZE=40;

interface Mark {
  part:number;
  at:number;
  size:number;
  digest:Buffer;
}

interface Position {
  part:number;
  offset:number;
  length:number;
  fingerprint:string;
}

export type Scanned = Position & (
  { state:'decoded'; block:Block } |
  { state:'damaged'; detail:string; code:string; faultOffset:number }
);

export interface Reel {
  station:string;
  shipment:string;
  fingerprint:string;
  length:number;
  blocks:Scanned[];
}

export function encodeReel(input:unknown):Buffer {
  const a=objectOf(input,['station','shipment','blocks'],'shipment');
  const station=nameOf(a.station,'station');
  const shipment=nameOf(a.shipment,'shipment');
  const blocks=listOf(a.blocks,MAX_BLOCKS,'blocks',writeBlock);
  const table=new ByteSink(ENTRY_SIZE*MAX_BLOCKS);
  let end=0;
  for (const raw of blocks) {
    table.u32(end).u32(raw.length).append(sha(raw));
    end+=raw.length;
  }
  const header=new ByteSink(MAX_REEL).append(Buffer.from('BCT1')).name(station,'station').name(shipment,'shipment')
    .u16(blocks.length).u32(end).append(table.output()).output();
  const output=new ByteSink(MAX_REEL).append(header).append(sha(header));
  for (const raw of blocks) {
    output.append(raw);
  }
  return output.output();
}

function directory(reader:SliceReader,count:number,total:number):Mark[] {
  const marks:Mark[]=[];
  let cursor=0;
  for (let part=1;part<=count;part++) {
    const offset=reader.location;
    const at=reader.u32();
    const size=reader.u32();
    const digest=reader.read(32);
    check(size>0 && size<=MAX_BLOCK,'limit','block size outside confirmed range',offset+4);
    check(at===cursor && size<=total-cursor,'format','directory overlaps or misses a block',offset);
    cursor+=size;
    marks.push({part,at,size,digest});
  }
  check(cursor===total,'format','directory does not exhaust the payload',reader.location);
  return marks;
}

function recognize(body:Buffer,bodyOffset:number,mark:Mark):Scanned {
  const raw=body.subarray(mark.at,mark.at+mark.size);
  const offset=bodyOffset+mark.at;
  const actual=sha(raw);
  const location={part:mark.part,offset,length:mark.size,fingerprint:actual.toString('hex')};
  try {
    check(mark.digest.equals(actual),'integrity','block digest is different',offset);
    return {...location,state:'decoded',block:readBlock(raw,offset)};
  } catch(error) {
    if (!(error instanceof InputFault)) {
      throw error;
    }
    return {...location,state:'damaged',detail:error.message,code:error.code,faultOffset:Math.max(offset,error.offset)};
  }
}

export function readReel(raw:Buffer):Reel {
  check(raw.length<=MAX_REEL,'limit','source shipment exceeds the byte budget');
  const reader=new SliceReader(raw);
  reader.token('BCT1');
  const station=reader.name('station');
  const shipment=reader.name('shipment');
  const count=reader.u16();
  const bytes=reader.u32();
  check(count>0 && count<=MAX_BLOCKS,'limit','source directory count is invalid',reader.location-6);
  check(bytes<=count*MAX_BLOCK,'limit','declared block bytes exceed their budget',reader.location-4);
  const marks=directory(reader,count,bytes);
  const headerLength=reader.offset;
  const declared=reader.read(32);
  check(sha(raw.subarray(0,headerLength)).equals(declared),'integrity','source directory digest is wrong',headerLength);
  const starts=reader.location;
  const body=reader.read(bytes);
  reader.done();
  return {station,shipment,fingerprint:hex(raw),length:raw.length,blocks:marks.map(mark=>recognize(body,starts,mark))};
}
