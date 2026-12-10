import { type Pulses, type Reading, type Track } from '../src/binary/block.js';
import { encodeReel, readReel } from '../src/binary/reel.js';
import { type Binding, type WorkOrder } from '../src/desk/registry.js';

export const bench:Binding={table:'table-a',station:'north',device:'counter-a',era:1,start:100,end:200,scale:5,capacity:30};
export const window={tag:'morning',start:100,end:140};
export const work:WorkOrder={id:'order-a',table:'table-a',holdLimit:0,windows:[window]};

export function counter(segment:string, rows:ReadonlyArray<readonly [number,number,Reading['quality']?]>, era=1,device='counter-a'):Track {
  return {mode:'counter',device,era,segment,rows:rows.map(([tick,total,quality='firm'])=>({tick,total,quality}))};
}

export function reference(segment:string,start:number,end:number,ticks:number[],era=1,device='counter-a'):Pulses {
  return {mode:'reference',device,era,segment,start,end,ticks};
}

export function shipment(name='delivery-a',blocks=([] as (Track|Pulses)[]),station='north'):Buffer {
  return encodeReel({station,shipment:name,blocks});
}

export function pair(total=20) {
  return [
    counter('reading-a',[[100,30],[120,40],[140,30+total]]),
    reference('pulse-a',100,140,[102,119,120,139]),
  ];
}

export function regular() {
  return shipment('delivery-a',pair());
}

export function damage(raw:Buffer,part:number) {
  const copy=Buffer.from(raw);
  const entry=readReel(copy).blocks[part-1]!;
  copy[entry.offset+entry.length-1]^=0x40;
  return copy;
}

export function second() {
  return shipment('delivery-b',[
    counter('reading-b',[[140,2],[160,12],[170,17]],2),
    reference('pulse-b',140,170,[140,158,169],2),
  ]);
}

export const later:Binding={...bench,era:2,start:140,end:200};
