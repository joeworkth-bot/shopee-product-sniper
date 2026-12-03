import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync,mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {contentFixture,fixturePng} from './content-fixtures.js';
import {startDaily} from '../src/content/daily.js';
import {buildPackage,digest,publishPackage,readCoverAsset,registerVideo,saveImage} from '../src/content/media.js';
import {libraryManifest,videoLibrary,videoLibraryDiagnostics} from '../src/content/library.js';
import {expandMaiYamok,repairShopeeCaption,validateShopeeCaption} from '../src/content/shopee-caption.js';
import {LibraryClear} from '../src/content/library-clear.js';
import {AndroidQueue} from '../src/android/queue.js';

test('Shopee caption counts NFC code points and validates Thai tags, emoji, mai yamok and category',()=>{
 const tags=' #ของฮิตแอปส้ม #ShopeeFashion #รองเท้า #สีขาว';
 const caption='รา'.repeat(42)+'é'+tags;
 const nfc=validateShopeeCaption(caption,true);
 assert.equal(nfc.valid,true);
 assert.deepEqual(validateShopeeCaption(caption.normalize('NFD'),true),nfc);
 assert.equal(validateShopeeCaption(caption,false).valid,false);
 for(const text of [caption.replace('รา','รๆ'),caption.replace('รา','🇹🇭'),caption.replace('รา','ร\n'),caption.replace('รา','www.shop.test ')])assert.equal(validateShopeeCaption(text,true).valid,false);
 assert.equal(validateShopeeCaption('ก'.repeat(119-tags.length)+tags,true).valid,false);
 assert.equal(validateShopeeCaption('ก'.repeat(150-tags.length)+tags,true).valid,true);
});

