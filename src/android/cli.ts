import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {AdbClient} from './adb.js';
import {inspectAndroid} from './inspection.js';
/** Diagnostic commands only. No publishing or delete command. */
export async function androidCommand(argv:readonly string[],adb:AdbClient):Promise<unknown>{
  const [command,serial,...extra]=argv;
  if(command==='devices'&&serial===undefined)return {devices:await adb.devices(),publicationReady:false};
  if(command==='inspect'&&serial&&extra.length===0)return inspectAndroid(adb,serial);
  throw new Error('Usage: android devices | android inspect <USB serial> (set V2_ANDROID_ADB)');
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  const file=process.env.V2_ANDROID_ADB;
  if(!file){process.stderr.write('Set V2_ANDROID_ADB to the installed adb.exe path\n');process.exitCode=1;}
  else androidCommand(process.argv.slice(2),AdbClient.executable(resolve(file))).then(value=>process.stdout.write(JSON.stringify(value,null,2)+'\n')).catch(error=>{process.stderr.write((error as Error).message+'\n');process.exitCode=1;});
}
