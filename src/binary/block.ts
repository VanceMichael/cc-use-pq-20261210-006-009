import { ByteSink, check, listOf, MAX_COUNT, MAX_TICK, nameOf, objectOf, ranged, SliceReader } from './core.js';

export interface Reading {
  tick: number;
  total: number;
  quality: 'firm' | 'uncertain';
}

export interface Track {
  mode: 'counter';
  device: string;
  era: number;
  segment: string;
  rows: Reading[];
}

export interface Pulses {
  mode: 'reference';
  device: string;
  era: number;
  segment: string;
  start: number;
  end: number;
  ticks: number[];
}

export type Block = Track | Pulses;
export const MAX_ROWS = 1024;
export const MAX_BLOCK = 16000;

function readingOf(value:unknown):Reading {
  const a=objectOf(value,['tick','total','quality'],'reading');
  check(a.quality==='firm' || a.quality==='uncertain','value','unknown reading quality');
  return {
    tick:ranged(a.tick,1,MAX_TICK,'tick'),
    total:ranged(a.total,0,MAX_COUNT,'total'),
    quality:a.quality,
  };
}

function orderedReadings(rows:Reading[]):void {
  let tick=0;
  let count=0;
  for (const row of rows) {
    check(row.tick>tick,'value','counter ticks must increase');
    check(row.total>=count,'value','count moved backward within an era');
    tick=row.tick;
    count=row.total;
  }
}

function orderedTicks(ticks:number[],start:number,end:number):void {
  let previous=start-1;
  for (const tick of ticks) {
    check(tick>previous && tick>=start && tick<end,'value','pulse tick is repeated or outside the covered interval');
    previous=tick;
  }
}

export function parseBlock(input:unknown):Block {
  check(input && typeof input==='object','value','block must be an object');
  const mode=(input as {mode?:unknown}).mode;
  check(mode==='counter' || mode==='reference','value','unknown block type');
  const common=['mode','device','era','segment'];
  const values=objectOf(input,mode==='counter'?[...common,'rows']:[...common,'start','end','ticks'],'block');
  const head={
    device:nameOf(values.device,'device'),
    era:ranged(values.era,1,65535,'era'),
    segment:nameOf(values.segment,'segment'),
  };
  if (mode==='counter') {
    const rows=listOf(values.rows,MAX_ROWS,'counter readings',readingOf);
    orderedReadings(rows);
    return {...head,mode,rows};
  }
  const start=ranged(values.start,1,MAX_TICK-1,'reference start');
  const end=ranged(values.end,start+1,MAX_TICK,'reference end');
  check(Array.isArray(values.ticks) && values.ticks.length<=MAX_ROWS,'limit','too many reference pulses');
  const ticks=values.ticks.map(value=>ranged(value,start,end-1,'reference pulse'));
  orderedTicks(ticks,start,end);
  return {...head,mode,start,end,ticks};
}

function writeCounters(data:Track,writer:ByteSink):void {
  writer.u16(data.rows.length);
  let tick=0;
  let total=0;
  for (const row of data.rows) {
    writer.unsigned(row.tick-tick,MAX_TICK).unsigned(row.total-total,MAX_COUNT).byte(row.quality==='firm'?1:0);
    tick=row.tick;
    total=row.total;
  }
}

function writeReference(data:Pulses,writer:ByteSink):void {
  writer.u32(data.start).u32(data.end).u16(data.ticks.length);
  let at=data.start;
  for (const tick of data.ticks) {
    writer.unsigned(tick-at,MAX_TICK);
    at=tick;
  }
}

export function writeBlock(input:unknown):Buffer {
  const block=parseBlock(input);
  const writer=new ByteSink(MAX_BLOCK);
  writer.byte(block.mode==='counter'?1:2).name(block.device,'device').u16(block.era).name(block.segment,'segment');
  if (block.mode==='counter') {
    writeCounters(block,writer);
  } else {
    writeReference(block,writer);
  }
  return writer.output();
}

function readCounters(reader:SliceReader):Reading[] {
  const count=reader.u16();
  check(count>0 && count<=MAX_ROWS,'limit','counter reading count invalid',reader.location-2);
  const rows:Reading[]=[];
  let tick=0;
  let total=0;
  for (let i=0;i<count;i++) {
    tick+=reader.unsigned(MAX_TICK-tick);
    total+=reader.unsigned(MAX_COUNT-total);
    const tag=reader.byte();
    check(tag<2,'format','unknown reading quality code',reader.location-1);
    rows.push({tick,total,quality:tag?'firm':'uncertain'});
  }
  return rows;
}

function readPulses(reader:SliceReader):Pick<Pulses,'start'|'end'|'ticks'> {
  const start=reader.u32();
  const end=reader.u32();
  check(start>0 && end>start && end<=MAX_TICK,'value','pulse window bounds invalid',reader.location-8);
  const count=reader.u16();
  check(count<=MAX_ROWS,'limit','pulse count invalid',reader.location-2);
  let tick=start;
  const ticks:number[]=[];
  for (let i=0;i<count;i++) {
    tick+=reader.unsigned(end-tick-1);
    ticks.push(tick);
  }
  return {start,end,ticks};
}

export function readBlock(raw:Buffer,origin=0):Block {
  check(raw.length<=MAX_BLOCK,'limit','block byte budget exceeded',origin);
  const reader=new SliceReader(raw,origin);
  const type=reader.byte();
  check(type===1 || type===2,'format','unknown block variant',origin);
  const head={device:reader.name('device'),era:reader.u16(),segment:reader.name('segment')};
  const data=type===1?{...head,mode:'counter',rows:readCounters(reader)}:{...head,mode:'reference',...readPulses(reader)};
  reader.done();
  return parseBlock(data);
}
