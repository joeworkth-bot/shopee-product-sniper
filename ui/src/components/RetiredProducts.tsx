import {ErrorNotice} from '../ErrorNotice';
import {displayDateTime} from '../display-time.js';
import {useRef,useState} from 'react';
import type {LocalApi} from '../api';
import {useReadResource} from '../read-resources';
import type {RetiredProduct} from '../../../src/content/product-retirement';
export function RetiredProducts({api}:{api:LocalApi}){
 const read=useReadResource<{items:RetiredProduct[]}>(api,'/api/v1/content/retired-products',{core:true}),[search,setSearch]=useState(''),[busy,setBusy]=useState(''),[error,setError]=useState(''),[message,setMessage]=useState('');
 const command=useRef({body:'',key:''});
 async function restore(p:RetiredProduct){if(busy)return;setBusy(p.productId);setError('');const body=JSON.stringify({expectedRetiredAt:p.retiredAt});if(command.current.body!==p.productId+body)command.current={body:p.productId+body,key:crypto.randomUUID()};try{await api.request('/api/v1/content/retired-products/'+encodeURIComponent(p.productId)+'/restore',{method:'POST',body,headers:{'idempotency-key':command.current.key}});setMessage('ยกเลิกพักใช้สินค้าแล้ว · กลับเข้าเกณฑ์คัดเลือกตั้งแต่วันถัดไป · งานเก่าไม่กลับมาผลิตหรืออัปโหลดซ้ำ');await read.refresh();}catch(e){setError(e instanceof Error?e.message:'กู้คืนไม่สำเร็จ');}finally{setBusy('');}}

 const items=read.data?.items.filter(p=>(p.title+' '+p.productId+' '+p.reason).toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()));
 return <section aria-label="สินค้าที่ถูกพักใช้"><h2>สินค้าที่ถูกพักใช้</h2><p>พักใช้ทุกช่องจนกว่าจะกดกู้คืน · ระบบจะไม่คัดเลือก ผลิต หรืออัปโหลดสินค้ารหัสนี้ระหว่างพักใช้</p><label>ค้นหาสินค้าที่พักใช้<input type="search" value={search} onChange={e=>setSearch(e.target.value)} placeholder="ชื่อสินค้า รหัส หรือเหตุผล"/></label>{error&&<p role="alert"><ErrorNotice message={error}/></p>}{message&&<p role="status">{message}</p>}{read.error&&<p role="alert"><ErrorNotice message={read.error}/></p>}{!read.data&&!read.error&&<p role="status">กำลังอ่านรายการ…</p>}{items?.length===0&&<p role="status">{search?'ไม่พบสินค้าที่ตรงกับคำค้น':'ยังไม่มีสินค้าที่ถูกพักใช้'}</p>}{!!items?.length&&<div className="workspace-table-scroll"><table className="workspace-table"><thead><tr><th>สินค้า</th><th>เหตุผล</th><th>วันที่พักใช้</th><th>สถานะ</th></tr></thead><tbody>{items.map(p=><tr key={p.productId}><td><strong>{p.title}</strong><small>{p.productId}</small></td><td>{p.reason}</td><td>{displayDateTime(p.retiredAt, true)}</td><td>พักใช้ทุกช่อง<small>กู้คืนเพื่อคัดเลือกตั้งแต่วันถัดไป</small><button type="button" disabled={!!busy||!read.ready} onClick={()=>void restore(p)}>{busy===p.productId?'กำลังกู้คืน…':'ยกเลิกพักใช้สินค้า'}</button></td></tr>)}</tbody></table></div>}</section>;
}
