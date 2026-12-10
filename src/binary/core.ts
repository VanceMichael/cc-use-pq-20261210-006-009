import { createHash } from 'node:crypto';

export class InputFault extends Error {
  constructor(readonly code: string, message: string, readonly offset = 0) {
    super(message);
    this.name = 'InputFault';
  }
}

export function check(condition: unknown, code: string, message: string, offset = 0): asserts condition {
  if (!condition) {
    throw new InputFault(code, message, offset);
  }
}

export function ranged(value: unknown, min: number, max: number, label: string): number {
  check(typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max,
    'value', label + ' is outside its integer range');
  return value;
}

export function nameOf(value: unknown, label: string): string {
  check(typeof value === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(value), 'value', 'invalid ' + label);
  return value;
}

export function objectOf(value: unknown, keys: string[], label: string): Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value), 'value', label + ' must be an object');
  const record = value as Record<string, unknown>;
  check(Object.keys(record).length === keys.length && keys.every(key => Object.hasOwn(record, key)),
    'value', 'unexpected fields in ' + label);
  return record;
}

export function listOf<T>(value: unknown, ceiling: number, label: string, convert: (item: unknown) => T): T[] {
  check(Array.isArray(value) && value.length > 0 && value.length <= ceiling,'limit',label + ' count invalid');
  return value.map(convert);
}

export function cmp(a: string, b: string): number {
  return a < b ? -1 : a === b ? 0 : 1;
}

export function sha(raw: Uint8Array): Buffer {
  return createHash('sha256').update(raw).digest();
}

export function hex(raw: Uint8Array): string {
  return sha(raw).toString('hex');
}

export function canonical(value: unknown): Buffer {
  function normalize(input: unknown): unknown {
    if (typeof input==='number') {
      check(Number.isFinite(input),'value','canonical document includes a non-finite number');
    }
    if (Array.isArray(input)) {
      return input.map(normalize);
    }
    if (input && typeof input === 'object') {
      return Object.fromEntries(Object.entries(input).sort(([a],[b])=>cmp(a,b)).map(([key,member])=>[key,normalize(member)]));
    }
    return input;
  }
  return Buffer.from(JSON.stringify(normalize(value)),'utf8');
}

export const MAX_TICK = 4_000_000;
export const MAX_COUNT = 0xffffffff;

export class SliceReader {
  private position=0;

  constructor(private readonly input: Buffer, private readonly origin=0) {}

  get offset(): number {
    return this.position;
  }

  get location(): number {
    return this.origin + this.position;
  }

  read(size: number): Buffer {
    check(Number.isSafeInteger(size) && size >= 0 && size <= this.input.length - this.position,
      'short','record ends inside a field',this.location);
    const start=this.position;
    this.position+=size;
    return this.input.subarray(start,this.position);
  }

  byte(): number {
    return this.read(1)[0]!;
  }

  u16(): number {
    return this.read(2).readUInt16LE();
  }

  u32(): number {
    return this.read(4).readUInt32LE();
  }

  name(label: string): string {
    const count=this.byte();
    const start=this.location;
    check(count<=32,'limit',label + ' is too long',start);
    const data=this.read(count);
    check(data.every(byte=>byte<128),'value','non-ASCII identifier',start);
    return nameOf(data.toString('ascii'),label);
  }

  token(marker:string): void {
    const pos=this.location;
    check(this.read(marker.length).equals(Buffer.from(marker)),'format','unexpected marker',pos);
  }

  unsigned(max: number): number {
    const start=this.location;
    let size=0;
    let weight=1;
    for (let i=0;i<5;i++) {
      const group=this.byte();
      size+=(group & 0x7f)*weight;
      check(size<=max,'limit','compact number is outside its range',start);
      if ((group & 128)===0) {
        check(i===0 || group!==0,'format','compact number has a redundant final group',start);
        return size;
      }
      weight*=128;
    }
    throw new InputFault('limit','compact number did not terminate',start);
  }

  done(): void {
    check(this.position===this.input.length,'format','content follows the last field',this.location);
  }
}

export class ByteSink {
  private data:Buffer[]=[];
  private total=0;

  constructor(private readonly maximum: number) {}

  append(raw:Buffer):this {
    check(raw.length<=this.maximum-this.total,'limit','output exceeds its byte budget',this.total);
    this.data.push(raw);
    this.total+=raw.length;
    return this;
  }

  byte(n:number):this {
    return this.append(Buffer.of(ranged(n,0,255,'byte')));
  }

  u16(n:number):this {
    const b=Buffer.alloc(2);
    b.writeUInt16LE(ranged(n,0,65535,'unsigned short'));
    return this.append(b);
  }

  u32(n:number):this {
    const b=Buffer.alloc(4);
    b.writeUInt32LE(ranged(n,0,MAX_COUNT,'unsigned word'));
    return this.append(b);
  }

  name(value:string,label:string):this {
    const bytes=Buffer.from(nameOf(value,label),'ascii');
    return this.byte(bytes.length).append(bytes);
  }

  unsigned(n:number,max:number):this {
    let value=ranged(n,0,max,'compact number');
    const digits:number[]=[];
    do {
      const digit=value%128;
      value=Math.floor(value/128);
      digits.push(value ? digit|128 : digit);
    } while(value);
    return this.append(Buffer.from(digits));
  }

  output():Buffer {
    return Buffer.concat(this.data,this.total);
  }
}
