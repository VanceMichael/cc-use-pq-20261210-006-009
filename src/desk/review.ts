import { canonical, hex, nameOf, ranged, MAX_TICK } from '../binary/core.js';
import { activeBinding, bindRegistry, boundaries, workOrderOf, type Binding, type WorkOrder } from './registry.js';
import { counterEvidence, receive } from './receiving.js';
import { section } from './measure.js';

export function reviewInbox(inputs:readonly Buffer[], registryInput:unknown, orderInput:unknown) {
  const registry=bindRegistry(registryInput);
  const order=workOrderOf(orderInput);
  const inbox=receive(inputs);
  const memo=new Map<Binding,ReturnType<typeof counterEvidence>>();
  const reviewed=order.windows.map(window=>{
    const cuts=boundaries(registry,order.table,window.start,window.end);
    const sections=[];
    for (let index=1;index<cuts.length;index++) {
      const a=cuts[index-1]!;
      const b=cuts[index]!;
      const active=activeBinding(registry,order.table,a,b);
      if (active && !memo.has(active)) {
        memo.set(active,counterEvidence(inbox,active));
      }
      sections.push(section(inbox,active,a,b,order.holdLimit,active?memo.get(active):undefined));
    }
    const accepted=sections.filter(entry=>entry.status==='verified');
    const status=accepted.length===sections.length?'verified':accepted.length?'partial':'hold';
    return {
      window:window.tag,
      start:window.start,
      end:window.end,
      status,
      verifiedTicks:accepted.reduce((sum,row)=>sum+row.end-row.start,0),
      verifiedCounts:accepted.reduce((sum,row)=>sum+row.measured!,0),
      sections,
    };
  });
  const facts={
    order:order.id,table:order.table,complete:reviewed.every(row=>row.status==='verified'),reviewed,
    sources:inbox.fingerprints,issues:inbox.issues,retries:inbox.retries,
  };
  return {...facts,id:hex(canonical({facts,order,registry}))};
}

export type Review=ReturnType<typeof reviewInbox>;

export function compareReview(
  inputs:readonly Buffer[], earlier:Binding[], later:Binding[], order:WorkOrder,
) {
  const before=reviewInbox(inputs,earlier,order);
  const after=reviewInbox(inputs,later,order);
  const shifts=[];
  for (const [index,next] of after.reviewed.entries()) {
    const prior=before.reviewed[index]!;
    if (!canonical(next).equals(canonical(prior))) {
      shifts.push({
        window:next.window,
        from:prior.status,
        to:next.status,
        earlierCounts:prior.verifiedCounts,
        laterCounts:next.verifiedCounts,
        priorSources:prior.sections.map(row=>[row.station,row.era,row.reason]),
        nextSources:next.sections.map(row=>[row.station,row.era,row.reason]),
      });
    }
  }
  return {
    earlier:before.id, later:after.id,
    complete:[before.complete,after.complete], changed:shifts,
  };
}

export function locateTick(review:Review, windowId:string, tick:number) {
  nameOf(windowId,'window tag');
  ranged(tick,1,MAX_TICK,'requested tick');
  const window=review.reviewed.find(row=>row.window===windowId);
  if (!window) {
    return {found:false,reason:'no-window'} as const;
  }
  const part=window.sections.find(row=>row.start<=tick && tick<row.end);
  if (!part) {
    return {found:false,reason:'outside-window'} as const;
  }
  return {found:true,part} as const;
}
