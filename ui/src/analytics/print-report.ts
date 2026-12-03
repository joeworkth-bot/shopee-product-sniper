import { displayDate, displayDateTime } from '../display-time';
import type { LiteAnalyticsReport } from '../../../src/analytics/lite-types';
import { channelStatusMeta, formatDiskGb, formatInt, formatPct, periodLabel } from './analytics-model';

/** Clean executive A4 print view for everyday users using safe DOM text nodes only. */
export function printLiteReport(report: LiteAnalyticsReport): void {
  const popup = window.open('', '_blank', 'width=1020,height=820');
  if (!popup) throw new Error('เบราว์เซอร์บล็อกหน้าต่างพิมพ์ กรุณาอนุญาต Pop-up สำหรับหน้านี้');

  const doc = popup.document;
  doc.title = `สถิติและรายงาน Shopee Sniper (${report.range.from} - ${report.range.to})`;
  doc.documentElement.lang = 'th';

  const style = doc.createElement('style');
  style.textContent = [
    'body{font:13.5px/1.55 Tahoma,"Segoe UI",sans-serif;color:#111827;padding:24px;margin:0}',
    'h1{font-size:21px;margin:0 0 6px;break-after:avoid}',
    'h2{font-size:15px;margin:22px 0 8px;padding-bottom:4px;border-bottom:1px solid #d1d5db;break-after:avoid}',
    '.meta{color:#4b5563;font-size:12px;margin:0 0 18px}',
    '.kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin:14px 0 20px}',
    '.kpi{border:1px solid #d1d5db;border-radius:8px;padding:10px 12px;background:#f9fafb;break-inside:avoid}',
    '.kpi-label{font-size:11.5px;color:#4b5563;margin:0 0 4px}',
    '.kpi-val{font-size:20px;font-weight:700;margin:0 0 2px;font-variant-numeric:tabular-nums}',
    '.kpi-sub{font-size:11px;color:#6b7280;margin:0}',
    'table{width:100%;border-collapse:collapse;font-size:12px;margin-top:6px}',
    'th,td{border:1px solid #d1d5db;padding:6px 8px;text-align:left;font-variant-numeric:tabular-nums}',
    'th{background:#f3f4f6;font-weight:600}',
    '.num{text-align:right;white-space:nowrap}',
    'tr{break-inside:avoid}',
    'thead{display:table-header-group}',
    '@page{size:A4 portrait;margin:14mm}',
  ].join('');
  doc.head.append(style);

  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, text = '', className = ''): HTMLElementTagNameMap[K] => {
    const node = doc.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  };

  const { range, kpis, health } = report;
  doc.body.append(el('h1', 'สถิติและรายงานการทำงาน — Shopee Sniper'));
  doc.body.append(el(
    'p',
    `ช่วงเวลา: ${periodLabel(range.period)} (${displayDate(range.from)} — ${displayDate(range.to)}) · ช่อง: ${range.channelName ?? 'ทุกช่อง'} · ข้อมูล ณ ${displayDateTime(range.asOf, true)} (เวลาไทย)${health.publishingEnabled === false ? ' · อัปโหลดอัตโนมัติปิดอยู่' : ''}`,
    'meta',
  ));

  const kpiGrid = el('div', '', 'kpis');
  const scanSubParts: string[] = [];
  if (range.channelId) {
    scanSubParts.push('การสแกนเป็นภาพรวมทุกช่อง');
  } else {
    scanSubParts.push(kpis.scannedStores !== null ? `จาก ${formatInt(kpis.scannedStores)} ร้านค้า` : 'ยังไม่มีข้อมูลการสแกน');
    if (kpis.dailyProductTarget !== null) {
      scanSubParts.push(`เป้า ${formatInt(kpis.dailyProductTarget)} สินค้า/วัน`);
    }
  }

  const todayRemaining = kpis.todayCap !== null && kpis.todayUploaded !== null
    ? Math.max(0, kpis.todayCap - kpis.todayUploaded)
    : null;
  const quotaSubParts: string[] = [];
  if (kpis.todayCap !== null && todayRemaining !== null) {
    if (kpis.todayCap === 0) {
      quotaSubParts.push('ยังไม่มีช่องที่เปิดโควตา');
    } else if (todayRemaining > 0) {
      quotaSubParts.push(`เหลือส่งได้อีก ${formatInt(todayRemaining)} คลิป`);
    } else {
      quotaSubParts.push('ครบโควตาวันนี้แล้ว');
    }
  } else {
    quotaSubParts.push(
      !report.availability.content
        ? 'ข้อมูลโควตาไม่พร้อม'
        : range.channelId
          ? 'ไม่มีโควตาในช่องที่เลือก'
          : 'ยังไม่มีช่องที่เปิดโควตา',
    );
  }
  if (kpis.todayReserved && kpis.todayReserved > 0) quotaSubParts.push(`รวมรอผล/กำลังส่ง ${formatInt(kpis.todayReserved)}`);
  quotaSubParts.push(`ดิสก์ว่าง ${formatDiskGb(health.diskFreeBytes)}`);
  const kpiCards: Array<[string, string, string]> = [
    [
      'อัปโหลดสำเร็จ',
      `${formatInt(kpis.uploaded)} คลิป`,
      kpis.uploadSuccess && kpis.uploadSuccess.ratePercent !== null
        ? `อัตราสำเร็จ ${formatPct(kpis.uploadSuccess.ratePercent)} (${formatInt(kpis.uploadSuccess.succeeded)}/${formatInt(kpis.uploadSuccess.succeeded + kpis.uploadSuccess.failed)})`
        : 'ช่วงเวลาที่เลือก',
    ],
    [
      'ผลิตคลิปผ่านเข้าคลัง',
      `${formatInt(kpis.produced)} คลิป`,
      kpis.productionSuccess && kpis.productionSuccess.ratePercent !== null
        ? `อัตราสำเร็จ ${formatPct(kpis.productionSuccess.ratePercent)} (${formatInt(kpis.productionSuccess.succeeded)}/${formatInt(kpis.productionSuccess.succeeded + kpis.productionSuccess.failed)})`
        : 'ช่วงเวลาที่เลือก',
    ],
    [
      'สินค้าที่สแกนพบ',
      kpis.scannedProducts !== null ? `${formatInt(kpis.scannedProducts)} สินค้า` : (range.channelId ? 'ภาพรวมทุกช่อง' : '—'),
      scanSubParts.join(' · '),
    ],
    [
      'โควตาอัปโหลดวันนี้',
      kpis.todayCap !== null ? `${formatInt(kpis.todayUploaded)} / ${formatInt(kpis.todayCap)} คลิป` : '—',
      quotaSubParts.join(' · '),
    ],
  ];

  for (const [label, val, sub] of kpiCards) {
    const card = el('div', '', 'kpi');
    card.append(el('p', label, 'kpi-label'), el('p', val, 'kpi-val'), el('p', sub, 'kpi-sub'));
    kpiGrid.append(card);
  }
  doc.body.append(kpiGrid);

  const addTable = (heading: string, columns: Array<{ label: string; num?: boolean }>, rows: string[][]) => {
    doc.body.append(el('h2', heading));
    if (!rows.length) {
      doc.body.append(el('p', 'ไม่มีข้อมูลในช่วงที่เลือก', 'meta'));
      return;
    }
    const table = el('table');
    const thead = el('thead');
    const headRow = el('tr');
    for (const col of columns) headRow.append(el('th', col.label, col.num ? 'num' : ''));
    thead.append(headRow);
    table.append(thead);
    const tbody = el('tbody');
    for (const row of rows) {
      const tr = el('tr');
      row.forEach((cell, i) => tr.append(el('td', cell, columns[i]?.num ? 'num' : '')));
      tbody.append(tr);
    }
    table.append(tbody);
    doc.body.append(table);
  };

  addTable(
    'สรุปผลงานและโควตารายช่อง',
    [
      { label: 'ช่อง' },
      { label: 'เครื่องที่ใช้' },
      { label: 'สถานะ' },
      { label: 'ผลิตผ่าน', num: true },
      { label: 'อัปโหลดสำเร็จ', num: true },
      { label: 'โควตาวันนี้', num: true },
      { label: 'พร้อมส่งตอนนี้', num: true },
    ],
    report.channels.map(ch => [
      ch.accountId ? `${ch.channelName} (${ch.accountId})` : ch.channelName,
      ch.deviceName ?? 'ยังไม่ผูกเครื่อง',
      channelStatusMeta(ch.status).label,
      formatInt(ch.produced),
      formatInt(ch.uploaded),
      ch.todayCap !== null ? `${formatInt(ch.todayUsed)} / ${formatInt(ch.todayCap)}` : '—',
      formatInt(ch.readyNow)
        + (ch.attentionNow > 0 ? ` (ติดขัด ${formatInt(ch.attentionNow)})` : '')
        + (ch.inProgressNow > 0 ? ` (กำลังส่ง ${formatInt(ch.inProgressNow)})` : ''),
    ]),
  );

  addTable(
    `สรุปรายวัน (${displayDate(range.trendFrom)} — ${displayDate(range.trendTo)})`,
    [
      { label: 'วันที่ (เวลาไทย)' },
      { label: 'ผลิตผ่าน (คลิป)', num: true },
      { label: 'อัปโหลดสำเร็จ (คลิป)', num: true },
    ],
    [...report.daily].reverse().map(d => [displayDate(d.date), formatInt(d.produced), formatInt(d.uploaded)]),
  );

  popup.focus();
  popup.print();
}
