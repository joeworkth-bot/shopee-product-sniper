import {memo,type ReactNode} from 'react';
import type {WorkspacePage} from '../workspace-model';
import {CyberIcon,type CyberSymbol} from './CyberVisual';
import './system-overview.css';

interface StageCard {
 step:string;
 tag:string;
 title:string;
 detail:string;
 badge:string;
 page:WorkspacePage;
 action:string;
 graphic:ReactNode;
}

const stages:StageCard[]=[
 {
  step:'01',
  tag:'SCAN & TARGET',
  title:'สแกนร้านและคัดสินค้าทำเงิน',
  detail:'กวาดข้อมูลร้านค้าเป้าหมาย ตรวจจับยอดขายจริง คำนวณคะแนนความน่าขาย และคัดชุดสินค้ารายวันอัตโนมัติ',
  badge:'Store Radar · Smart Scoring',
  page:'scan',
  action:'เข้าสู่หน้าสแกนสินค้า',
  graphic:<svg className="overview-stage-svg" viewBox="0 0 180 72" aria-hidden="true"><circle className="ov-radar-ring" cx="38" cy="36" r="24"/><circle className="ov-radar-ring ov-delay-1" cx="38" cy="36" r="14"/><path className="ov-radar-sweep" d="M38 36 L58 20 A24 24 0 0 1 62 36 Z"/><circle className="ov-node-lime" cx="49" cy="26" r="3"/><path className="ov-grid-line" d="M84 56 H166 M84 20 V56"/><rect className="ov-bar ov-bar-1" x="94" y="38" width="11" height="18" rx="2"/><rect className="ov-bar ov-bar-2" x="112" y="28" width="11" height="28" rx="2"/><rect className="ov-bar ov-bar-3" x="130" y="20" width="11" height="36" rx="2"/><rect className="ov-bar ov-bar-4" x="148" y="12" width="11" height="44" rx="2"/></svg>
 },
 {
  step:'02',
  tag:'META AI STUDIO',
  title:'ผลิตคอนเทนต์วิดีโอด้วย AI',
  detail:'สร้างคลิปวิดีโอและแคปชั่นแยกตามบุคลิกแต่ละช่องด้วย Meta AI พร้อมระบบตรวจรับผลและลองใหม่อัตโนมัติ',
  badge:'Multi-Channel Prompt · Auto Recovery',
  page:'production',
  action:'เข้าสู่หน้าผลิตคอนเทนต์',
  graphic:<svg className="overview-stage-svg" viewBox="0 0 180 72" aria-hidden="true"><rect className="ov-frame" x="16" y="12" width="52" height="48" rx="7"/><polygon className="ov-play-glyph" points="36,26 36,46 52,36"/><path className="ov-wave" d="M78 36 Q90 14 102 36 T126 36 T150 36 T168 36"/><circle className="ov-spark ov-spark-1" cx="90" cy="22" r="3"/><circle className="ov-spark ov-spark-2" cx="126" cy="36" r="3.5"/><circle className="ov-spark ov-spark-3" cx="154" cy="24" r="3"/></svg>
 },
 {
  step:'03',
  tag:'SMART LIBRARY',
  title:'คลังวิดีโอและคิวอัปโหลด',
  detail:'ตรวจสอบความพร้อมของไฟล์วิดีโอ แก้ไขแคปชั่น คัดกรองคุณภาพคลิป และจัดคิวส่งอัปโหลดตามลำดับ',
  badge:'Quality Gate · Upload Queue',
  page:'library',
  action:'เข้าสู่คลังวิดีโอและอัปโหลด',
  graphic:<svg className="overview-stage-svg" viewBox="0 0 180 72" aria-hidden="true"><rect className="ov-stack ov-stack-1" x="18" y="16" width="46" height="11" rx="3"/><rect className="ov-stack ov-stack-2" x="18" y="31" width="46" height="11" rx="3"/><rect className="ov-stack ov-stack-3" x="18" y="46" width="46" height="11" rx="3"/><path className="ov-flow-connector" d="M70 36 H108"/><path className="ov-shield" d="M134 12 L158 21 V36 C158 50 147 58 134 62 C121 58 110 50 110 36 V21 Z"/><path className="ov-check" d="M125 36 L132 43 L145 29"/></svg>
 },
 {
  step:'04',
  tag:'ANDROID FLEET',
  title:'อัปโหลดผ่านกองทัพมือถือจริง',
  detail:'สั่งงานโทรศัพท์ Android ผ่าน USB/ADB สลับบัญชีอัตโนมัติ ส่งคลิปขึ้น Shopee Video ตามตารางเวลา',
  badge:'USB/ADB Control · Account Switch',
  page:'devices',
  action:'เข้าสู่หน้าโทรศัพท์และช่อง',
  graphic:<svg className="overview-stage-svg" viewBox="0 0 180 72" aria-hidden="true"><rect className="ov-phone ov-phone-1" x="20" y="12" width="28" height="48" rx="5"/><rect className="ov-phone ov-phone-2" x="58" y="12" width="28" height="48" rx="5"/><rect className="ov-phone ov-phone-3" x="96" y="12" width="28" height="48" rx="5"/><circle className="ov-node-lime" cx="34" cy="52" r="2"/><circle className="ov-node-cyan" cx="72" cy="52" r="2"/><circle className="ov-node-lime" cx="110" cy="52" r="2"/><path className="ov-signal ov-signal-1" d="M136 44 A16 16 0 0 1 154 26"/><path className="ov-signal ov-signal-2" d="M136 54 A28 28 0 0 1 166 24"/></svg>
 }
];