test('Shopee caption fallback is deterministic, omits banned tags and stays grounded in the title',()=>{
 const raw='สวยๆ 😍 https://test.invalid/product\n #ShopeeFashion #รองเท้า #รองเท้า';
 const title='รองเท้า สีขาว';
 const repaired=repairShopeeCaption(raw,title,false,'job-17');
 assert.equal(repairShopeeCaption(raw,title,false,'job-17'),repaired);
 assert.equal(validateShopeeCaption(repaired,false).valid,true);
 assert.match(repaired,/รองเท้า สีขาว/);
 assert.doesNotMatch(repaired,/ShopeeFashion|https:|ๆ|😍|\n/);

 const edgeCases:[string,string,boolean,string][]=[
  ['#a #b','A',false,'seed-short-ascii'],
  ['','',true,'seed-empty'],
  ['สวยมาก #x #y','MacBook Air M3',false,'seed-english-title'],
  ['เนื้อผ้านุ่มใส่สบาย '.repeat(20)+'#เสื้อเชิ้ต #แฟชั่นผู้หญิง','เสื้อเชิ้ตแขนยาวสีครีม '.repeat(8),true,'seed-long'],
  [('เสื้อสวยใส่ดี'.normalize('NFD'))+' #ShopeeFashion #กล่องเก็บของ','กล่องเก็บของอเนกประสงค์'.normalize('NFD'),false,'seed-nfd'],
 ];
 for(const [edgeRaw,edgeTitle,fashion,seed] of edgeCases){
  const out=repairShopeeCaption(edgeRaw,edgeTitle,fashion,seed);
  const checked=validateShopeeCaption(out,fashion);
  assert.equal(checked.valid,true,`${seed}: ${checked.error} (${checked.codePoints}) => ${out}`);
 }
 assert.equal(expandMaiYamok('ของดี ๆ ทั้งนั้น'),'ของดีดี ทั้งนั้น');
 assert.equal(expandMaiYamok('สีสวย ๆ'),'สีสวยสวย');
 assert.equal(expandMaiYamok('นุ่ม ๆ'),'นุ่มนุ่ม');
 assert.equal(expandMaiYamok('สวยๆงามๆ'),'สวยสวยงามงาม');

 // Over-budget Thai prose trims on a clean Thai word boundary without dangling leading vowels
 const overBudget='รองเท้าผ้าใบสีครีมทรงสวยใส่เดินทำงานสบายตลอดวันแมตช์กางเกงยีนส์หรือกระโปรงได้ทุกลุคงานตัดเย็บเนี๊ยบพื้นนุ่มรับน้ำหนักดีมากเช็กไซซ์ก่อนหมด #ShopeeFashion #ShopeeVideoTH #รองเท้าผ้าใบ #แต่งตัว';
 const trimmed=repairShopeeCaption(overBudget,'รองเท้าผ้าใบสีครีม',true,'word-boundary-1');
 assert.equal(validateShopeeCaption(trimmed,true).valid,true,trimmed);
 const bodyBeforeTags=trimmed.slice(0,trimmed.indexOf(' #'));
 assert.doesNotMatch(bodyBeforeTags,/[\u0E40-\u0E44]$/u,`unexpected dangling leading vowel in: ${bodyBeforeTags}`);
 const segWords=[...new Intl.Segmenter('th',{granularity:'word'}).segment(overBudget.slice(0,overBudget.indexOf(' #')))].map(s=>s.segment);
 let prefixAcc='';
 const validWordPrefixes=new Set<string>();
 for(const seg of segWords){prefixAcc+=seg;validWordPrefixes.add(prefixAcc.trim());}
 assert.ok(validWordPrefixes.has(bodyBeforeTags),`expected clean word-boundary prefix, got: ${bodyBeforeTags}`);

 // Long unsegmented single-word token still falls back cleanly into 120-150 NFC
 const unsegmented='ก'.repeat(200)+' #ของฮิตแอปส้ม #ShopeeVideoTH #ของใช้ในบ้าน #รีวิวของดี';
 const unsegOut=repairShopeeCaption(unsegmented,'กล่องเก็บของ',false,'unseg-fallback');
 assert.equal(validateShopeeCaption(unsegOut,false).valid,true,unsegOut);

 // Unsegmented token where grapheme budget lands on a leading Thai vowel never leaves a dangling vowel
 const leadingVowelCut='ก'.repeat(77)+'เ'+'ข'.repeat(60)+' #ของฮิตแอปส้ม #ShopeeVideoTH #ของใช้ในบ้าน #รีวิวของดี';
 const leadingVowelOut=repairShopeeCaption(leadingVowelCut,'กล่องเก็บของ',false,'leading-vowel-cut');
 assert.equal(validateShopeeCaption(leadingVowelOut,false).valid,true,leadingVowelOut);
 assert.doesNotMatch(leadingVowelOut.slice(0,leadingVowelOut.indexOf(' #')),/[\u0E40-\u0E44]$/u,leadingVowelOut);

 // Mixed English-prefix + trailing-Thai body over budget preserves valid Thai body after repair
 const engPrefixThaiTail='New Arrival Ultra Comfort Cloud Cushion Daily Walking Sneaker Limited Edition For Everyday Wear รุ่นฮิต #ของปังดังในแอปส้ม #ShopeeFashion #รองเท้าผ้าใบแฟชั่น #รองเท้าใส่สบาย';
 const engRepaired=repairShopeeCaption(engPrefixThaiTail,'รองเท้าผ้าใบผู้หญิงใส่สบาย',true,'eng-prefix-thai-tail');
 const engChecked=validateShopeeCaption(engRepaired,true);
 assert.equal(engChecked.valid,true,`${engChecked.error} => ${engRepaired}`);
});

