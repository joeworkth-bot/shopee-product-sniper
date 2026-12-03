import type {AdbClient} from './adb.js';
export interface AndroidInspection {
  serial:string; inspectedAt:string; booted:boolean; model:string; marketName:string; android:string;
  sdk:number|null; shopee:{installed:boolean;version:string|null}; display:string;
  publicationReady:false; issues:string[];
}
export async function inspectAndroid(adb:AdbClient,serial:string):Promise<AndroidInspection>{
  await adb.requireUsb(serial);
  const prop=async(name:string)=>(await adb.forDevice(serial,['shell','getprop',name])).stdout.trim();
  const [boot,model,marketName,android,sdk,display,packages]=await Promise.all([
    prop('sys.boot_completed'),prop('ro.product.model'),prop('ro.product.marketname'),prop('ro.build.version.release'),prop('ro.build.version.sdk'),
    adb.forDevice(serial,['shell','wm','size']).then(r=>r.stdout.trim()),
    adb.forDevice(serial,['shell','dumpsys','package','com.shopee.th']).then(r=>r.stdout)
  ]);
  const version=packages.match(/^\s*versionName=(\S+)\s*$/m)?.[1]??null;
  const issues:string[]=[];if(boot!=='1')issues.push('Android has not completed boot');
  if(!/^\d+$/.test(sdk)||Number(sdk)<26)issues.push('Android SDK unsupported or unknown');
  if(!version)issues.push('Shopee Thailand application version unavailable');
  issues.push('Account binding, media picker and verified publication are not yet proven');
  return {serial,inspectedAt:new Date().toISOString(),booted:boot==='1',model,marketName,android,sdk:/^\d+$/.test(sdk)?Number(sdk):null,
    shopee:{installed:version!==null,version},display,publicationReady:false,issues};
}
