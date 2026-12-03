import {spawnSync} from 'node:child_process';
import {mkdirSync,copyFileSync,existsSync,readFileSync} from 'node:fs';
import {resolve} from 'node:path';
// Keep standalone feasibility tooling outside the installed runtime's signed dist tree.
const guardian=resolve('dist/windows/runtime-guardian.exe');
if(!existsSync(guardian))throw new Error('Build the normal V2 Windows guardian before building Android diagnostics');
const result=spawnSync(process.execPath,[resolve('node_modules/typescript/bin/tsc'),'-p','tsconfig.json','--outDir','output/android'],{stdio:'inherit',windowsHide:true});
if(result.error)throw result.error;
if(result.status!==0)process.exit(result.status??1);
mkdirSync('output/android/windows',{recursive:true});
const target='output/android/windows/runtime-guardian.exe';
// An unchanged helper can be in use by tests; do not overwrite identical bytes.
if(!existsSync(target)||!readFileSync(target).equals(readFileSync(guardian)))copyFileSync(guardian,target);
