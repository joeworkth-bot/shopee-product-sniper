import { spawn } from 'node:child_process';
import { resolve } from 'node:path';

async function runThaiSyllablesOnce(pythonPath: string, text: string): Promise<{count:number;unknown:string[]}> {
  return await new Promise((resolveResult, reject) => {
    const child = spawn(pythonPath, ['-u', resolve('scripts/content/syllables.py')], {windowsHide:true,stdio:['pipe','pipe','pipe']});
    let output = '', bytes = 0, timedOut = false;
    const timer = setTimeout(() => {timedOut=true;child.kill();}, 30000);
    child.stdout.on('data', (chunk:Buffer) => {bytes+=chunk.length;if(bytes>8192)child.kill();else output+=chunk.toString('utf8');});
    child.stderr.resume();
    child.once('error', error => {clearTimeout(timer);reject(error);});
    child.once('close', code => {
      clearTimeout(timer);
      if(timedOut || code!==0 || bytes>8192){reject(new Error('ไม่สามารถตรวจพยางค์ภาษาไทยได้'));return;}
      try {
        const result: unknown=JSON.parse(output);
        if(!result||typeof result!=='object'||!Number.isSafeInteger((result as {count?:unknown}).count)||!Array.isArray((result as {unknown?:unknown}).unknown))throw Error();
        resolveResult(result as {count:number;unknown:string[]});
      } catch {reject(new Error('ผลตรวจพยางค์ไม่ถูกต้อง'));}
    });
    child.stdin.on('error',()=>{});
    child.stdin.end(JSON.stringify({text}));
  });
}

export async function countThaiSyllables(pythonPath: string, text: string): Promise<{count:number;unknown:string[]}> {
  try {
    return await runThaiSyllablesOnce(pythonPath, text);
  } catch {
    return await runThaiSyllablesOnce(pythonPath, text);
  }
}
