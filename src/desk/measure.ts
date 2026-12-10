import type { Reading } from '../binary/block.js';
import type { Binding } from './registry.js';
import { counterEvidence,matchesBinding,type Evidence,type Observed,type Received } from './receiving.js';

type Missing = 'no-binding'|'edge-missing'|'edge-uncertain'|'edge-conflict'|'counter-regressed'|
  'capacity'|'reference-gap'|'reference-conflict'|'comparison';
export interface Section {
  start:number;
  end:number;
  status:'verified'|'hold';
  reason:Missing|null;
  from:number|null;
  to:number|null;
  measured:number|null;
  expected:number|null;
  pulseCount:number|null;
  counterOrigins:Evidence[];
  referenceOrigins:Evidence[];
  station:string|null;
  device:string|null;
  era:number|null;
}

interface CounterResult {
  code:'edge-missing'|'edge-uncertain'|'edge-conflict'|null;
  value:number|null;
  sources:Evidence[];
}

function checkEdge(candidate:Observed<Reading>[]|undefined):CounterResult {
  if (!candidate) {
    return {code:'edge-missing',value:null,sources:[]};
  }
  const sources=candidate.map(row=>row.source);
  const firm=candidate.filter(row=>row.item.quality==='firm');
  if (!firm.length) {
    return {code:'edge-uncertain',value:null,sources};
  }
  const value=firm[0]!.item.total;
  if (firm.some(row=>row.item.total!==value)) {
    return {code:'edge-conflict',value:null,sources};
  }
  return {code:null,value,sources:firm.map(row=>row.source)};
}

function lower(ticks:readonly number[], key:number):number {
  let lo=0;
  let hi=ticks.length;
  while (lo<hi) {
    const middle=(lo+hi)>>>1;
    if (ticks[middle]!<key) {
      lo=middle+1;
    } else {
      hi=middle;
    }
  }
  return lo;
}

function pulseView(received:Received,binding:Binding,start:number,end:number) {
  const relevant=received.reference.filter(row=>matchesBinding(row,binding) && row.item.start<end && row.item.end>start);
  const cuts=new Set([start,end]);
  for (const {item} of relevant) {
    cuts.add(Math.max(start,item.start));
    cuts.add(Math.min(end,item.end));
  }
  const ordered=[...cuts].sort((a,b)=>a-b);
  const selected=new Set<Evidence>();
  let pulseCount=0;
  for (let index=1;index<ordered.length;index++) {
    const a=ordered[index-1]!;
    const b=ordered[index]!;
    const onCell=relevant.filter(row=>row.item.start<=a && row.item.end>=b);
    if (!onCell.length) {
      return {code:'reference-gap',pulseCount:null,sources:[...selected]} as const;
    }
    const groups=onCell.map(({item,source})=>({
      ticks:item.ticks.slice(lower(item.ticks,a),lower(item.ticks,b)),source,
    }));
    const observed=groups[0]!.ticks;
    for (const group of groups) {
      selected.add(group.source);
      if (group.ticks.length!==observed.length || group.ticks.some((tick,n)=>tick!==observed[n])) {
        return {code:'reference-conflict',pulseCount:null,sources:[...selected]} as const;
      }
    }
    pulseCount+=observed.length;
  }
  return {code:null,pulseCount,sources:[...selected]} as const;
}

export function section(
  received:Received,
  binding:Binding | undefined,
  start:number,
  end:number,
  holdLimit:number,
  edges:Map<number,Observed<Reading>[]> | undefined,
):Section {
  const result:Section={
    start,end,status:'hold',reason:null,from:null,to:null,measured:null,expected:null,pulseCount:null,
    counterOrigins:[],referenceOrigins:[],station:binding?.station??null,device:binding?.device??null,era:binding?.era??null,
  };
  if (!binding) {
    return {...result,reason:'no-binding'};
  }
  const observed=edges??counterEvidence(received,binding);
  const left=checkEdge(observed.get(start));
  const right=checkEdge(observed.get(end));
  result.from=left.value;
  result.to=right.value;
  result.counterOrigins=[...left.sources,...right.sources];
  if (left.code || right.code || left.value===null || right.value===null) {
    return {...result,reason:left.code??right.code??'edge-missing'};
  }
  const measured=right.value-left.value;
  result.measured=measured;
  if (measured<0) {
    return {...result,reason:'counter-regressed'};
  }
  if (measured>(end-start)*binding.capacity) {
    return {...result,reason:'capacity'};
  }
  const reference=pulseView(received,binding,start,end);
  result.referenceOrigins=[...reference.sources];
  if (reference.code || reference.pulseCount===null) {
    return {...result,reason:reference.code??'reference-gap'};
  }
  result.pulseCount=reference.pulseCount;
  result.expected=reference.pulseCount*binding.scale;
  if (Math.abs(measured-result.expected)>holdLimit) {
    return {...result,reason:'comparison'};
  }
  return {...result,status:'verified'};
}
