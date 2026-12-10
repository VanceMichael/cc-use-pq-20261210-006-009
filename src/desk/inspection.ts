import { canonical, cmp, hex, MAX_TICK, nameOf, ranged } from '../binary/core.js';
import type { Block } from '../binary/block.js';
import { bindRegistry,type Binding, type WorkOrder } from './registry.js';
import { receive, type Evidence, type Observed } from './receiving.js';
import { type Review, reviewInbox } from './review.js';

interface Diagnostic {
  segment:string;
  station:string;
  device:string;
  era:number;
  from:number;
  until:number;
  mode:Block['mode'];
  samples:number;
  source:Evidence;
  bound: { table:string; start:number; end:number }[];
}

function extent(block:Block):[number,number] {
  if (block.mode==='reference') {
    return [block.start,block.end];
  }
  return [block.rows[0]!.tick,block.rows.at(-1)!.tick];
}

function explain(row:Observed<Block>, bindings:Binding[]):Diagnostic {
  const {item,source}=row;
  const [from,until]=extent(item);
  const candidates=bindings.filter(b=>b.station===source.station && b.device===item.device && b.era===item.era
    && b.start<=until && b.end>=from);
  const bound=candidates.flatMap(b=>{
    const start=Math.max(b.start,from);
    const end=Math.min(b.end,until);
    return start<end || item.mode==='counter' && start===end?[{table:b.table,start,end}]:[];
  });
  return {
    segment:item.segment,station:source.station,device:item.device,era:item.era,
    from,until,mode:item.mode,samples:item.mode==='counter'?item.rows.length:item.ticks.length,source,bound,
  };
}

export function accessionReport(shippings:readonly Buffer[],registry:Binding[],station:string) {
  nameOf(station,'station');
  const roster=bindRegistry(registry);
  const received=receive(shippings);
  const diagnostics=[...received.counter,...received.reference].filter(row=>row.source.station===station)
    .map(row=>explain(row,roster))
    .sort((a,b)=>a.from-b.from || cmp(a.segment,b.segment) || cmp(a.source.reel,b.source.reel));
  const byDevice=new Map<string,{counts:number;pulses:number;unbound:number;eras:Set<number>}>();
  for (const row of diagnostics) {
    let current=byDevice.get(row.device);
    if (!current) {
      current={counts:0,pulses:0,unbound:0,eras:new Set()};
      byDevice.set(row.device,current);
    }
    if (row.mode==='counter') {
      current.counts+=row.samples;
    } else {
      current.pulses+=row.samples;
    }
    current.eras.add(row.era);
    if (!row.bound.length) {
      current.unbound++;
    }
  }
  const devices=[...byDevice].sort(([a],[b])=>cmp(a,b)).map(([device,current])=>({
    device,counts:current.counts,pulses:current.pulses,unbound:current.unbound,eras:[...current.eras].sort((a,b)=>a-b),
  }));
  return {
    station,diagnostics,devices,
    unresolved:diagnostics.filter(row=>!row.bound.length).map(row=>({reel:row.source.reel,part:row.source.part})),
    issues:received.issues.filter(row=>row.station===station),
    unknownSources:received.issues.filter(row=>!row.station).map(row=>row.reel),
  };
}

type OpenWindow=Review['reviewed'][number];
type Segment=OpenWindow['sections'][number];

interface DiagnosticWindow {
  id:string;
  section:SectionIssue[];
  known:number;
  unknown:number;
}

interface SectionIssue {
  start:number;
  end:number;
  reason:Exclude<Segment['reason'],null>;
  device:string|null;
  era:number|null;
  observed:number|null;
  reference:number|null;
  sources:Evidence[];
}

function problems(window:OpenWindow):DiagnosticWindow | undefined {
  const section=window.sections.flatMap(piece=>piece.reason?[{
    start:piece.start,end:piece.end,reason:piece.reason,device:piece.device,era:piece.era,
    observed:piece.measured,reference:piece.expected,
    sources:[...piece.counterOrigins,...piece.referenceOrigins],
  }]:[]);
  if (!section.length) {
    return undefined;
  }
  return {id:window.window,section,known:window.verifiedTicks,unknown:window.end-window.start-window.verifiedTicks};
}

export function followUpReport(shippings:readonly Buffer[], registry:Binding[], order:WorkOrder) {
  const report=reviewInbox(shippings,registry,order);
  const open=report.reviewed.map(problems).filter((row):row is DiagnosticWindow=>row!==undefined);
  const byReason:Record<string,{sections:number;ticks:number}>=Object.create(null);
  const bySource=new Map<string,{source:Evidence;windows:Set<string>}>();
  for (const window of open) {
    for (const reason of window.section) {
      const totals=byReason[reason.reason]??={sections:0,ticks:0};
      totals.sections++;
      totals.ticks+=reason.end-reason.start;
      for (const origin of reason.sources) {
        const key=origin.reel+'/'+origin.part;
        const report=bySource.get(key)??{source:origin,windows:new Set()};
        report.windows.add(window.id);
        bySource.set(key,report);
      }
    }
  }
  return {
    review:report.id,open,byReason,
    dependencies:[...bySource.values()].map(({source,windows})=>({source,windows:[...windows].sort(cmp)})),
    issues:report.issues,
  };
}

export function summarizeInterval(report:Review,start:number,end:number) {
  ranged(start,1,MAX_TICK-1,'review from');
  ranged(end,start+1,MAX_TICK,'review through');
  let ticksOutside=0;
  let seenThrough=start;
  let verified=0;
  let pending=0;
  let excludedFragments=0;
  const windows=[];
  for (const item of report.reviewed) {
    if (item.end<=start || item.start>=end) {
      continue;
    }
    const winStart=Math.max(start,item.start);
    const winEnd=Math.min(end,item.end);
    ticksOutside+=Math.max(0,winStart-seenThrough);
    seenThrough=winEnd;
    const pieces=[];
    for (const row of item.sections) {
      const a=Math.max(winStart,row.start);
      const b=Math.min(winEnd,row.end);
      if (a>=b) {
        continue;
      }
      const complete=a===row.start && b===row.end;
      if (row.status!=='verified') {
        pending+=b-a;
      } else {
        verified+=b-a;
        if (!complete) {
          excludedFragments++;
        }
      }
      pieces.push({start:a,end:b,status:row.status,reason:row.reason,counts:complete && row.status==='verified'?row.measured:null});
    }
    windows.push({window:item.window,segments:pieces});
  }
  ticksOutside+=end-seenThrough;
  const reportPart={review:report.id,start,end,verified,pending,ticksOutside,excludedFragments,windows};
  return {...reportPart,fingerprint:hex(canonical(reportPart))};
}
