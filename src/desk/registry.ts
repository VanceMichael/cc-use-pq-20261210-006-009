import { check, cmp, listOf, MAX_TICK, nameOf, objectOf, ranged } from '../binary/core.js';

export const MAX_BINDINGS=128;
export const MAX_WINDOWS=128;

export interface Binding {
  table: string;
  station: string;
  device: string;
  era: number;
  start: number;
  end: number;
  scale: number;
  capacity: number;
}

export interface Window {
  tag: string;
  start: number;
  end: number;
}

export interface WorkOrder {
  id: string;
  table: string;
  holdLimit: number;
  windows: Window[];
}

function bindingOf(raw:unknown):Binding {
  const model=objectOf(raw,['table','station','device','era','start','end','scale','capacity'],'table binding');
  const start=ranged(model.start,1,MAX_TICK-1,'binding start');
  return {
    table:nameOf(model.table,'bench table'),
    station:nameOf(model.station,'source station'),
    device:nameOf(model.device,'device'),
    era:ranged(model.era,1,65535,'counter era'),
    start,
    end:ranged(model.end,start+1,MAX_TICK,'binding end'),
    scale:ranged(model.scale,1,1000,'counts per pulse'),
    capacity:ranged(model.capacity,1,20000,'counts per tick'),
  };
}

function overlaps(bindings:Binding[], key:(value:Binding)=>string):void {
  const ends=new Map<string,number>();
  for (const binding of bindings) {
    const role=key(binding);
    const prior=ends.get(role);
    check(prior===undefined || binding.start>=prior,'value','binding intervals overlap for '+role);
    ends.set(role,binding.end);
  }
}

export function bindRegistry(input:unknown):Binding[] {
  const rows=listOf(input,MAX_BINDINGS,'registry bindings',bindingOf);
  rows.sort((a,b)=>a.start-b.start || cmp(a.table,b.table) || cmp(a.device,b.device));
  overlaps(rows, value=>value.table);
  overlaps(rows, value=>value.station+'/'+value.device);
  return rows;
}

function windowOf(input:unknown):Window {
  const model=objectOf(input,['tag','start','end'],'review window');
  const start=ranged(model.start,1,MAX_TICK-1,'review start');
  return {tag:nameOf(model.tag,'window tag'),start,end:ranged(model.end,start+1,MAX_TICK,'review end')};
}

export function workOrderOf(input:unknown):WorkOrder {
  const order=objectOf(input,['id','table','holdLimit','windows'],'work order');
  const windows=listOf(order.windows,MAX_WINDOWS,'review windows',windowOf);
  windows.sort((a,b)=>a.start-b.start || cmp(a.tag,b.tag));
  let last=0;
  const tags=new Set<string>();
  for (const win of windows) {
    check(win.start>=last && !tags.has(win.tag),'value','review windows overlap or reuse a tag');
    tags.add(win.tag);
    last=win.end;
  }
  return {
    id:nameOf(order.id,'work order'),
    table:nameOf(order.table,'bench table'),
    holdLimit:ranged(order.holdLimit,0,1_000_000,'reference tolerance'),
    windows,
  };
}

export function activeBinding(registry:Binding[],table:string,start:number,end:number):Binding | undefined {
  return registry.find(b=>b.table===table && b.start<=start && b.end>=end);
}

export function boundaries(registry:Binding[],table:string,start:number,end:number):number[] {
  const checkpoints=new Set([start,end]);
  for (const b of registry) {
    if (b.table!==table) {
      continue;
    }
    if (b.start>start && b.start<end) {
      checkpoints.add(b.start);
    }
    if (b.end>start && b.end<end) {
      checkpoints.add(b.end);
    }
  }
  return [...checkpoints].sort((a,b)=>a-b);
}
