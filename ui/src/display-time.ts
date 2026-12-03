type DisplayInstant=string|number|Date|null|undefined;
const locale='th-TH-u-ca-gregory-nu-latn',timeZone='Asia/Bangkok';
const dateFormat=new Intl.DateTimeFormat(locale,{timeZone,year:'numeric',month:'2-digit',day:'2-digit'});
const timeFormat=new Intl.DateTimeFormat(locale,{timeZone,hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
const secondsFormat=new Intl.DateTimeFormat(locale,{timeZone,hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
/** ISO calendar value in Bangkok, independent of the browser's local timezone. */
export function bangkokToday(now=new Date()):string{
 const parts=dateFormat.formatToParts(now),part=(type:string)=>parts.find(p=>p.type===type)!.value;
 return `${part('year')}-${part('month')}-${part('day')}`;
}
function calendarDate(value:string):Date|null{
 if(!/^\d{4}-\d{2}-\d{2}$/.test(value))return null;
 const date=new Date(value+'T00:00:00Z');
 return Number.isFinite(date.getTime())&&date.toISOString().slice(0,10)===value?date:null;
}
function instant(value:DisplayInstant):Date|null{
 if(value instanceof Date)return Number.isFinite(value.getTime())?value:null;
 if(typeof value==='number'){const date=new Date(value);return Number.isFinite(date.getTime())?date:null;}
 if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/i.test(value)||!calendarDate(value.slice(0,10)))return null;
 const date=new Date(value);return Number.isFinite(date.getTime())?date:null;
}
/** Calendar values stay calendar values; instant values are displayed in Bangkok. */
export function displayDate(value:DisplayInstant):string{
 const date=typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)?calendarDate(value):instant(value);
 return date?dateFormat.format(date):'—';
}
export function displayDateTime(value:DisplayInstant,seconds=false):string{
 const date=instant(value);return date?dateFormat.format(date)+' '+(seconds?secondsFormat:timeFormat).format(date):'—';
}
export function displayTime(value:DisplayInstant,seconds=false):string{
 const date=instant(value);return date?(seconds?secondsFormat:timeFormat).format(date):'—';
}
