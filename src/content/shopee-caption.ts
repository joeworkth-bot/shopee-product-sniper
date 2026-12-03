import {createHash} from 'node:crypto';
import {FASHION_DISCOVERY_TAGS,UNIVERSAL_SHOPEE_DISCOVERY_TAGS} from './prompt-presets.js';

const tagPattern=/#[\p{L}\p{M}\p{N}_]+/gu;
const urlPattern=/(?:https?:\/\/|www\.)\S+/giu;
const emojiPattern=/(?:[#*0-9]\uFE0F?\u20E3|[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}])/gu;
const hiddenPattern=/[\u0000-\u0008\u000E-\u001F\u007F\u200B-\u200D\uFE0E\uFE0F]/gu;
const discoveryTags=new Set(FASHION_DISCOVERY_TAGS.map(tag=>tag.toLowerCase()));
const fashionTag='#shopeefashion';
const codePoints=(text:string)=>Array.from(text.normalize('NFC')).length;

export function expandMaiYamok(raw:string,joiner=''):string{
  const normalized=raw.normalize('NFC');
  if(!normalized.includes('ๆ'))return normalized;
  const repeatTail=(word:string)=>/^ของ([ก-๙]{2,6})$/u.exec(word)?.[1]??word;
  const segments=[...new Intl.Segmenter('th',{granularity:'word'}).segment(normalized)].map(s=>s.segment);
  const out:string[]=[];
  let lastThai='';
  for(const seg of segments){
    const attached=/^([ก-๙]+?)ๆ+$/u.exec(seg);
    if(attached){
      const word=attached[1]!,tail=repeatTail(word);
      out.push(word+joiner+tail);
      lastThai=tail;
      continue;
    }
    if(/^ๆ+$/u.test(seg)){
      if(lastThai){
        while(out.length&&/^\s+$/u.test(out[out.length-1]!))out.pop();
        out.push(joiner+repeatTail(lastThai));
      }
      continue;
    }
    const cleaned=seg.replace(/([ก-๙]+?)ๆ+/gu,(_,w:string)=>w+joiner+repeatTail(w)).replace(/ๆ+/gu,'');
    out.push(cleaned);
    if(/[ก-๙]/u.test(cleaned))lastThai=cleaned;
  }
  return out.join('');
}

export function validateShopeeCaption(caption:string,isFashion:boolean):{valid:boolean;codePoints:number;error?:string}{
  const normalized=caption.normalize('NFC');
  const length=codePoints(normalized);
  const tags=(normalized.match(tagPattern)??[]).map(tag=>tag.toLowerCase());
  const body=normalized.replace(tagPattern,'').trim();
  let error:string|undefined;
  if(length<120||length>150)error=`แคปชั่นต้องมี 120–150 ตัวอักษร NFC (ตอนนี้ ${length})`;
  else if(/[\r\n\u0085\u2028\u2029]/u.test(normalized)||normalized!==normalized.trim())error='แคปชั่นต้องอยู่ในบรรทัดเดียว';
  else if(normalized.match(urlPattern)||normalized.match(emojiPattern)||normalized.match(hiddenPattern)||normalized.includes('ๆ'))error='แคปชั่นต้องไม่มี URL อีโมจิ หรือไม้ยมก';
  else if(!/[ก-ฮ]/u.test(body))error='แคปชั่นต้องมีเนื้อหาภาษาไทย';
  else if(!isFashion&&tags.includes(fashionTag))error='สินค้านอกหมวดแฟชั่นใช้ #ShopeeFashion ไม่ได้';
  else if(tags.length<4||tags.length>5||new Set(tags).size!==tags.length||(normalized.match(/#/g)??[]).length!==tags.length||tags.filter(tag=>discoveryTags.has(tag)).length!==2)error='ใช้แท็กจากรายการ 2 แท็ก และแท็กสินค้า 2–3 แท็กโดยไม่ซ้ำกัน';
  return {valid:!error,codePoints:length,...(error?{error}:{})};
}

function cleanText(text:string):string{
  return expandMaiYamok(text,'').replace(urlPattern,' ').replace(emojiPattern,' ').replace(hiddenPattern,' ').replace(/ๆ/gu,'').replace(/#\s+(?=[\p{L}\p{M}\p{N}_])/gu,'#').replace(/\s+/gu,' ').trim();
}

function fitBody(body:string,budget:number,minLength=0):string{
  if(codePoints(body)<=budget)return body;
  const wordSegments=[...new Intl.Segmenter('th',{granularity:'word'}).segment(body)];
  const graphemeSeg=new Intl.Segmenter('th',{granularity:'grapheme'});
  const kept:string[]=[];
  let wordLen=0;
  for(const {segment} of wordSegments){
    const segLen=codePoints(segment);
    if(wordLen+segLen>budget)break;
    kept.push(segment);
    wordLen+=segLen;
  }
  while(kept.length>1){
    const tail=kept[kept.length-1]!.trim();
    if(!tail){
      wordLen-=codePoints(kept.pop()!);
      continue;
    }
    const tailGraphemes=[...graphemeSeg.segment(tail)].length;
    if(tailGraphemes===1&&wordLen-codePoints(kept[kept.length-1]!)>=Math.max(1,minLength)){
      wordLen-=codePoints(kept.pop()!);
      continue;
    }
    break;
  }
  const wordResult=kept.join('').trimEnd();
  if(codePoints(wordResult)>=Math.max(1,minLength))return wordResult;
  const keptClusters:string[]=[];
  let length=0;
  for(const {segment} of graphemeSeg.segment(body)){
    const segLen=codePoints(segment);
    if(length+segLen>budget)break;
    keptClusters.push(segment);
    length+=segLen;
  }
  while(keptClusters.length>1&&/^[\u0E40-\u0E44]$/u.test(keptClusters[keptClusters.length-1]!)){
    const popped=keptClusters.pop()!;
    length-=codePoints(popped);
  }
  return keptClusters.join('').trimEnd();
}

export function repairShopeeCaption(raw:string,productName:string,isFashion:boolean,seed:number|string):string{
  const caption=cleanText(raw);
  if(validateShopeeCaption(caption,isFashion).valid)return caption;

  const pool=isFashion?FASHION_DISCOVERY_TAGS:UNIVERSAL_SHOPEE_DISCOVERY_TAGS;
  const poolLower=new Set(pool.map(t=>t.toLowerCase()));
  const random=createHash('sha256').update(String(seed)).digest();
  const existingTags=caption.match(tagPattern)??[];
  const chosenDiscovery:string[]=[];
  const chosenLower=new Set<string>();
  for(const tag of existingTags){
    const lower=tag.toLowerCase();
    if(poolLower.has(lower)&&!chosenLower.has(lower)&&chosenDiscovery.length<2){
      const canonical=pool.find(p=>p.toLowerCase()===lower)!;
      chosenDiscovery.push(canonical);
      chosenLower.add(lower);
    }
  }
  const first=random[0]!%pool.length;
  const second=(first+1+random[1]!%(pool.length-1))%pool.length;
  for(const candidateTag of [pool[first]!,pool[second]!,...pool]){
    if(chosenDiscovery.length>=2)break;
    const lower=candidateTag.toLowerCase();
    if(!chosenLower.has(lower)){
      chosenDiscovery.push(candidateTag);
      chosenLower.add(lower);
    }
  }

  const productTags=new Map<string,string>();
  const title=cleanText(productName).replace(/#/gu,' ').replace(/\s+/gu,' ').trim();
  const titleTags=(title.match(/[\p{L}\p{M}][\p{L}\p{M}\p{N}_]{1,20}/gu)??[]).filter(word=>/[ก-ฮ]/u.test(word)).map(word=>'#'+word);
  for(const tag of [...existingTags,...titleTags,'#รีวิวสินค้า','#รายละเอียดสินค้า','#ป้ายยาของดี']){
    const key=tag.toLowerCase();
    if(!discoveryTags.has(key)&&key!==fashionTag&&codePoints(tag)<=22&&!productTags.has(key))productTags.set(key,tag);
  }
  const prodList=[...productTags.values()];
  const tags=[...chosenDiscovery,...prodList.slice(0,2)].join(' ');
  const body=caption.replace(tagPattern,' ').replace(/#/gu,' ').replace(/\s+/gu,' ').trim();
  const tagLength=codePoints(tags);
  const minBody=Math.max(1,120-tagLength-1);
  const budget=150-tagLength-1;
  const subject=fitBody(title,32,8)||'สินค้าชิ้นนี้';
  const shortTail='เช็กสีไซซ์และดีเทลจริงในหน้าสินค้าได้เลย';
  const fallback=`ชวนดูรายละเอียดของ ${subject} จากภาพสินค้าจริงก่อนตัดสินใจเลือกซื้อ สามารถเช็กทรง สี และข้อมูลเพิ่มเติมได้ในหน้าสินค้า`;
  const base=/[ก-ฮ]/u.test(body)?body:'';
  let candidate=base;
  if(codePoints(base)<minBody){
    if(codePoints(base)>=45&&codePoints(`${base} ${shortTail}`)>=minBody){
      candidate=`${base} ${shortTail}`;
    }else{
      candidate=base?`${base} ${fallback}`:fallback;
    }
  }
  let repaired=fitBody(candidate,budget,minBody);
  let out=`${repaired} ${tags}`.trim().normalize('NFC');
  if(!validateShopeeCaption(out,isFashion).valid){
    repaired=fitBody(fallback,budget,minBody);
    out=`${repaired} ${tags}`.trim().normalize('NFC');
  }
  return out;
}
