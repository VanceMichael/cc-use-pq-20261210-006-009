import type { Block, Pulses, Reading, Track } from '../binary/block.js';
import { check, cmp, hex, InputFault } from '../binary/core.js';
import { readReel, type Reel } from '../binary/reel.js';
import type { Binding } from './registry.js';

export const MAX_SHIPMENTS=24;
export const MAX_INBOX=12*1024*1024;
const MAX_RECEIVED=1800;

export interface Evidence {
  station:string;
  shipment:string;
  reel:string;
  part:number;
  offset:number;
  fingerprint:string;
}

export interface Observed<T> {
  item:T;
  source:Evidence;
}

export interface Issue {
  code:'reel-broken'|'damaged-block'|'shipment-conflict'|'segment-conflict';
  reel:string;
  station?:string;
  shipment?:string;
  segment?:string;
  part?:number;
  offset?:number;
  reason:string;
}

export interface Received {
  counter:Observed<Track>[];
  reference:Observed<Pulses>[];
  issues:Issue[];
  fingerprints:string[];
  retries:number;
}

type Good=Observed<Block>;

function groups<T>(values:T[], identity:(row:T)=>string):Map<string,T[]> {
  const result=new Map<string,T[]>();
  for (const row of values) {
    const key=identity(row);
    const current=result.get(key);
    if (current) {
      current.push(row);
    } else {
      result.set(key,[row]);
    }
  }
  return result;
}

function selectReels(reels:Reel[],issues:Issue[]):Reel[] {
  const result:Reel[]=[];
  for (const options of groups(reels,r=>r.station+'/'+r.shipment).values()) {
    if (options.length===1) {
      result.push(options[0]!);
      continue;
    }
    for (const r of options) {
      issues.push({code:'shipment-conflict',reel:r.fingerprint,station:r.station,
        shipment:r.shipment,reason:'same shipment name has different original bytes'});
    }
  }
  return result;
}

function candidates(reels:Reel[],issues:Issue[]):Good[] {
  const output:Good[]=[];
  for (const reel of reels) {
    for (const block of reel.blocks) {
      if (block.state==='damaged') {
        issues.push({code:'damaged-block',reel:reel.fingerprint,station:reel.station,shipment:reel.shipment,
          part:block.part,offset:block.faultOffset,reason:block.detail});
      } else {
        output.push({item:block.block,source:{
          station:reel.station,shipment:reel.shipment,reel:reel.fingerprint,part:block.part,
          offset:block.offset,fingerprint:block.fingerprint,
        }});
      }
    }
  }
  return output;
}

function distinctSegments(items:Good[],issues:Issue[]):Good[] {
  const select:Good[]=[];
  const byKey=groups(items,({item,source})=>[source.station,item.device,item.era,item.mode,item.segment].join('/'));
  for (const group of byKey.values()) {
    const first=group[0]!;
    if (group.every(row=>row.source.fingerprint===first.source.fingerprint)) {
      select.push(first);
      continue;
    }
    for (const {item,source} of group) {
      issues.push({code:'segment-conflict',reel:source.reel,station:source.station,shipment:source.shipment,
        segment:item.segment,part:source.part,offset:source.offset,reason:'different contents share a segment identity'});
    }
  }
  return select;
}

export function receive(inputs:readonly Buffer[]):Received {
  check(inputs.length>0 && inputs.length<=MAX_SHIPMENTS,'limit','inbox shipment count is outside the budget');
  check(inputs.reduce((sum,part)=>sum+part.length,0)<=MAX_INBOX,'limit','inbox bytes exceed the budget');
  const unique=new Map<string,Buffer>();
  for (const raw of inputs) {
    unique.set(hex(raw),raw);
  }
  const fingerprints=[...unique.keys()].sort(cmp);
  const reels:Reel[]=[];
  const issues:Issue[]=[];
  for (const key of fingerprints) {
    try {
      reels.push(readReel(unique.get(key)!));
    } catch(error) {
      if (!(error instanceof InputFault)) {
        throw error;
      }
      issues.push({code:'reel-broken',reason:error.message,offset:error.offset,reel:key});
    }
  }
  const good=candidates(selectReels(reels,issues),issues);
  check(good.length<=MAX_RECEIVED,'limit','candidate block budget exceeded');
  const distinct=distinctSegments(good,issues);
  return {
    counter:distinct.flatMap(({item,source})=>item.mode==='counter'?[{item,source}]:[]),
    reference:distinct.flatMap(({item,source})=>item.mode==='reference'?[{item,source}]:[]),
    issues,fingerprints,retries:inputs.length-unique.size,
  };
}

export function matchesBinding({item,source}:Observed<Block>,binding:Binding):boolean {
  return source.station===binding.station && item.device===binding.device && item.era===binding.era;
}

export function counterEvidence(received:Received, binding:Binding) {
  const byTick=new Map<number,Observed<Reading>[]>();
  for (const hit of received.counter) {
    if (!matchesBinding(hit,binding)) {
      continue;
    }
    for (const row of hit.item.rows) {
      if (row.tick<binding.start || row.tick>binding.end) {
        continue;
      }
      const previous=byTick.get(row.tick)??[];
      previous.push({item:row,source:hit.source});
      byTick.set(row.tick,previous);
    }
  }
  return byTick;
}
