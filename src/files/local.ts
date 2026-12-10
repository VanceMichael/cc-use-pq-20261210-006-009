import { constants } from 'node:fs';
import { lstat, open, rename, realpath, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { check } from '../binary/core.js';

export async function bytesFrom(path:string, ceiling:number):Promise<Buffer> {
  const previous=await lstat(path);
  check(previous.isFile(),'input','input must be a regular file');
  const f=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const current=await f.stat();
    check(current.isFile() && current.dev===previous.dev && current.ino===previous.ino,
      'input','source path changed before read');
    check(current.size<=ceiling,'limit','file exceeds read budget');
    const data=Buffer.alloc(current.size);
    let offset=0;
    while (offset<data.length) {
      const result=await f.read(data,offset,data.length-offset,offset);
      check(result.bytesRead>0,'short','file ended during read',offset);
      offset+=result.bytesRead;
    }
    const final=await f.stat();
    check(final.mtimeMs===current.mtimeMs && final.size===current.size,'input','source changed during read');
    return data;
  } finally {
    await f.close();
  }
}

export async function document(path:string, ceiling=128000):Promise<unknown> {
  const content=await bytesFrom(path,ceiling);
  return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(content));
}

export async function stageOutput(path:string, raw:Buffer):Promise<void> {
  const directory=await realpath(dirname(resolve(path)));
  const name=basename(path);
  const temporary=join(directory,'.audit-'+randomUUID());
  const file=await open(temporary,'wx',0o600);
  try {
    try {
      await file.writeFile(raw);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary,join(directory,name));
  } finally {
    await unlink(temporary).catch((error:NodeJS.ErrnoException)=>{
      if (error.code!=='ENOENT') {
        throw error;
      }
    });
  }
}
