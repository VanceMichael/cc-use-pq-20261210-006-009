import { canonical, cmp, hex, InputFault, nameOf } from '../binary/core.js';
import { readReel } from '../binary/reel.js';
import { type Binding, bindRegistry } from './registry.js';
import { receive, type Evidence, type Received } from './receiving.js';

interface Piece {
  role:'counter'|'reference';
  device:string;
  era:number;
  segment:string;
  bounds:[number,number];
  source:Evidence;
}

interface Assigned {
  piece:Piece;
  tables:string[];
}

interface Totals {
  table:string;
  era:number;
  counterSegments:number;
  referenceSegments:number;
  first:number;
  last:number;
  sources:string[];
}

function ordered(pieces:Piece[]):Piece[] {
  return pieces.sort((a,b)=>a.bounds[0]-b.bounds[0] || a.bounds[1]-b.bounds[1] ||
    cmp(a.device,b.device) || a.era-b.era || cmp(a.role,b.role) || cmp(a.segment,b.segment));
}

function stationPieces(inbox:Received,station:string):Piece[] {
  const counters:Piece[]=[];
  const pulses:Piece[]=[];
  for (const {item,source} of inbox.counter) {
    if (source.station===station) {
      counters.push({role:'counter',device:item.device,era:item.era,segment:item.segment,
        bounds:[item.rows[0]!.tick,item.rows.at(-1)!.tick],source});
    }
  }
  for (const {item,source} of inbox.reference) {
    if (source.station===station) {
      pulses.push({role:'reference',device:item.device,era:item.era,segment:item.segment,
        bounds:[item.start,item.end],source});
    }
  }
  return ordered([...counters,...pulses]);
}

function assign(pieces:Piece[],bindings:Binding[]):Assigned[] {
  const groups=new Map<string,Binding[]>();
  for (const binding of bindings) {
    const key=binding.device+'/'+binding.era;
    const entries=groups.get(key)??[];
    entries.push(binding);
    groups.set(key,entries);
  }
  return pieces.map(piece=>{
    const [from,until]=piece.bounds;
    const related=groups.get(piece.device+'/'+piece.era)??[];
    const hit=related.filter(binding=>piece.role==='counter'
      ? binding.start<=until && binding.end>=from
      : binding.start<until && binding.end>from);
    return {piece,tables:[...new Set(hit.map(row=>row.table))].sort(cmp)};
  });
}

function totals(assigned:Assigned[],bindings:Binding[]):Totals[] {
  const coverage=new Map<string,Totals>();
  for (const binding of bindings) {
    const key=binding.table+'/'+binding.era;
    if (!coverage.has(key)) {
      coverage.set(key,{table:binding.table,era:binding.era,counterSegments:0,referenceSegments:0,
        first:binding.start,last:binding.end,sources:[]});
    } else {
      const existing=coverage.get(key)!;
      existing.first=Math.min(existing.first,binding.start);
      existing.last=Math.max(existing.last,binding.end);
    }
  }

  const sources=new Map<string,Set<string>>();
  for (const {piece,tables} of assigned) {
    for (const table of tables) {
      const key=table+'/'+piece.era;
      const entry=coverage.get(key)!;
      if (piece.role==='counter') {
        entry.counterSegments++;
      } else {
        entry.referenceSegments++;
      }
      const used=sources.get(key)??new Set<string>();
      used.add(piece.source.reel);
      sources.set(key,used);
    }
  }
  for (const [key,entry] of coverage) {
    entry.sources=[...(sources.get(key)??[])].sort(cmp);
  }
  return [...coverage.values()].sort((a,b)=>cmp(a.table,b.table) || a.era-b.era);
}

function manifest(inputs:readonly Buffer[],station:string) {
  const unique=new Map(inputs.map(raw=>[hex(raw),raw]));
  const rows=[];
  for (const [id,raw] of unique) {
    let reel;
    try {
      reel=readReel(raw);
    } catch(error) {
      if (!(error instanceof InputFault)) {
        throw error;
      }
      continue;
    }
    if (reel.station!==station) {
      continue;
    }
    rows.push({id,shipment:reel.shipment,bytes:reel.length,parts:reel.blocks.length,
      damaged:reel.blocks.filter(part=>part.state==='damaged').map(part=>part.part)});
  }
  return rows.sort((a,b)=>cmp(a.shipment,b.shipment) || cmp(a.id,b.id));
}

function summarizeManifest(rows:ReturnType<typeof manifest>) {
  let filesWithDamage=0;
  let bytes=0;
  let namedParts=0;
  let damagedParts=0;
  for (const row of rows) {
    bytes+=row.bytes;
    namedParts+=row.parts;
    damagedParts+=row.damaged.length;
    if (row.damaged.length) {
      filesWithDamage++;
    }
  }
  return {files:rows.length,filesWithDamage,bytes,namedParts,damagedParts};
}

export function stationInventory(inputs:readonly Buffer[],roster:unknown,station:string) {
  nameOf(station,'station');
  const bindings=bindRegistry(roster).filter(binding=>binding.station===station);
  const inbox=receive(inputs);
  const assigned=assign(stationPieces(inbox,station),bindings);
  const deliverables=manifest(inputs,station);
  const recognized=new Set(deliverables.map(entry=>entry.id));
  const issues=inbox.issues.filter(issue=>issue.station===station);
  const unresolved=inbox.issues.filter(issue=>issue.station===undefined && !recognized.has(issue.reel));
  const unassigned=assigned.filter(item=>item.tables.length===0).map(item=>item.piece);
  const result={station,deliverables,physical:summarizeManifest(deliverables),assignments:totals(assigned,bindings),unassigned,issues,
    unknown:unresolved.map(issue=>({fingerprint:issue.reel,offset:issue.offset}))};
  return {...result,fingerprint:hex(canonical(result))};
}
