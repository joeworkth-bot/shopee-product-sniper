import {lookup} from 'node:dns/promises';
import {request} from 'node:https';
import {isIP} from 'node:net';
import {storeUrl} from '../contracts.js';

export class StoreLinkError extends Error {constructor(readonly code:string){super(code);}}
export interface ShopLink {url:string;shopId:string|null}
export function extractStoreLinks(input:string):string[]{
 const matches=input.match(/(?:https?:\/\/|shopee:\/\/|intent:\/\/|(?:www\.)?(?:shopee\.co\.th|s\.shopee\.co\.th|(?:th\.)?shp\.ee|shope\.ee)\/)[^\s<>"“”]+/gi)??[];
 return [...new Set(matches.map(s=>s.replace(/[),\]}.!，。]+$/,'')))];
}
export function publicAddress(address:string):boolean{
 if(isIP(address)===4){const parts=address.split('.').map(Number),a=parts[0]!,b=parts[1]!;return !(a===0||a===10||a===127||a>=224||a===169&&b===254||a===172&&b>=16&&b<=31||a===192&&[0,168].includes(b)||a===100&&b>=64&&b<=127||a===198&&[18,19,51].includes(b)||a===203&&b===0);}
 if(isIP(address)===6){const value=address.toLowerCase();return /^[23][0-9a-f]{3}:/.test(value)&&!value.startsWith('2001:db8:');}return false;
}
function webUrl(value:string):URL{
 let s=value;if(/^intent:\/\//i.test(s)){const fallback=/S\.browser_fallback_url=([^;]+)/.exec(s)?.[1];if(fallback)s=decodeURIComponent(fallback);else if(/;scheme=shopee;/.test(s))s=s.split('#Intent')[0]!.replace(/^intent:/i,'shopee:');else throw new StoreLinkError('unsupported-link');}
 if(/^shopee:\/\//i.test(s)){const u=new URL(s),nested=u.searchParams.get('url')??u.searchParams.get('web_url');if(nested)return webUrl(nested);const id=u.searchParams.get('shopid')??u.searchParams.get('shop_id')??(/^(shop|product)$/i.test(u.hostname)?u.pathname.match(/^\/(\d+)(?:\/\d+)?\/?$/)?.[1]:null);if(id&&/^[1-9]\d*$/.test(id))return new URL('https://shopee.co.th/shop/'+id);throw new StoreLinkError('unsupported-link');}
 if(!/^https?:\/\//i.test(s))s='https://'+s;
 let u:URL;try{u=new URL(s);}catch{throw new StoreLinkError('invalid-link');}
 if(!['http:','https:'].includes(u.protocol)||u.username||u.password||u.port||!u.hostname||isIP(u.hostname.replace(/^\[|\]$/g,'')))throw new StoreLinkError('unsafe-link');
 u.protocol='https:';return u;
}
export function canonicalShop(value:string):ShopLink|null{
 const u=webUrl(value);if(!['shopee.co.th','www.shopee.co.th','m.shopee.co.th'].includes(u.hostname))return null;
 u.hostname='shopee.co.th';const numeric=/^\/(?:shop\/(\d+)|product\/(\d+)\/\d+)\/?$/.exec(u.pathname);const item=/[-.]i\.(\d+)\.\d+(?:\/)?$/.exec(u.pathname);const id=numeric?.[1]??numeric?.[2]??item?.[1]??u.searchParams.get('shopid')??u.searchParams.get('shop_id');
 if(id&&/^[1-9]\d*$/.test(id))return {url:storeUrl('https://shopee.co.th/shop/'+id),shopId:id};
 try{return {url:storeUrl(u.toString()),shopId:null};}catch{return null;}
}
export interface RedirectReply {status:number;location?:string;body?:string}
export type LinkFetcher=(url:URL,signal:AbortSignal)=>Promise<RedirectReply>;
function untilAbort<T>(work:Promise<T>,signal:AbortSignal):Promise<T>{return new Promise((resolve,reject)=>{const abort=()=>reject(new StoreLinkError('link-timeout'));if(signal.aborted){abort();return;}signal.addEventListener('abort',abort,{once:true});work.then(resolve,reject).finally(()=>signal.removeEventListener('abort',abort));});}
export const fetchPublicLink:LinkFetcher=async(url,signal)=>{
 const addresses=await untilAbort(lookup(url.hostname,{all:true}),signal);if(signal.aborted)throw new StoreLinkError('link-timeout');if(!addresses.length||addresses.some(a=>!publicAddress(a.address)))throw new StoreLinkError('unsafe-link');
 const pinned=addresses[0]!;
 return new Promise((resolve,reject)=>{
  const req=request(url,{method:'GET',signal,family:pinned.family,headers:{'user-agent':'ShopeeSniperV2-LinkResolver/1.0','accept':'text/html'},lookup:(_host,_options,cb)=>cb(null,pinned.address,pinned.family)},res=>{
   const status=res.statusCode??0,location=res.headers.location;let body='',size=0;res.on('data',(chunk:Buffer)=>{size+=chunk.length;if(size>262144){req.destroy(new StoreLinkError('link-too-large'));return;}body+=chunk.toString('utf8');});
   res.on('end',()=>resolve({status,...(location?{location}:{}),body}));res.on('error',reject);
  });req.setTimeout(5000,()=>req.destroy(new StoreLinkError('link-timeout')));req.on('error',reject);req.end();
 });
};
export async function resolveStoreLink(input:string,fetcher:LinkFetcher=fetchPublicLink,caller:AbortSignal=new AbortController().signal,deadlineMs=20000):Promise<ShopLink>{
 const deadline=new AbortController(),timer=setTimeout(()=>deadline.abort(),deadlineMs),signal=AbortSignal.any([caller,deadline.signal]);
 try{
 const links=extractStoreLinks(input);if(links.length!==1)throw new StoreLinkError(links.length?'choose-one-link':'invalid-link');let current=webUrl(links[0]!),seen=new Set<string>();
 for(let hop=0;hop<10;hop++){
  const shop=canonicalShop(current.toString());if(shop)return shop;
  if(seen.has(current.toString()))throw new StoreLinkError('redirect-loop');seen.add(current.toString());
  if(signal.aborted)throw new StoreLinkError('link-timeout');const response=await untilAbort(fetcher(current,signal),signal);if(response.status>=300&&response.status<400&&response.location){current=webUrl(new URL(response.location,current).toString());continue;}
  if(response.status<200||response.status>=300)throw new StoreLinkError('link-unavailable');
  const body=(response.body??'').replaceAll('&amp;','&'),meta=/<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*content\s*=\s*["'][^"']*url\s*=\s*([^"'>]+)["']/i.exec(body)?.[1];
  const target=meta?.trim()??extractStoreLinks(body).find(s=>{try{return !!canonicalShop(s)||/\.(?:shopee\.co\.th|shp\.ee)$|^(?:shope\.ee|shp\.ee)$/.test(webUrl(s).hostname);}catch{return false;}});
  if(!target)throw new StoreLinkError('not-store-link');current=webUrl(new URL(target,current).toString());
 }
 throw new StoreLinkError('too-many-redirects');
 }catch(error){if(caller.aborted)throw new StoreLinkError('interrupted');throw error;}finally{clearTimeout(timer);}
}