const modules:Array<{id:WorkspacePage;icon:CyberSymbol;tag:string;title:string;detail:string;cta:string}>=[
 {id:'warmup',icon:'active',tag:'CHANNEL WARMUP',title:'วอร์มช่องอัตโนมัติ',detail:'จำลองการเลื่อนฟีดและรับชมวิดีโออย่างเป็นธรรมชาติเพื่อเตรียมความพร้อมของบัญชี',cta:'เปิดหน้าวอร์มช่อง'},
 {id:'engagement',icon:'ready',tag:'AUTO ENGAGEMENT',title:'เพิ่มการมีส่วนร่วม',detail:'ตั้งตารางเวลากดถูกใจ คอมเมนต์ และสร้างปฏิสัมพันธ์ต่อเนื่องตามจังหวะเวลาที่กำหนด',cta:'เปิดหน้าเพิ่มการมีส่วนร่วม'},
 {id:'analytics',icon:'review',tag:'INSIGHTS & REPORTS',title:'สถิติและรายงาน',detail:'สรุปยอดสแกน ผลิตคลิป อัปโหลดรายวัน โควตารายช่อง และส่งออกรายงานแบบกระชับและเบาเครื่อง',cta:'เปิดดูสถิติและรายงาน'},
 {id:'shopee-dashboard',icon:'store',tag:'AFFILIATE COMMISSION',title:'Shopee Dashboard',detail:'ติดตามค่าคอมมิชชั่น ออเดอร์ คลิก สินค้าทำเงิน และรอบตรวจสอบยอดแยกทุกบัญชีในระบบและบัญชีนอกระบบ',cta:'เปิด Shopee Dashboard'},
 {id:'issues',icon:'attention',tag:'ACTION CENTER',title:'ศูนย์งานต้องจัดการ',detail:'ตรวจสอบรายการที่รอการตัดสินใจ ดูประวัติเหตุการณ์ และจัดการงานค้างอย่างปลอดภัย',cta:'เปิดงานต้องจัดการ'},
 {id:'settings',icon:'restore',tag:'SYSTEM & BACKUP',title:'ตั้งค่าระบบและสำรองข้อมูล',detail:'ตั้งค่าการเชื่อมต่อ สำรองและกู้คืนฐานข้อมูล รวมถึงปรับแต่งการแสดงผลของเบราว์เซอร์',cta:'เปิดตั้งค่าระบบ'}
];