test('cover receipt, posting package and Library manifest preserve the same verified image',async()=>{
 const f=contentFixture();
 try{
  const presenter=await saveImage(f.root,f.store,fixturePng,'presenter');
  for(const {id,revision,updatedAt,...config} of f.store.channels())f.service.updateChannel(id,revision,{...config,presenterAssetId:presenter.id});
  const batch=startDaily(f.service,'cover-fixture',new Date().toISOString(),['1:1']);
  const job=f.service.getJob(batch.jobs[0]!.id);
  const mediaRoot=join(f.root,'assets');
  mkdirSync(mediaRoot,{recursive:true});
  const videoPath=join(mediaRoot,'video.mp4'),coverPath=join(mediaRoot,'provider.png');
  writeFileSync(videoPath,'registered fixture video');
  execFileSync('ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','color=size=90x160','-frames:v','1',coverPath],{windowsHide:true});
  const video=await registerVideo(f.root,f.store,videoPath,job.id);
  const cover=await readCoverAsset(f.root,coverPath,job.id,await digest(coverPath));
  const near916Path=join(mediaRoot,'provider-768x1365.png'),threeFourPath=join(mediaRoot,'provider-3x4.png');
  execFileSync('ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','color=size=768x1365','-frames:v','1',near916Path],{windowsHide:true});
  execFileSync('ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','color=size=180x240','-frames:v','1',threeFourPath],{windowsHide:true});
  assert.equal((await readCoverAsset(f.root,near916Path,job.id,await digest(near916Path))).role,'cover');
  await assert.rejects(readCoverAsset(f.root,threeFourPath,job.id,await digest(threeFourPath)),/vertical 9:16/);
  await assert.rejects(readCoverAsset(f.root,coverPath,job.id,'0'.repeat(64)),/hash conflict/);
  await assert.rejects(readCoverAsset(f.root,presenter.path,job.id,presenter.sha256),/vertical 9:16/);
  f.store.putAsset(cover);
  const caption=repairShopeeCaption('',job.product.title,true,42);
  job.state='NEEDS_REVIEW';
  job.videoAssetId=video.id;
  job.coverAssetId=cover.id;
  job.technical={technicalPass:true,duration:10,sha256:video.sha256};
  job.studio!.captionPolicy='shopee120-v1';
  job.studio!.archetype='FOOTWEAR';
  job.studio!.shopeeCoverRequired=true;
  job.studio!.caption={...job.studio!.caption,text:caption,status:'valid',characters:Array.from(caption).length};
  job.plan.caption=caption;
  await assert.rejects(buildPackage(f.root,job,video,batch.localDate),/Cover is not verified/);
  const pkg=await buildPackage(f.root,job,video,batch.localDate,undefined,'automatic',cover);
  assert.deepEqual(await buildPackage(f.root,job,video,batch.localDate,undefined,'automatic',cover),pkg);
  assert.deepEqual(pkg.cover,{file:'cover.png',sha256:cover.sha256});
  job.state='APPROVED';f.service.saveJob(job);f.store.putPackage(pkg);
  await publishPackage(f.root,pkg);
  const entry=videoLibrary(f.store,f.root,[job.id]).entries[0]!;
  assert.equal(entry.state,'APPROVED');
  assert.equal(entry.cover?.assetId,cover.id);
  assert.equal((await libraryManifest(f.store,f.root,job.id,entry.snapshotId)).cover?.sha256,cover.sha256);
  const packaged=join(f.root,'channels',job.channelId,batch.localDate,'ready',pkg.id,'cover.png');
  const coverBytes=readFileSync(packaged);
  writeFileSync(packaged,Buffer.alloc(coverBytes.length));
  await assert.rejects(publishPackage(f.root,pkg),/Package cover checksum/);
  await assert.rejects(libraryManifest(f.store,f.root,job.id,entry.snapshotId),/Package cover checksum/);
  rmSync(coverPath);
  assert.ok(videoLibraryDiagnostics(f.store,f.root,[job.id]).get(job.id)?.issues.includes('COVER_UNAVAILABLE'));
  writeFileSync(coverPath,coverBytes);
  writeFileSync(packaged,coverBytes);
  const peer=f.store.jobs(job.batchId).find(item=>item.id!==job.id)!;
  f.store.putAsset({...cover,id:'shared-cover-revision',jobId:peer.id});
  f.store.putJob({...peer,coverAssetId:'shared-cover-revision'});
  const clear=new LibraryClear(f.service,new AndroidQueue(f.store));
  const scope={jobId:job.id};
  const operation=clear.execute(scope,clear.preview(scope).token,'clear-cover-fixture');
  assert.deepEqual(operation.cleared,[job.id],JSON.stringify(operation.pending));
  assert.equal(existsSync(packaged),false);
  assert.equal(existsSync(coverPath),true);
 }finally{f.close();}
});
