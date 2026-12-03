import { DEFAULT_CREATIVE, configurationIssues, executionBlock, providerCapabilities, type CreativeConfig } from '../../../src/content/creative-config';

const controls:Array<{key:keyof Omit<CreativeConfig,'version'|'category'|'provider'>;label:string;options:Array<[string,string]>}>=[
  {key:'sellingStyle',label:'รูปแบบการขาย',options:[['ugc','UGC Review'],['soft_sell','Soft Sell'],['direct_sell','Direct Sell'],['lifestyle','Lifestyle']]},
  {key:'angle',label:'มุมขายหลัก',options:[['auto','AI เลือก'],['design','ดีไซน์'],['color','สี'],['feature','คุณสมบัติที่ยืนยันแล้ว'],['wearing_look','ลุคเมื่อสวม'],['outfit_match','การจับคู่ชุด'],['detail','รายละเอียดสินค้า']]},
  {key:'hook',label:'การเปิดคลิป',options:[['auto','AI เลือก'],['product_first','เปิดด้วยสินค้า'],['question','คำถาม'],['curiosity','ชวนดูรายละเอียด'],['reaction','ปฏิกิริยา'],['feature_first','เปิดด้วยรายละเอียด'],['need_based','ความต้องการ']]},
  {key:'presentation',label:'การนำเสนอสินค้า',options:[['model_wearing','พิธีกรสวมรองเท้า'],['feet_only','เฉพาะเท้า'],['knee_down','ตั้งแต่เข่าลงมา'],['full_body','เต็มตัว'],['holding','พิธีกรถือสินค้า'],['pov','POV ลองสวม'],['product_only','เฉพาะสินค้า']]},
  {key:'voice',label:'รูปแบบเสียง',options:[['on_camera','พูดหน้ากล้อง'],['voice_over','Voice Over'],['mixed','ผสมหน้ากล้อง / บรรยาย'],['none','ไม่มีเสียงพูด']]},
  {key:'personality',label:'บุคลิกผู้สร้าง',options:[['friendly','เป็นกันเอง'],['bright','สดใส'],['confident','มั่นใจ'],['fashion','สายแฟชั่น'],['minimal','เรียบง่าย'],['premium','พรีเมียม']]},
  {key:'energy',label:'พลังการนำเสนอ',options:[['low','น้อย'],['medium','ปานกลาง'],['high','มาก']]},
  {key:'cta',label:'การปิดคลิป / CTA',options:[['none','ไม่มี CTA'],['soft','ชวนดูแบบนุ่มนวล'],['view_product','ดูสินค้า'],['check_details','ตรวจรายละเอียด'],['direct','ชวนดูสินค้าโดยตรง']]},
];
export function CreativeControls({value=DEFAULT_CREATIVE,duration,language,onChange,onDuration}:{value?:CreativeConfig|undefined;duration:number;language:string;onChange:(v:CreativeConfig)=>void;onDuration:(v:10|20)=>void}) {
  const capabilities=providerCapabilities(value.provider),issues=configurationIssues(value,duration,language,capabilities),block=executionBlock(capabilities,duration);
  return <div className="cs-creative"><p className="muted">หมวดรองเท้า · Meta · แนวตั้ง {capabilities.aspectRatio}</p>
    <label>ความยาว<select aria-label="ความยาว" value={duration} onChange={e=>onDuration(Number(e.target.value) as 10|20)}>{capabilities.durations.map(d=><option key={d} value={d}>{d} วินาที · {d/capabilities.segmentSeconds} ช่วง</option>)}</select></label>
    <div className="cs-two">{controls.map(control=><label key={control.key}>{control.label}<select aria-label={control.label} value={value[control.key]} onChange={e=>onChange({...value,[control.key]:e.target.value})}>{control.options.map(([id,label])=><option key={id} value={id}>{label}</option>)}</select></label>)}</div>
    {block&&<p className="notice" role="status">{block}</p>}{issues.map(issue=><p className="alert" role="alert" key={issue}>{issue}</p>)}
  </div>;
}
