import {mkdtempSync,mkdirSync,writeFileSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {AdbClient} from '../../src/android/adb.js';
import type {ContentPackage} from '../../src/content/contracts.js';
export function androidFixture(){
  const root=mkdtempSync(join(tmpdir(),'sniper-android-'));const media=Buffer.from('owned fixture bytes');
  const sha256=createHash('sha256').update(media).digest('hex');
  const pkg:ContentPackage={schemaVersion:1,id:'job-01',jobId:'job-01',batchId:'batch-01',channelId:'channel-01',revision:1,localDate:'2026-10-08',platform:'shopee_video',publicationKey:'key-01',video:{file:'video.mp4',sha256,duration:10},product:{shopId:'1',itemId:'2',title:'Fixture',url:'https://shopee.co.th/product/1/2'},caption:'ไทย',release:{kind:'automatic',at:'2026-10-08T00:00:00Z'},target:{deviceId:'REDMI01',accountId:'account-01'},status:'READY'};
  const video=join(root,'channels',pkg.channelId,pkg.localDate,'ready',pkg.id,'video.mp4');mkdirSync(join(video,'..'),{recursive:true});writeFileSync(video,media);
  const files=new Map<string,Buffer>();const calls:string[][]=[];let canonicalPrefix='/storage/emulated/0';let pushFailure=false;
  const adb=new AdbClient(async args=>{
    const a=[...args];calls.push(a);if(a[0]==='devices')return {stdout:'List of devices attached\nREDMI01 device model:fixture\n',stderr:''};
    if(a[0]!=='-s'||a[1]!=='REDMI01')throw new Error('Wrong device');
    let stdout='';
    if(a[2]==='get-devpath')stdout='usb:fixture';
    else if(a[2]==='push'){if(pushFailure)throw new Error('Disconnected');files.set(a[4]!,readFileSync(a[3]!));}
    else if(a[2]==='shell'){
      if(a[3]==='mkdir'){}
      else if(a[3]==='readlink')stdout=a[5]!.replace('/sdcard',canonicalPrefix);
      else if(a[3]==='sha256sum'){const b=files.get(a[4]!);if(!b)throw new Error('missing');stdout=createHash('sha256').update(b).digest('hex')+'  '+a[4];}
      else if(a[3]==='mv'){const from=a[6]!,to=a[7]!;if(a[4]!=='-n'||a[5]!=='--'||!files.has(from))throw new Error('Invalid move');if(!files.has(to)){files.set(to,files.get(from)!);files.delete(from);}}
      else if(a[3]==='rm')files.delete(a[5]!);
      else if(a[3]==='sh'){const script=a[5]!,sumPath=script.match(/then sha256sum ([^ ;]+)/)?.[1],paths=[...script.matchAll(/readlink -f (\/sdcard\/[^ ')]+)/g)].map(m=>m[1]!);if(sumPath){if(canonicalPrefix!=='/storage/emulated/0')stdout='redirected';else{const b=files.get(sumPath);if(!b)throw Error('missing');stdout=createHash('sha256').update(b).digest('hex')+'  '+sumPath;}}else if(paths.length)stdout=paths.map(path=>path.replace('/sdcard',canonicalPrefix)).join('\n');else{const path=script.match(/\[ -e ([^ ]+) \]/)?.[1];if(!path)throw new Error('Unknown probe');stdout=files.has(path)?'exists':'missing';}}
      else throw new Error('Unexpected command '+a.slice(2).join(' '));
    }else throw new Error('Unexpected command');
    return {stdout,stderr:''};
  });
  return {root,video,pkg,adb,files,calls,target:{channelId:'channel-01',serial:'REDMI01',accountId:'account-01'},state:join(root,'usb-state'),setCanonical(prefix:string){canonicalPrefix=prefix;},failPush(){pushFailure=true;},close(){if(!root.startsWith(join(tmpdir(),'sniper-android-')))throw Error('Unsafe fixture cleanup');rmSync(root,{recursive:true,force:true});}};
}
