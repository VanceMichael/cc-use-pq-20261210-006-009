import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { readBlock, writeBlock, MAX_ROWS } from '../src/binary/block.js';
import { ByteSink, InputFault, SliceReader, MAX_COUNT, MAX_TICK, canonical } from '../src/binary/core.js';
import { readReel, encodeReel, MAX_REEL } from '../src/binary/reel.js';
import { counter, damage, pair, reference, regular, shipment } from './fixture.js';

const hash=(raw:Buffer)=>createHash('sha256').update(raw).digest();

test('large deltas and last representable totals round-trip',()=>{
  const entry=counter('big-track',[
    [1,0],
    [129,128,'uncertain'],
    [16505,65536],
    [MAX_TICK,MAX_COUNT],
  ]);
  const raw=writeBlock(entry);
  assert.ok(raw.length>entry.rows.length*3);
  const decoded=readBlock(raw,300);
  assert.deepEqual(decoded,entry);
  assert.deepEqual(writeBlock(decoded),raw);
});

test('pulse at window start does not consume a new interval',()=>{
  const row=reference('reference',4096,4150,[4096,4100,4149]);
  const packed=writeBlock(row);
  const decoded=readBlock(packed);
  assert.deepEqual(decoded,row);
  assert.throws(()=>writeBlock({...row,ticks:[4096,4096]}),InputFault);
  assert.throws(()=>writeBlock({...row,ticks:[4150]}),InputFault);
  assert.throws(()=>writeBlock({...row,start:4150}),InputFault);
  assert.deepEqual(readBlock(writeBlock({...row,ticks:[]})),{...row,ticks:[]});
});

test('counter blocks validate quality, ordering, identity and initial era',()=>{
  const track=counter('reading-a',[[5,10],[20,15]]);
  const repeated={...track,rows:[track.rows[0],{...track.rows[1],tick:5}]};
  assert.throws(()=>writeBlock(repeated),InputFault);
  const reversed={...track,rows:[track.rows[0],{...track.rows[1],total:9}]};
  assert.throws(()=>writeBlock(reversed),InputFault);
  assert.throws(()=>writeBlock({...track,era:0}),InputFault);
  assert.throws(()=>writeBlock({...track,device:'nested/device'}),InputFault);
  assert.throws(()=>writeBlock({...track,unrecognized:1}),InputFault);
  assert.throws(()=>readBlock(Buffer.concat([writeBlock(track),Buffer.from([0])])),InputFault);
  const altered=Buffer.from(writeBlock(track));
  altered[altered.length-1]=3;
  assert.throws(()=>readBlock(altered,500),InputFault);
});

test('single-byte and wider integer boundaries have a unique byte sequence',()=>{
  for (const value of [0,1,127,128,16383,16384,MAX_COUNT]) {
    const packed=new ByteSink(16).unsigned(value,MAX_COUNT).output();
    const reader=new SliceReader(packed,51);
    assert.equal(reader.location,51);
    assert.equal(reader.unsigned(MAX_COUNT),value);
    assert.equal(reader.location,51+packed.length);
    reader.done();
  }
  assert.throws(()=>new SliceReader(Buffer.from([0x80,0])).unsigned(MAX_COUNT),InputFault);
  assert.throws(()=>new SliceReader(Buffer.from([0x80])).unsigned(MAX_COUNT),InputFault);
  assert.throws(()=>new SliceReader(Buffer.from([0xff,0xff,0xff,0xff,0xff])).unsigned(MAX_COUNT),InputFault);
  assert.throws(()=>new ByteSink(2).unsigned(16384,MAX_COUNT),InputFault);
  assert.throws(()=>new ByteSink(4).unsigned(-1,MAX_COUNT),InputFault);
});

test('a verified directory permits bounded independent decoding by byte extent',()=>{
  const raw=regular();
  const decoded=readReel(raw);
  assert.equal(decoded.shipment,'delivery-a');
  assert.equal(decoded.station,'north');
  const [track,pulses]=decoded.blocks;
  assert.ok(track?.state==='decoded');
  assert.ok(pulses?.state==='decoded');
  assert.equal(track.offset+track.length,pulses.offset);
  assert.equal(pulses.offset+pulses.length,raw.length);
  assert.equal(track.fingerprint,hash(raw.subarray(track.offset,pulses.offset)).toString('hex'));
  const changed=readReel(damage(raw,1));
  assert.equal(changed.blocks[0]?.state,'damaged');
  assert.deepEqual(changed.blocks[1],pulses);
  assert.notEqual(changed.fingerprint,decoded.fingerprint);
});

test('physical truncation and changed directory bytes do not admit any block',()=>{
  const raw=regular();
  const decoded=readReel(raw);
  const first=decoded.blocks[0]!.offset;
  for (const cut of [0,3,first-33,first-1,first,raw.length-1]) {
    assert.throws(()=>readReel(raw.subarray(0,cut)),InputFault);
  }
  const ext=Buffer.concat([raw,Buffer.from([0])]);
  assert.throws(()=>readReel(ext),InputFault);
  const directory=Buffer.from(raw);
  directory[first-33]^=1;
  assert.throws(()=>readReel(directory),InputFault);
  assert.throws(()=>readReel(Buffer.alloc(MAX_REEL+1)),InputFault);
});

test('a structurally valid envelope still rejects malformed payload on that part',()=>{
  const raw=regular();
  const [first,second]=readReel(raw).blocks;
  assert.ok(first && second);
  const edited=Buffer.from(raw);
  edited[first.offset]=19;
  const directory=first.offset-32-80;
  hash(edited.subarray(first.offset,second.offset)).copy(edited,directory+8);
  hash(edited.subarray(0,first.offset-32)).copy(edited,first.offset-32);
  const result=readReel(edited);
  const part=result.blocks[0];
  assert.ok(part?.state==='damaged');
  assert.equal(part.code,'format');
  assert.equal(part.faultOffset,first.offset);
  assert.deepEqual(result.blocks[1],second);
});

test('a consistent digest cannot authorize a directory gap',()=>{
  const raw=regular();
  const first=readReel(raw).blocks[0]!.offset;
  const edited=Buffer.from(raw);
  const directory=first-32-80;
  edited.writeUInt32LE(1,directory);
  hash(edited.subarray(0,first-32)).copy(edited,first-32);
  assert.throws(()=>readReel(edited),InputFault);
});

test('record cap is independent of aggregate byte cap',()=>{
  const rows=Array.from({length:MAX_ROWS},(_,i)=>[i+1,i] as const);
  const raw=writeBlock(counter('many-readings',rows));
  const restored=readBlock(raw);
  assert.ok(restored.mode==='counter');
  assert.equal(restored.rows.length,MAX_ROWS);
  assert.throws(()=>writeBlock(counter('many-readings',[...rows,[MAX_ROWS+1,MAX_ROWS]])),InputFault);
  assert.throws(()=>encodeReel({station:'north',shipment:'missing',blocks:[]}),InputFault);
  assert.throws(()=>shipment('not-a name',pair()),InputFault);
});

test('canonical JSON fixes object key order without changing array order',()=>{
  const one=canonical({b:{y:[2,1],x:1},a:'north'});
  const two=canonical({a:'north',b:{x:1,y:[2,1]}});
  assert.deepEqual(one,two);
  const three=canonical({a:'north',b:{x:1,y:[1,2]}});
  assert.notDeepEqual(three,two);
  assert.throws(()=>canonical({bad:Infinity}),InputFault);
});
