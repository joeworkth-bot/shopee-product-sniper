import {ErrorNotice} from './ErrorNotice';
import {useState} from 'react';
import {LocalApi} from './api';
import {Workspace} from './Workspace';
export function App(){
 const [base,setBase]=useState(()=>sessionStorage.getItem('v2-api-base')??(typeof location!=='undefined'&&location.port==='5173'?location.origin:'http://127.0.0.1:17644')),[token,setToken]=useState(()=>sessionStorage.getItem('v2-api-token')??''),[api,setApi]=useState<LocalApi|null>(()=>{
  try{return token.trim()?new LocalApi(base,token.trim()):null;}
  catch{return null;}
 }),[error,setError]=useState('');
 function connect(){try{const next=new LocalApi(base,token.trim());sessionStorage.setItem('v2-api-base',next.base);sessionStorage.setItem('v2-api-token',token.trim());setApi(next);setError('');}catch(e){setError(e instanceof Error?e.message:'เชื่อมต่อไม่สำเร็จ');}}
 const connection=<section className="panel workspace-connection" aria-label="เชื่อมต่อระบบบนเครื่องนี้"><h2>เชื่อมต่อระบบบนเครื่องนี้</h2><p className="muted">กรอกที่อยู่ระบบและ รหัสเชื่อมต่อระบบ (Local token) · เก็บไว้เฉพาะแท็บนี้</p><form onSubmit={e=>{e.preventDefault();connect();}}><label>API URL<input aria-label="API URL" value={base} onChange={e=>setBase(e.target.value)}/></label><label>รหัสเชื่อมต่อระบบ (Local token)<input aria-label="รหัสเชื่อมต่อระบบ (Local token)" type="password" autoComplete="off" value={token} onChange={e=>setToken(e.target.value)}/></label><button type="submit">เชื่อมต่อ</button></form>{error&&<p role="alert"><ErrorNotice message={error}/></p>}</section>;
 return <Workspace api={api} connection={connection}/>;
}