export const SystemOverview=memo(function SystemOverview({go}:{go:(page:WorkspacePage)=>void;[key:string]:unknown}){
 return <section className="system-overview" aria-label="ภาพรวมทั้งระบบ">
  <div className="system-command-hero">
   <div className="overview-hero-copy">
    <span className="overview-kicker"><i aria-hidden="true"/> ZERO-API SHOWCASE · ULTRA-LIGHTWEIGHT ENGINE</span>
    <h2>ระบบอัตโนมัติครบวงจร สแกน · สร้างคลิป AI · โพสต์ผ่านมือถือ</h2>
    <p>หน้าภาพรวมออกแบบใหม่ให้ไม่ดึง API พื้นหลัง (0 Requests) เพื่อลดภาระ CPU, RAM และฐานข้อมูล ให้ระบบสแกน ผลิตวิดีโอ และอัปโหลดทำงานได้เต็มประสิทธิภาพ</p>
    <div className="overview-eco-badges" aria-label="จุดเด่นด้านการประหยัดทรัพยากร">
     <span>0 API Polling บนหน้าภาพรวม</span>
     <span>GPU Vector Animation</span>
     <span>โหลดข้อมูลเฉพาะเมื่อเปิดหน้างานจริง</span>
    </div>
    <nav className="system-destinations" aria-label="เปิดพื้นที่ทำงาน">
     <button type="button" className="workspace-primary" onClick={()=>go('scan')}>เปิดหน้าสแกนสินค้า →</button>
     <button type="button" onClick={()=>go('production')}>เปิดหน้าผลิตทั้งหมด →</button>
     <button type="button" onClick={()=>go('library')}>เปิดหน้าคลังทั้งหมด →</button>
     <button type="button" onClick={()=>go('devices')}>จัดการโทรศัพท์และช่อง →</button>
    </nav>
   </div>
   <div className="overview-hero-stage" aria-hidden="true">
    <img src="/assets/cyber-overview-v1.webp" width="1536" height="1024" alt="" loading="lazy" decoding="async"/>
    <svg className="overview-cyber-svg" viewBox="0 0 360 220" aria-hidden="true">
     <defs>
      <linearGradient id="ov-line-grad" x1="0%" y1="0%" x2="100%" y2="0%">
       <stop offset="0%" stopColor="#35e7ff" stopOpacity="0.2"/>
       <stop offset="50%" stopColor="#b7ff3c" stopOpacity="0.9"/>
       <stop offset="100%" stopColor="#35e7ff" stopOpacity="0.2"/>
      </linearGradient>
     </defs>
     <circle className="ov-core-orbit" cx="180" cy="110" r="78"/>
     <circle className="ov-core-orbit ov-core-orbit-inner" cx="180" cy="110" r="48"/>
     <path className="ov-network-path" d="M52 56 L180 110 L308 56 M52 164 L180 110 L308 164" stroke="url(#ov-line-grad)"/>
     <polygon className="ov-core-hex" points="180,74 211,92 211,128 180,146 149,128 149,92"/>
     <text x="180" y="107" textAnchor="middle" className="ov-core-label">SNIPER</text>
     <text x="180" y="121" textAnchor="middle" className="ov-core-sub">CORE V2</text>
     <g className="ov-sat-node" transform="translate(52,56)"><rect x="-34" y="-14" width="68" height="28" rx="6"/><text x="0" y="4" textAnchor="middle">01 SCAN</text></g>
     <g className="ov-sat-node" transform="translate(308,56)"><rect x="-38" y="-14" width="76" height="28" rx="6"/><text x="0" y="4" textAnchor="middle">02 META AI</text></g>
     <g className="ov-sat-node" transform="translate(52,164)"><rect x="-38" y="-14" width="76" height="28" rx="6"/><text x="0" y="4" textAnchor="middle">03 LIBRARY</text></g>
     <g className="ov-sat-node" transform="translate(308,164)"><rect x="-38" y="-14" width="76" height="28" rx="6"/><text x="0" y="4" textAnchor="middle">04 ANDROID</text></g>
    </svg>
   </div>
  </div>

  <div className="system-pipeline" aria-label="ขั้นตอนการทำงานอัตโนมัติ">
   {stages.map(stage=><article key={stage.step} className="overview-stage-card">
    <div className="overview-stage-top">
     <span className="overview-step-pill">STEP {stage.step} · {stage.tag}</span>
     {stage.graphic}
    </div>
    <h3>{stage.title}</h3>
    <p>{stage.detail}</p>
    <div className="overview-stage-foot">
     <small>{stage.badge}</small>
     <button type="button" onClick={()=>go(stage.page)}>{stage.action} →</button>
    </div>
   </article>)}
  </div>

  <section className="overview-modules-section" aria-label="ความสามารถเสริมและการดูแลระบบ">
   <div className="overview-section-head">
    <h2>ระบบเสริมและการควบคุมเฉพาะด้าน</h2>
    <small>คลิกเลือกโมดูลที่ต้องการใช้งาน ระบบจะดึงข้อมูลเฉพาะหน้างานที่เปิดเท่านั้น</small>
   </div>
   <div className="overview-modules-grid">
    {modules.map(m=><article key={m.id} className="panel overview-module-card">
     <div className="overview-module-head">
      <span className="overview-module-icon"><CyberIcon name={m.icon}/></span>
      <div>
       <span className="overview-module-tag">{m.tag}</span>
       <h3>{m.title}</h3>
      </div>
     </div>
     <p>{m.detail}</p>
     <button type="button" onClick={()=>go(m.id)}>{m.cta} →</button>
    </article>)}
   </div>
  </section>
 </section>;
});


