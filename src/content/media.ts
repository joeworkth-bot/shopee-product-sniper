import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync, lstatSync, realpathSync } from 'node:fs';
import { mkdir, writeFile, readFile, copyFile, rename, stat, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Asset, ContentJob, ContentPackage } from './contracts.js';
import type { ContentStore } from './database.js';
import { validateCompiled } from './compiler.js';
import { characterCount } from './social.js';
import { CAPTION_TAG_POOL } from './round-one-plan.js';
import { configFor, executionBlock, providerCapabilities } from './creative-config.js';
import { validateShopeeCaption } from './shopee-caption.js';

const execute = promisify(execFile);
export function contained(root: string, file: string): string {
  const base = realpathSync(root); const full = resolve(file); const rel = relative(base,full);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('Path outside content root');
  let parent = base;
  for (const part of rel.split(/[\\/]/)) { parent = join(parent,part); if (existsSync(parent) && lstatSync(parent).isSymbolicLink()) throw new Error('Linked content path rejected'); }
  return full;
}
export async function digest(file: string): Promise<string> { const hash=createHash('sha256'); for await (const chunk of createReadStream(file)) hash.update(chunk); return hash.digest('hex'); }
export function imageFormat(bytes: Buffer): {mime:string;extension:string} {
  if (bytes.length<12 || bytes.length>12*1024*1024) throw new Error('Image size must be 12 bytes–12 MB');
  if (bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return {mime:'image/png',extension:'.png'};
  if (bytes[0]===255 && bytes[1]===216 && bytes[2]===255) return {mime:'image/jpeg',extension:'.jpg'};
  if (bytes.toString('ascii',0,4)==='RIFF' && bytes.toString('ascii',8,12)==='WEBP') return {mime:'image/webp',extension:'.webp'};
  throw new Error('Use PNG, JPEG or WebP');
}
export async function saveImage(root: string, store: ContentStore, bytes: Buffer, role: Asset['role'], jobId: string | null = null, sourceUrl?: string): Promise<Asset> {
  const format=imageFormat(bytes), id=randomUUID(), path=contained(root,join(root,'assets',id+format.extension));
  await mkdir(join(root,'assets'),{recursive:true}); await writeFile(path,bytes,{flag:'wx'});
  const asset:Asset={id,role,path,mime:format.mime,sha256:createHash('sha256').update(bytes).digest('hex'),bytes:bytes.length,jobId,...(sourceUrl?{sourceUrl}:{})}; store.putAsset(asset); return asset;
}
export async function readCoverAsset(root:string,file:string,jobId:string,expectedSha:string):Promise<Asset>{
  const path=contained(root,file),info=await stat(path);
  if(!info.isFile()||info.size>12*1024*1024)throw Error('Cover must be a PNG or JPEG file up to 12 MB');
  const bytes=await readFile(path),sha256=createHash('sha256').update(bytes).digest('hex');
  if(sha256!==expectedSha)throw Error('Cover receipt hash conflict');
  let mime:string;
  try{({mime}=imageFormat(bytes));}
  catch{throw Error('Invalid cover image signature');}
  if(mime!=='image/png'&&mime!=='image/jpeg')throw Error('Cover must be PNG or JPEG');
  const {stdout,stderr}=await execute('ffprobe',['-v','error','-select_streams','v:0','-show_entries','stream=width,height','-of','json',path],{windowsHide:true,timeout:60000,maxBuffer:1024*1024}).catch((error:NodeJS.ErrnoException)=>{
    if(Number(error.code)===1)throw Error('Invalid cover image file');
    throw error;
  });
  if(stderr.trim())throw Error('Invalid cover image file');
  const {width,height}=(JSON.parse(stdout) as {streams:{width:number;height:number}[]}).streams[0]??{};
  if(!width||!height||width<90||height<160||Math.abs(width/height/(9/16)-1)>0.03)throw Error('Cover must have a vertical 9:16 aspect ratio');
  const decoded=await execute('ffmpeg',['-nostdin','-v','error','-xerror','-i',path,'-frames:v','1','-f','null','-'],{windowsHide:true,timeout:30000,maxBuffer:4*1024*1024}).catch(()=>null);
  if(!decoded||decoded.stderr.trim())throw Error('Invalid cover image file');
  return {id:randomUUID(),role:'cover',path,mime,sha256,bytes:bytes.length,jobId};
}

/** Prepend the verified cover onto t=0.00..0.15s without altering clip duration or audio stream. */
export async function embedCoverIntoVideo(rawVideoPath:string,coverPath:string,outPath:string):Promise<void>{
  const {stdout}=await execute('ffprobe',['-v','error','-select_streams','v:0','-show_entries','stream=width,height','-of','json',rawVideoPath],{windowsHide:true,timeout:60000,maxBuffer:1024*1024});
  const stream=(JSON.parse(stdout) as {streams:{width?:number;height?:number}[]}).streams[0];
  const width=stream?.width,height=stream?.height;
  if(!width||!height||width<=0||height<=0)throw new Error('Invalid raw video dimensions');
  const temp=`${outPath}.${process.pid}.partial.mp4`;
  await unlink(temp).catch(()=>{});
  const filter=`[1:v]scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1[cov];[0:v]setsar=1[base];[base][cov]overlay=0:0:enable='between(t,0,0.15)':eof_action=pass,format=yuv420p[v]`;
  try{
    await execute('ffmpeg',[
      '-y','-nostdin','-v','error',
      '-i',rawVideoPath,
      '-loop','1','-t','0.25','-i',coverPath,
      '-filter_complex',filter,
      '-map','[v]','-map','0:a?',
      '-c:v','libx264','-preset','veryfast','-crf','18',
      '-pix_fmt','yuv420p','-force_key_frames','0,0.16',
      '-c:a','copy','-movflags','+faststart',temp,
    ],{windowsHide:true,timeout:90000,maxBuffer:4*1024*1024});
    await rename(temp,outPath);
  }catch(error){
    await unlink(temp).catch(()=>{});
    throw error;
  }
}

export interface ShopeeVideoPostOptions {
  rawVideoPath: string;
  outPath: string;
  coverPath?: string | null | undefined;
  paceFactor?: number | undefined;
}

/**
 * Pure FFmpeg cover baking (0.00-0.15s) + synced voice_pace_polish (1.05x / 1.08x)
 * clamped inside verifyVideo's strict 8.0-12.0s window, with zero post-production UI plates.
 */
export async function processShopeeVideoPost(options: ShopeeVideoPostOptions): Promise<void> {
  const { rawVideoPath, outPath, coverPath } = options;
  const requestedPace = options.paceFactor ?? 1;
  const { stdout } = await execute(
    'ffprobe',
    ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', rawVideoPath],
    { windowsHide: true, timeout: 60000, maxBuffer: 1024 * 1024 },
  );
  const info = JSON.parse(stdout) as {
    streams?: Array<{
      codec_type?: string;
      width?: number;
      height?: number;
      duration?: string;
      r_frame_rate?: string;
      disposition?: { attached_pic?: number };
    }>;
    format?: { duration?: string };
  };
  const vStream = info.streams?.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const hasAudio = !!info.streams?.some((s) => s.codec_type === 'audio');
  const width = vStream?.width ?? 0;
  const height = vStream?.height ?? 0;
  if (width <= 0 || height <= 0) throw new Error('Invalid raw video dimensions');
  const rawDuration = Number(vStream?.duration ?? info.format?.duration ?? 10);
  const effectivePace =
    requestedPace > 1.001 && Number.isFinite(rawDuration) && rawDuration > 8.45
      ? Math.max(1, Math.min(requestedPace, rawDuration / 8.35))
      : 1;

  if (effectivePace <= 1.001) {
    if (coverPath) {
      await embedCoverIntoVideo(rawVideoPath, coverPath, outPath);
    } else if (resolve(rawVideoPath) !== resolve(outPath)) {
      await copyFile(rawVideoPath, outPath);
    }
    return;
  }

  let fps = 30;
  if (vStream?.r_frame_rate && /^\d+\/\d+$/.test(vStream.r_frame_rate)) {
    const [num, den] = vStream.r_frame_rate.split('/').map(Number);
    if (num && den && den > 0) {
      const parsed = num / den;
      if (Number.isFinite(parsed) && parsed >= 15 && parsed <= 60) fps = Math.round(parsed);
    }
  }
  const targetFps = Math.max(24, Math.min(60, fps));
  const paceStr = effectivePace.toFixed(4);
  const temp = `${outPath}.${process.pid}.partial.mp4`;
  await unlink(temp).catch(() => {});

  const filterParts: string[] = [];
  const inputArgs: string[] = ['-i', rawVideoPath];
  if (coverPath) {
    inputArgs.push('-loop', '1', '-t', '0.30', '-i', coverPath);
    filterParts.push(
      `[0:v]setpts=PTS/${paceStr},fps=${targetFps},setsar=1[base]`,
      `[1:v]scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1[cov]`,
      `[base][cov]overlay=0:0:enable='between(t,0,0.15)':eof_action=pass,format=yuv420p[vout]`,
    );
  } else {
    filterParts.push(`[0:v]setpts=PTS/${paceStr},fps=${targetFps},setsar=1,format=yuv420p[vout]`);
  }
  if (hasAudio) {
    filterParts.push(`[0:a:0]atempo=${paceStr}[aout]`);
  }

  const ffArgs: string[] = [
    '-y', '-nostdin', '-v', 'error',
    ...inputArgs,
    '-filter_complex', filterParts.join(';'),
    '-map', '[vout]',
  ];
  if (hasAudio) {
    ffArgs.push('-map', '[aout]', '-c:a', 'aac', '-b:a', '128k');
  } else {
    ffArgs.push('-an');
  }
  ffArgs.push(
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-crf', '18',
    '-pix_fmt', 'yuv420p',
    ...(coverPath ? ['-force_key_frames', '0,0.16'] : ['-force_key_frames', '0']),
    '-movflags', '+faststart',
    temp,
  );

  try {
    await execute('ffmpeg', ffArgs, { windowsHide: true, timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
    await rename(temp, outPath);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}

function sameCover(a:ContentPackage['cover'],b:ContentPackage['cover']):boolean{
  return a?.file===b?.file&&a?.sha256===b?.sha256;
}

async function verifyPackageCover(root:string,dir:string,cover:ContentPackage['cover']):Promise<void>{
  if(!cover)return;
  if(!['cover.png','cover.jpg'].includes(cover.file)||await digest(contained(root,join(dir,cover.file)))!==cover.sha256)throw Error('Package cover checksum conflict');
}
export function originalProductImageUrl(url:string):string {
  const target=new URL(url);
  if (target.protocol!=='https:' || target.username || target.password || target.port || !/(^|\.)(shopee\.(co\.th|com|sg)|susercontent\.com|shopeemobile\.com)$/.test(target.hostname)) throw new Error('Unsupported product image host; upload original image');
  // Shopee's grid URL points at a resized derivative of the same file ID.
  // Request that file's original bytes; never synthesize a larger derivative.
  if (/(^|\.)(susercontent\.com|shopeemobile\.com)$/.test(target.hostname)) target.pathname=target.pathname.replace(/^(\/file\/[A-Za-z0-9_-]+)@resize_[^/]+$/,'$1');
  return target.href;
}
export async function fetchProductImage(url: string, allowTransientRetry=false): Promise<Buffer> {
  let target=new URL(originalProductImageUrl(url));
  let networkRetries=0;
  for (let attempt=0;attempt<4;attempt++) {
    if (target.protocol!=='https:' || target.username || target.password || target.port || !/(^|\.)(shopee\.(co\.th|com|sg)|susercontent\.com|shopeemobile\.com)$/.test(target.hostname)) throw new Error('Unsupported product image host; upload original image');
    let response:Response;
    try{response=await fetch(target,{redirect:'manual',signal:AbortSignal.timeout(30000)});}
    catch(error){
      const e=error as {name?:string;message?:string;cause?:{code?:string}};
      const transient=e.name==='TimeoutError'||e.name==='TypeError'&&e.message==='fetch failed'&&['ECONNRESET','ETIMEDOUT','EAI_AGAIN','UND_ERR_SOCKET','UND_ERR_CONNECT_TIMEOUT'].includes(e.cause?.code??'');
      if(!allowTransientRetry||!transient||networkRetries>=1)throw error;
      networkRetries++;await new Promise(resolve=>setTimeout(resolve,500));
      try{response=await fetch(target,{redirect:'manual',signal:AbortSignal.timeout(30000)});}catch(retryError){throw retryError;}
    }
    if ([301,302,303,307,308].includes(response.status)) {const location=response.headers.get('location');if(!location)throw new Error('Product image redirect missing');target=new URL(originalProductImageUrl(new URL(location,target).href));continue;}
    if (!response.ok || !response.body) throw new Error('ภาพสินค้าต้นฉบับดาวน์โหลดไม่ได้ กรุณาแก้ข้อมูลรูปก่อนผลิต');
    const chunks:Uint8Array[]=[];let size=0;
    const reader=response.body.getReader();
    try {while(true){const result=await reader.read();if(result.done)break;const chunk=result.value;size+=chunk.length;if(size>12*1024*1024)throw new Error('Product image too large');chunks.push(chunk);}}finally{await reader.cancel();}
    const bytes=Buffer.concat(chunks);imageFormat(bytes);return bytes;
  }
  throw new Error('Product image redirects exceeded');
}
export async function verifyVideo(file: string, seconds: number, requireAudio: boolean, strictNative=false): Promise<Record<string,unknown>> {
  let stdout: string;
  try { ({stdout}=await execute('ffprobe',['-v','error','-show_format','-show_streams','-of','json',file],{windowsHide:true,timeout:60000,maxBuffer:1024*1024})); }
  catch(error) {
    const failure=error as {code?:number|string;killed?:boolean;signal?:string;stderr?:string};
    if(failure.code!==1 || failure.killed || failure.signal || !/moov atom not found|Invalid data found when processing input/i.test(failure.stderr??'')) throw error;
    return {technicalPass:false,errors:['invalid-video-container'],sha256:await digest(file),contentReview:'NOT_EVALUATED'};
  }
  const info=JSON.parse(stdout) as {streams:Array<{codec_type:string;codec_name:string;duration?:string;width?:number;height?:number;nb_frames?:string;r_frame_rate?:string;disposition?:{attached_pic?:number}}>;format:{duration?:string}};
  const video=info.streams.find(s=>s.codec_type==='video' && !s.disposition?.attached_pic), audio=info.streams.filter(s=>s.codec_type==='audio');
  const duration=Number(video?.duration ?? info.format.duration),errors:string[]=[];
  if (!video || video.nb_frames==='1') errors.push('missing-motion-video');
  if (!Number.isFinite(duration) || duration<=0) errors.push('invalid-duration');
  const warnings=Number.isFinite(duration)&&(duration<8||duration>12)?['duration-outside-8-12-seconds']:[];
  if(strictNative&&warnings.length)errors.push('duration-outside-8-12-seconds');
  if (!video?.width || !video.height || Math.abs(video.width/video.height/(9/16)-1)>0.01) errors.push('aspect-mismatch');
  if (requireAudio && !audio.length) errors.push('missing-audio');
  try {const decoded=await execute('ffmpeg',['-nostdin','-v','error','-xerror','-i',file,'-map','0:v:0','-map','0:a?','-f','null','-'],{windowsHide:true,timeout:120000,maxBuffer:1024*1024});if(decoded.stderr.trim()) errors.push('decode-failed');} catch {errors.push('decode-failed');}
  if(strictNative&&requireAudio&&audio.length){
    try{const checked=await execute('ffmpeg',['-nostdin','-v','info','-i',file,'-map','0:a:0','-af','volumedetect','-f','null','-'],{windowsHide:true,timeout:120000,maxBuffer:1024*1024});const samples=Number([...checked.stderr.matchAll(/n_samples:\s*(\d+)/gu)].at(-1)?.[1]??0),mean=[...checked.stderr.matchAll(/mean_volume:\s*(-?inf|-?\d+(?:\.\d+)?)\s*dB/giu)].at(-1)?.[1];if(!samples||!mean||mean.toLowerCase()==='-inf'||Number(mean)<=-90)errors.push('audio-empty');}catch{errors.push('audio-empty');}
  }
  return {technicalPass:errors.length===0,errors,warnings,duration,width:video?.width,height:video?.height,videoCodec:video?.codec_name,audioStreams:audio.length,sha256:await digest(file),contentReview:'NOT_EVALUATED'};
}

export function verifyCaptionStrict(caption:string):{valid:boolean;codePoints:number;error?:string}{
  const clean=caption.normalize('NFC').replace(/\r\n|\n|\r/g,' ').replace(/\s+/g,' ').trim();
  const codePoints=Array.from(clean).length;
  if(clean.length!==codePoints)return{valid:false,codePoints,error:'caption: NFC ไม่เสถียร'};
  if(codePoints<120||codePoints>150)return{valid:false,codePoints,error:`caption: ยาว ${codePoints} ตัวอักษร NFC (ต้อง 120–150)`};
  if(/https?:\/\/|www\./iu.test(clean))return{valid:false,codePoints,error:'caption: มี URL'};
  if(/[\p{Extended_Pictographic}\u200B-\u200D\uFE0F]/u.test(clean))return{valid:false,codePoints,error:'caption: มีอีโมจิหรือตัวอักษรแอบแฝง'};
  if(/ๆ/u.test(clean))return{valid:false,codePoints,error:'caption: มีไม้ยมกๆ'};
  const tags=clean.match(/#[\p{L}\p{M}\p{N}_]+/gu)??[];
  const pool=CAPTION_TAG_POOL.map(p=>p.toLowerCase());
  const poolCount=tags.filter(t=>pool.includes(t.toLowerCase())).length;
  if(tags.length<4||tags.length>5)return{valid:false,codePoints,error:`caption: มีแฮชแท็ก ${tags.length} แท็ก (ต้องการ 4–5)`};
  if(new Set(tags.map(t=>t.toLowerCase())).size!==tags.length)return{valid:false,codePoints,error:'caption: มีแฮชแท็กซ้ำกัน'};
  if(poolCount!==2)return{valid:false,codePoints,error:`caption: มี Pool Tags ${poolCount} แท็ก (ต้องการพอดี 2 แท็ก จาก ${CAPTION_TAG_POOL.join(', ')})`};
  if(tags.length-poolCount<2||tags.length-poolCount>3)return{valid:false,codePoints,error:`caption: มีแท็กสินค้า ${tags.length-poolCount} แท็ก (ต้องการ 2–3 แท็ก)`};
  return{valid:true,codePoints};
}
export function nativeVideoFailure(technical:Record<string,unknown>|null):string {
  const errors=Array.isArray(technical?.errors)?technical.errors:[];
  const codes:string[]=[];
  if(errors.some(e=>['invalid-video-container','missing-motion-video','decode-failed'].includes(e)))codes.push('VIDEO_DECODE_FAIL');
  if(errors.includes('aspect-mismatch'))codes.push('ASPECT_MISMATCH');
  if(errors.some(e=>['missing-audio','audio-empty'].includes(e)))codes.push('AUDIO_MISSING');
  if(errors.some(e=>['invalid-duration','duration-outside-8-12-seconds'].includes(e)))codes.push('DURATION_MISMATCH');
  return codes.length?codes.join(', '):'VIDEO_VERIFICATION_FAILED';
}
export async function buildPackage(root: string, job: ContentJob, video: Asset, localDate: string, lineage?:ContentPackage['lineage'], releaseKind:ContentPackage['release']['kind']='human', cover?:Asset): Promise<ContentPackage> {
  if(job.plan.creative||job.plan.promptBundle)validateCompiled(job.plan,job.product,job.channel);
  if(job.studio?.captionPolicy==='shopee120-v1'){
    const capCheck=validateShopeeCaption(job.plan.caption,['FOOTWEAR','APPAREL','BAGS_ACCESSORIES'].includes(job.studio.archetype??''));
    if(!capCheck.valid)throw new Error('แคปชั่นไม่ผ่านเกณฑ์ 120–150 ตัวอักษร: '+capCheck.error);
  }else if(characterCount(job.plan.caption)>150)throw new Error('Social copy exceeds 150 characters');
  const block=executionBlock(providerCapabilities(configFor(job.channel).provider),job.channel.duration);if(block)throw new Error(block);
  if(job.state!=='NEEDS_REVIEW' || job.technical?.technicalPass!==true || video.jobId!==job.id || await digest(video.path)!==video.sha256) throw new Error('Video is not verified for this job');
  const id=job.id,ready=contained(root,join(root,'channels',job.channelId,localDate,'staging'));
  const target=contained(root,join(ready,id));
  let coverEntry:ContentPackage['cover'];
  if(job.studio?.shopeeCoverRequired||job.coverAssetId||cover){
    if(!cover||cover.id!==job.coverAssetId||cover.role!=='cover'||cover.jobId!==job.id||!['image/png','image/jpeg'].includes(cover.mime))throw Error('Cover is not verified for this job');
    if(await digest(contained(root,cover.path))!==cover.sha256)throw Error('Cover checksum changed');
    coverEntry={file:cover.mime==='image/png'?'cover.png':'cover.jpg',sha256:cover.sha256};
  }
  const pkg:ContentPackage={schemaVersion:1,id,jobId:job.id,batchId:job.batchId,channelId:job.channelId,revision:job.revision,localDate,platform:'shopee_video',...(lineage?{lineage}:{}),
    publicationKey:`${localDate}:${job.channelId}:${job.product.shopId}:${job.product.itemId}`,
    video:{file:'video.mp4',sha256:video.sha256,duration:Number(job.technical.duration)},...(coverEntry?{cover:coverEntry}:{}),
    product:{shopId:job.product.shopId,itemId:job.product.itemId,title:job.product.title,url:job.product.productUrl},caption:job.plan.caption,
    release:{kind:releaseKind,at:new Date().toISOString()},target:{deviceId:job.channel.deviceId,accountId:job.channel.publishingAccountId},status:'READY'};
  if(existsSync(join(target,'package.json'))) {const previous=JSON.parse(await readFile(join(target,'package.json'),'utf8')) as ContentPackage;
    if(previous.release.kind!==releaseKind || previous.jobId!==job.id || previous.caption!==job.plan.caption || previous.revision!==job.revision || previous.video.sha256!==video.sha256 || !sameCover(previous.cover,pkg.cover) || await digest(join(target,'video.mp4'))!==video.sha256) throw new Error('Existing package conflict');
    await verifyPackageCover(root,target,pkg.cover);return previous;}
  await mkdir(ready,{recursive:true});const temp=contained(root,join(ready,`.partial-${id}-${randomUUID()}`));await mkdir(temp);
  await copyFile(video.path,join(temp,'video.mp4'));
  if(await digest(join(temp,'video.mp4'))!==video.sha256) throw new Error('Package copy mismatch');
  if(cover&&pkg.cover){await copyFile(contained(root,cover.path),join(temp,pkg.cover.file));await verifyPackageCover(root,temp,pkg.cover);}
  await writeFile(join(temp,'caption.txt'),pkg.caption,'utf8');await writeFile(join(temp,'product.json'),JSON.stringify(pkg.product,null,2));
  await writeFile(join(temp,'package.json'),JSON.stringify(pkg,null,2));await rename(temp,target);return pkg;
}
export async function publishPackage(root:string,pkg:ContentPackage):Promise<void>{
  const base=join(root,'channels',pkg.channelId,pkg.localDate),target=contained(root,join(base,'ready',pkg.id)),staged=contained(root,join(base,'staging',pkg.id));
  if(pkg.status!=='READY')throw new Error('Package has been superseded');
  const source=existsSync(target)?target:staged;
  const manifest=JSON.parse(await readFile(join(source,'package.json'),'utf8')) as ContentPackage;
  if(manifest.jobId!==pkg.jobId || manifest.caption!==pkg.caption || manifest.revision!==pkg.revision || manifest.video.sha256!==pkg.video.sha256 || !sameCover(manifest.cover,pkg.cover) || await digest(join(source,'video.mp4'))!==pkg.video.sha256)throw new Error('Package identity conflict');
  await verifyPackageCover(root,source,pkg.cover);
  if(source!==target){await mkdir(join(base,'ready'),{recursive:true});await rename(source,target);}
}
export async function registerVideo(root: string, store: ContentStore, file: string, jobId: string): Promise<Asset> {
  contained(root,file);const info=await stat(file);if(!info.isFile())throw new Error('Missing video file');
  const a:Asset={id:randomUUID(),path:file,role:'video',mime:'video/mp4',bytes:info.size,sha256:await digest(file),jobId};store.putAsset(a);return a;
}
