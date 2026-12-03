import { ErrorNotice } from '../ErrorNotice';
import { useDrawerBusy } from './WorkspaceChrome';
import { ThemeSwitch } from './ThemeSwitch';
import { useDraftGuard } from './WorkspaceMotion';
import { useEffect, useState } from 'react';
import {
  LocalApi,
  type PolicyDraft,
  type PolicyState,
  type PolicyPreview,
  type ScoreV2HardGates,
  type ScoreV2Preset,
  type ScoreV2Weights,
  type TargetPreview,
} from '../api';

const DEFAULT_V1_WEIGHTS = { store: 40, live: 30, acceleration: 20, freshness: 10 };
const DEFAULT_V2_WEIGHTS: ScoreV2Weights = { commission: 30, momentum: 30, newness: 20, trust: 10, roi: 10 };
const DEFAULT_V2_HARD_GATES: ScoreV2HardGates = {
  minCommissionRateBps: 0,
  minEstCommThb: 0,
  minPrice: null,
  maxPrice: null,
  minRating: 4.0,
  requireInStock: true,
};

const FALLBACK_PRESETS: ScoreV2Preset[] = [
  { id: 'balanced', label: 'สมดุลทำเงิน (แนะนำ)', description: 'ชั่งน้ำหนักค่าคอมและแรงขายเท่ากัน', weights: { commission: 30, momentum: 30, newness: 20, trust: 10, roi: 10 }, newProductPercent: 70, hardGates: DEFAULT_V2_HARD_GATES },
  { id: 'high_commission', label: 'ล่าค่าคอมสูง', description: 'เน้นสินค้าบาท/ออเดอร์และ % ExtraComm สูงสุด', weights: { commission: 45, momentum: 25, newness: 10, trust: 10, roi: 10 }, newProductPercent: 60, hardGates: { ...DEFAULT_V2_HARD_GATES, minCommissionRateBps: 500, minEstCommThb: 15 } },
  { id: 'new_drop_hunter', label: 'ล่าสินค้ามาใหม่', description: 'ชิงจังหวะสินค้าลงขายใหม่ 24–72 ชม.', weights: { commission: 20, momentum: 25, newness: 40, trust: 10, roi: 5 }, newProductPercent: 85, hardGates: DEFAULT_V2_HARD_GATES },
  { id: 'proven_winner', label: 'เน้นขายดี + เคยได้เงินจริง', description: 'เน้นสินค้าขายต่อเนื่องและมีประวัติปิดออเดอร์จริง', weights: { commission: 20, momentum: 35, newness: 10, trust: 15, roi: 20 }, newProductPercent: 50, hardGates: { ...DEFAULT_V2_HARD_GATES, minRating: 4.5 } },
];

const defaults: PolicyDraft = {
  formulaVersion: 'sniper-v1',
  weights: DEFAULT_V1_WEIGHTS,
  cooldownHours: 48,
  maxUseCycles: null,
  newProductPercent: null,
};

const v1Labels = { store: 'ผลงานเทียบร้าน', live: 'ยอดขายล่าสุด', acceleration: 'อัตราเร่ง', freshness: 'ความใหม่ของสินค้า' };
const v2Labels: Record<keyof ScoreV2Weights, string> = {
  commission: 'ค่าคอมมิชชั่น (฿/ออเดอร์ & %)',
  momentum: 'แรงขาย (24 ชม. & 30 วัน)',
  newness: 'ความสดใหม่ (Early-Mover)',
  trust: 'ความน่าเชื่อถือ & ช่วงราคา',
  roi: 'ยอดขายจริง Affiliate Video',
};

const draftOf = (p: Omit<PolicyDraft, 'formulaVersion'> & { formulaVersion?: string | undefined }): PolicyDraft => {
  if (p.formulaVersion === 'sniper-v2') {
    return {
      formulaVersion: 'sniper-v2',
      weights: { ...(p.weights ?? DEFAULT_V1_WEIGHTS) },
      v2Weights: { ...(p.v2Weights ?? DEFAULT_V2_WEIGHTS) },
      v2Preset: p.v2Preset ?? 'balanced',
      hardGates: { ...DEFAULT_V2_HARD_GATES, ...(p.hardGates ?? {}) },
      cooldownHours: p.cooldownHours,
      maxUseCycles: p.maxUseCycles,
      newProductPercent: p.newProductPercent ?? 70,
    };
  }
  return {
    formulaVersion: 'sniper-v1',
    weights: { ...p.weights },
    cooldownHours: p.cooldownHours,
    maxUseCycles: p.maxUseCycles,
    newProductPercent: p.newProductPercent ?? null,
  };
};

function payloadFromDraft(draft: PolicyDraft): PolicyDraft {
  if (draft.formulaVersion === 'sniper-v2') {
    return {
      formulaVersion: 'sniper-v2',
      weights: draft.weights,
      v2Weights: draft.v2Weights ?? DEFAULT_V2_WEIGHTS,
      v2Preset: draft.v2Preset ?? null,
      hardGates: draft.hardGates ?? DEFAULT_V2_HARD_GATES,
      cooldownHours: draft.cooldownHours,
      maxUseCycles: draft.maxUseCycles,
      newProductPercent: draft.newProductPercent ?? 70,
    };
  }
  return {
    formulaVersion: 'sniper-v1',
    weights: draft.weights,
    cooldownHours: draft.cooldownHours,
    maxUseCycles: draft.maxUseCycles,
    newProductPercent: draft.newProductPercent ?? null,
  };
}

export function ScorePolicyEditor({ api, onSaved }: { api: LocalApi; onSaved?: () => void }) {
  const [target, setTarget] = useState<number | null>(null);
  const [state, setState] = useState<PolicyState | null>(null);
  const [draft, setDraft] = useState<PolicyDraft>(defaults);
  const [preview, setPreview] = useState<PolicyPreview | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');

  useEffect(() => {
    let alive = true;
    void api.scorePolicy().then(s => {
      if (alive) {
        setState(s);
        setDraft(draftOf(s.pending ?? s.active));
      }
    }).catch(e => { if (alive) setError(String(e)); });
    return () => { alive = false; };
  }, [api]);

  useDraftGuard(!!state && JSON.stringify(draft) !== JSON.stringify(draftOf(state.pending ?? state.active)));

  useEffect(() => {
    let alive = true;
    void api.settings().then(s => { if (alive) setTarget(s.dailyTarget); }).catch(() => {});
    return () => { alive = false; };
  }, [api]);

  const isV2 = draft.formulaVersion === 'sniper-v2';
  const v2Weights = draft.v2Weights ?? DEFAULT_V2_WEIGHTS;
  const hardGates = draft.hardGates ?? DEFAULT_V2_HARD_GATES;
  const presets = state?.presets ?? FALLBACK_PRESETS;
  const percent = draft.newProductPercent ?? null;
  const mixValid = percent === null || (Number.isInteger(percent) && percent >= 0 && percent <= 100);
  const newCount = target !== null && percent !== null && mixValid ? Math.round(target * percent / 100) : null;
  const disabled = busy || !state;

  const v1Total = Object.values(draft.weights).reduce((a, b) => a + b, 0);
  const v2Total = Object.values(v2Weights).reduce((a, b) => a + b, 0);
  const gatesValid = hardGates.minPrice === null || hardGates.maxPrice === null || hardGates.minPrice <= hardGates.maxPrice;
  const valid =
    mixValid
    && Number.isInteger(draft.cooldownHours)
    && draft.cooldownHours > 0
    && (draft.maxUseCycles === null || (Number.isInteger(draft.maxUseCycles) && draft.maxUseCycles > 0))
    && (isV2
      ? v2Total === 100 && Object.values(v2Weights).every(n => Number.isInteger(n) && n >= 0 && n <= 100) && gatesValid
      : v1Total === 100 && Object.values(draft.weights).every(n => Number.isInteger(n) && n >= 0 && n <= 100));

  const edit = (next: PolicyDraft) => {
    setDraft(next);
    setPreview(null);
    setNotice('');
  };

  function switchFormula(nextFormula: 'sniper-v1' | 'sniper-v2') {
    if (nextFormula === 'sniper-v2') {
      edit({
        formulaVersion: 'sniper-v2',
        weights: draft.weights,
        v2Weights: draft.v2Weights ?? { ...DEFAULT_V2_WEIGHTS },
        v2Preset: draft.v2Preset ?? 'balanced',
        hardGates: draft.hardGates ?? { ...DEFAULT_V2_HARD_GATES },
        cooldownHours: draft.cooldownHours,
        maxUseCycles: draft.maxUseCycles,
        newProductPercent: draft.newProductPercent ?? 70,
      });
    } else {
      edit({
        formulaVersion: 'sniper-v1',
        weights: draft.weights,
        cooldownHours: draft.cooldownHours,
        maxUseCycles: draft.maxUseCycles,
        newProductPercent: draft.newProductPercent ?? null,
      });
    }
  }

  function applyPreset(preset: ScoreV2Preset) {
    edit({
      formulaVersion: 'sniper-v2',
      weights: draft.weights,
      v2Weights: { ...preset.weights },
      v2Preset: preset.id,
      hardGates: { ...preset.hardGates },
      cooldownHours: draft.cooldownHours,
      maxUseCycles: draft.maxUseCycles,
      newProductPercent: preset.newProductPercent,
    });
  }

  async function run(kind: 'preview' | 'save' | 'save-now' | 'apply-pending' | 'cancel') {
    if (!state) return;
    setBusy(true);
    setError('');
    try {
      const payload = payloadFromDraft(draft);
      if (kind === 'preview') {
        setPreview(await api.previewPolicy(payload));
      } else {
        const s =
          kind === 'save'
            ? await api.savePolicy(payload, state.revision, crypto.randomUUID(), false)
            : kind === 'save-now'
              ? await api.savePolicy(payload, state.revision, crypto.randomUUID(), true)
              : kind === 'apply-pending' && state.pending
                ? await api.savePolicy(payloadFromDraft(draftOf(state.pending)), state.revision, crypto.randomUUID(), true)
                : await api.cancelPolicy(state.revision, crypto.randomUUID());
        setState(s);
        setDraft(draftOf(s.pending ?? s.active));
        setPreview(null);
        setNotice(
          kind === 'save'
            ? 'บันทึกกฎสำหรับวันถัดไปแล้ว'
            : kind === 'save-now' || kind === 'apply-pending'
              ? 'บันทึกและใช้กฎนี้กับชุดวันนี้ทันทีแล้ว'
              : 'ยกเลิกกฎที่รอใช้แล้ว',
        );
        onSaved?.();
      }
    } catch (e) {
      setError(String(e) + ' · หากข้อมูลเปลี่ยน อ่านกฎล่าสุดก่อนแก้ต่อ');
    } finally {
      setBusy(false);
    }
  }

  useDrawerBusy(busy);

  return (
    <section className="score-policy-editor policy-layout">
      <h2>ตั้งค่า Sniper Score (ระบบคัดอัตโนมัติ)</h2>

      {state && (
        <div className="policy-versions">
          <p>
            <strong>กฎที่ใช้อยู่ · ฉบับที่ {state.active.revision} ({state.active.formulaVersion})</strong>
            <br />
            {state.active.newProductPercent == null ? 'เลือกสินค้าใหม่ก่อน' : `ใหม่ ${state.active.newProductPercent}% · ใช้ซ้ำ ${100 - state.active.newProductPercent}%`} · พัก {state.active.cooldownHours} ชม.
          </p>
          {state.pending && (
            <p>
              <strong>รอใช้ · {state.pending.effectiveLocalDate} 00:00 เวลาไทย (ฉบับที่ {state.pending.revision} · {state.pending.formulaVersion})</strong>
              <br />
              {state.pending.newProductPercent == null ? 'เลือกสินค้าใหม่ก่อน' : `ใหม่ ${state.pending.newProductPercent}% · ใช้ซ้ำ ${100 - state.pending.newProductPercent}%`} · พัก {state.pending.cooldownHours} ชม.
              <span className="button-row">
                <button disabled={busy} onClick={() => void run('apply-pending')}>ใช้กฎที่รอกับวันนี้ทันที</button>
                <button disabled={busy} onClick={() => void run('cancel')}>ยกเลิกกฎที่รอ</button>
              </span>
            </p>
          )}
        </div>
      )}

      <fieldset className="policy-panel" disabled={disabled}>
        <legend>0. สูตรคำนวณคะแนน &amp; พรีเซ็ตสำเร็จรูป</legend>
        <div className="tabs" role="group" aria-label="เลือกสูตรคะแนน">
          <button type="button" aria-pressed={isV2} onClick={() => switchFormula('sniper-v2')}>Sniper Score v2 (5 เสาหลักเชิงพาณิชย์)</button>
          <button type="button" aria-pressed={!isV2} onClick={() => switchFormula('sniper-v1')}>Sniper Score v1 (สูตรเดิม)</button>
        </div>
        {isV2 && (
          <div className="policy-preset-grid" role="group" aria-label="พรีเซ็ต Sniper Score v2">
            {presets.map(p => (
              <button
                key={p.id}
                type="button"
                className="policy-preset-card"
                aria-pressed={draft.v2Preset === p.id}
                onClick={() => applyPreset(p)}
              >
                <strong>{p.label}</strong>
                <small>{p.description}</small>
                <span className="muted">ใหม่ {p.newProductPercent}% / ใช้ซ้ำ {100 - p.newProductPercent}%</span>
              </button>
            ))}
          </div>
        )}
      </fieldset>

      <fieldset className="policy-panel" disabled={disabled}>
        <legend>1. สัดส่วนชุดสินค้ารายวัน</legend>
        <label>
          วิธีคัดสินค้า
          <select
            value={percent === null ? 'new-first' : 'mix'}
            onChange={e => edit({ ...draft, newProductPercent: e.target.value === 'mix' ? (isV2 ? 70 : 80) : null })}
          >
            <option value="new-first">เลือกสินค้าใหม่ก่อน</option>
            <option value="mix">กำหนดสัดส่วนเอง</option>
          </select>
        </label>
        {percent === null ? (
          <p className="muted">คัดสินค้าที่ไม่เคยใช้ก่อน แล้วเติมด้วยสินค้าคะแนนสูงที่ผ่านเกณฑ์ใช้ซ้ำ</p>
        ) : (
          <>
            <label>
              สินค้าใหม่ (%)
              <input type="number" min="0" max="100" step="1" value={Number.isNaN(percent) ? '' : percent} onChange={e => edit({ ...draft, newProductPercent: e.target.valueAsNumber })} aria-invalid={!mixValid} />
            </label>
            <label className="policy-slider">
              ปรับสัดส่วนสินค้าใหม่
              <input type="range" min="0" max="100" value={mixValid ? percent : 0} onChange={e => edit({ ...draft, newProductPercent: e.target.valueAsNumber })} />
            </label>
            {!mixValid && <p role="alert">กรอกสัดส่วนเป็นจำนวนเต็มระหว่าง 0 ถึง 100</p>}
            {mixValid && (
              <>
                <div className="policy-mix-bar" aria-hidden="true"><span style={{ width: `${percent}%` }} /></div>
                <div className="policy-mix-counts" role="status">
                  <div><strong>สินค้าใหม่ {percent}%</strong><span>{newCount === null ? '—' : `${newCount} รายการ`}</span></div>
                  <div><strong>ใช้ซ้ำคะแนนสูง {100 - percent}%</strong><span>{newCount === null || target === null ? '—' : `${target - newCount} รายการ`}</span></div>
                </div>
                <p className="muted">{target !== null && `อิงเป้ารายวัน ${target} รายการ · `}ถ้ากลุ่มหนึ่งไม่พอ ให้เติมจากอีกกลุ่มที่ผ่านเกณฑ์โดยอัตโนมัติ</p>
              </>
            )}
          </>
        )}
      </fieldset>

      <fieldset className="policy-panel" disabled={disabled}>
        <legend>2. เงื่อนไขใช้ซ้ำและเวลาพักหลังโพสต์</legend>
        <div className="policy-reuse">
          <label>
            พักสินค้าก่อนใช้ในชุดใหม่ (ชั่วโมง)
            <input type="number" min="1" max="87600" step="1" value={draft.cooldownHours} onChange={e => edit({ ...draft, cooldownHours: Number(e.target.value) })} />
          </label>
          <div>
            <ThemeSwitch
              label="ไม่จำกัดชุดงานที่ใช้สินค้า"
              disabled={disabled}
              checked={draft.maxUseCycles === null}
              onClick={() => edit({ ...draft, maxUseCycles: draft.maxUseCycles === null ? 1 : null })}
            />{' '}
            ไม่จำกัดชุดงานที่ใช้สินค้า
          </div>
          {draft.maxUseCycles !== null && (
            <label>
              ใช้สินค้าได้สูงสุดกี่ชุดงาน รวมชุดแรก
              <input type="number" min="1" step="1" value={draft.maxUseCycles} onChange={e => edit({ ...draft, maxUseCycles: Number(e.target.value) })} />
            </label>
          )}
        </div>
        <p className="muted">
          {isV2
            ? 'โหมด sniper-v2 ถอดข้อจำกัด 10 สินค้า/ร้านออก และใช้คะแนน 5 เสาหลักพร้อม Hard Gates แทนทั้งสินค้าใหม่และใช้ซ้ำ'
            : 'หลังครบเวลาพัก สินค้าต้องมีข้อมูลสแกนที่เทียบได้ครบ 3 รอบ ฐานเทียบอย่างน้อย 10 สินค้า และยอดขายล่าสุดเพิ่มขึ้น'}
        </p>
      </fieldset>

      {isV2 ? (
        <>
          <fieldset className="policy-panel" disabled={disabled}>
            <legend>3. น้ำหนักคะแนน 5 เสาหลัก (Sniper Score v2)</legend>
            <div className="policy-v2-weights">
              {(Object.keys(v2Labels) as Array<keyof ScoreV2Weights>).map(k => (
                <label key={k} className="policy-weight-slider">
                  <span>{v2Labels[k]}: <strong>{v2Weights[k]}%</strong></span>
                  <div className="weight-input-row">
                    <input
                      type="range"
                      min="0"
                      max="100"
                      step="1"
                      aria-label={`สไลเดอร์ ${v2Labels[k]}`}
                      value={v2Weights[k]}
                      onChange={e => edit({ ...draft, v2Preset: null, v2Weights: { ...v2Weights, [k]: Number(e.target.value) } })}
                    />
                    <input
                      type="number"
                      min="0"
                      max="100"
                      step="1"
                      aria-label={v2Labels[k]}
                      value={v2Weights[k]}
                      onChange={e => edit({ ...draft, v2Preset: null, v2Weights: { ...v2Weights, [k]: Number(e.target.value) } })}
                    />
                  </div>
                </label>
              ))}
            </div>
            <p role="status">น้ำหนักรวม <strong>{v2Total}%</strong>{v2Total !== 100 ? ' · ต้องรวมเป็น 100%' : ' · ครบ 100% พร้อมบันทึก'}</p>
          </fieldset>

          <fieldset className="policy-panel" disabled={disabled}>
            <legend>4. เกณฑ์คัดกรองขั้นต่ำ (Hard Eligibility Gates)</legend>
            <div className="policy-gates-grid">
              <label>
                ค่าคอมขั้นต่ำ (%)
                <input
                  type="number"
                  min="0"
                  max="100"
                  step="0.5"
                  value={hardGates.minCommissionRateBps / 100}
                  onChange={e => edit({ ...draft, v2Preset: null, hardGates: { ...hardGates, minCommissionRateBps: Math.round(Number(e.target.value || 0) * 100) } })}
                />
              </label>
              <label>
                ฿/ออเดอร์ ขั้นต่ำ (บาท)
                <input
                  type="number"
                  min="0"
                  max="10000"
                  step="1"
                  value={hardGates.minEstCommThb}
                  onChange={e => edit({ ...draft, v2Preset: null, hardGates: { ...hardGates, minEstCommThb: Number(e.target.value || 0) } })}
                />
              </label>
              <label>
                ราคาต่ำสุด (บาท)
                <input
                  type="number"
                  min="0"
                  placeholder="ไม่จำกัด"
                  value={hardGates.minPrice ?? ''}
                  onChange={e => edit({ ...draft, v2Preset: null, hardGates: { ...hardGates, minPrice: e.target.value === '' ? null : Number(e.target.value) } })}
                />
              </label>
              <label>
                ราคาสูงสุด (บาท)
                <input
                  type="number"
                  min="0"
                  placeholder="ไม่จำกัด"
                  value={hardGates.maxPrice ?? ''}
                  onChange={e => edit({ ...draft, v2Preset: null, hardGates: { ...hardGates, maxPrice: e.target.value === '' ? null : Number(e.target.value) } })}
                />
              </label>
              <label>
                เรตติ้งขั้นต่ำ (ใช้เมื่อมี ≥ 5 รีวิว)
                <input
                  type="number"
                  min="0"
                  max="5"
                  step="0.1"
                  placeholder="ไม่จำกัด"
                  value={hardGates.minRating ?? ''}
                  onChange={e => edit({ ...draft, v2Preset: null, hardGates: { ...hardGates, minRating: e.target.value === '' ? null : Number(e.target.value) } })}
                />
              </label>
              <div className="scout-switch-item">
                <ThemeSwitch
                  label="ตัดสินค้าที่หมดสต็อก (stock = 0)"
                  disabled={disabled}
                  checked={hardGates.requireInStock}
                  onClick={() => edit({ ...draft, v2Preset: null, hardGates: { ...hardGates, requireInStock: !hardGates.requireInStock } })}
                />
                <span>ตัดสินค้าที่หมดสต็อก</span>
              </div>
            </div>
            {!gatesValid && <p role="alert">ราคาต่ำสุดต้องไม่เกินราคาสูงสุด</p>}
          </fieldset>
        </>
      ) : (
        <details className="policy-panel policy-advanced">
          <summary>3. น้ำหนักคะแนน Sniper Score</summary>
          <div className="policy-weights">
            {(Object.keys(v1Labels) as Array<keyof typeof v1Labels>).map(k => (
              <label key={k}>
                {v1Labels[k]} (%)
                <input
                  type="number"
                  disabled={disabled}
                  min="0"
                  max="100"
                  step="1"
                  value={draft.weights[k]}
                  onChange={e => edit({ ...draft, weights: { ...draft.weights, [k]: Number(e.target.value) } })}
                />
              </label>
            ))}
          </div>
          <p role="status">น้ำหนักรวม <strong>{v1Total}%</strong>{v1Total !== 100 ? ' · ต้องรวมเป็น 100%' : ''}</p>
        </details>
      )}

      <div className="policy-actions">
        <p className="muted">เลือกบันทึกเพื่อใช้ทันทีกับชุดวันนี้ (เฉพาะรายการที่ยังไม่ล็อกงานผลิต) หรือเริ่มใช้วันถัดไปเวลา 00:00 น.</p>
        <div className="button-row">
          <button disabled={disabled} onClick={() => edit(structuredClone(defaults))}>คืนค่าเริ่มต้นในฟอร์ม</button>
          <button disabled={disabled || !valid} onClick={() => void run('preview')}>ดูผลก่อนบันทึก (Top-10 Simulator)</button>
          <button className="workspace-primary" disabled={disabled || !valid} onClick={() => void run('save-now')}>บันทึกและใช้ทันทีวันนี้</button>
          <button className="workspace-primary" disabled={disabled || !valid || !preview} onClick={() => void run('save')}>บันทึกกฎ · เริ่มใช้วันถัดไปเวลาไทย</button>
        </div>
      </div>

      {preview && (
        <div className="policy-preview policy-panel" aria-label="ผลจำลอง Top-10 ก่อนบันทึก">
          <h3>Preview Top-10 จากสินค้า {preview.after.total} รายการ</h3>
          <p>เข้าเกณฑ์ {preview.before.summary.eligible} → {preview.after.summary.eligible}</p>
          {preview.allocation && (
            <p role="status">
              จำลองจากข้อมูลวันนี้ · ใหม่ {preview.allocation.projectedNew} · ใช้ซ้ำ {preview.allocation.projectedReuse} · ขาด {preview.allocation.shortage} จากเป้า {preview.allocation.target}
            </p>
          )}
          <div className="workspace-table-scroll">
            <table>
              <thead>
                <tr><th>อันดับเดิม → ใหม่</th><th>สินค้า</th><th>คะแนนเดิม → ใหม่</th><th>เงื่อนไข</th></tr>
              </thead>
              <tbody>
                {preview.after.items.slice(0, 10).map(r => {
                  const c = preview.comparisons.find(c => c.observationId === r.product.observationId);
                  const incomplete = !isV2 && r.group !== 'new' && Boolean(r.score && !r.score.complete);
                  return (
                    <tr key={r.product.observationId}>
                      <td>{c?.beforeRank ?? '—'} → {c?.afterRank ?? '—'}</td>
                      <td>{r.product.title}</td>
                      <td>{incomplete ? '—' : c?.beforeScore?.toFixed(1) ?? '—'} → {incomplete ? '—' : r.score?.score.toFixed(1) ?? '—'}</td>
                      <td>{c?.beforeEligible ? 'เข้าเกณฑ์' : c?.beforeReason ?? 'ยังไม่ผ่าน'} → {r.eligible ? 'เข้าเกณฑ์' : r.reasons[0]}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {error && (
        <p role="alert">
          <ErrorNotice message={error} />{' '}
          <button
            disabled={busy}
            onClick={() => {
              void api.scorePolicy().then(s => {
                setState(s);
                setDraft(draftOf(s.pending ?? s.active));
                setPreview(null);
                setError('');
              }).catch(e => setError(String(e)));
            }}
          >
            อ่านกฎล่าสุดแทนฟอร์มนี้
          </button>
        </p>
      )}
      {busy && <p role="status">กำลังประมวลผล…</p>}
      {notice && <p className="success" role="status">{notice}</p>}
    </section>
  );
}

export function DailyTargetEditor({ api, onSaved }: { api: LocalApi; onSaved?: () => void }) {
  const [count, setCount] = useState(20);
  const [current, setCurrent] = useState<number | null>(null);
  const [preview, setPreview] = useState<TargetPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useDraftGuard(current !== null && count !== current);
  useEffect(() => {
    let alive = true;
    void api.settings().then(s => { if (alive) { setCount(s.dailyTarget); setCurrent(s.dailyTarget); } }).catch(e => { if (alive) setError(String(e)); });
    return () => { alive = false; };
  }, [api]);
  async function run(apply: boolean) {
    setBusy(true);
    setError('');
    try {
      if (apply && preview) {
        const result = await api.applyTarget(preview, crypto.randomUUID());
        setCurrent(result.count);
        setPreview(null);
        onSaved?.();
      } else {
        setPreview(await api.targetPreview(count));
      }
    } catch (e) {
      setError(String(e));
      setPreview(null);
      void api.settings().then(s => setCurrent(s.dailyTarget)).catch(() => {});
    } finally {
      setBusy(false);
    }
  }
  useDrawerBusy(busy);
  return (
    <section className="daily-target-editor">
      <h2>เป้าคัดสินค้ารายวันและเพดานส่งต่อบัญชี</h2>
      <p>คัดสูงสุดและเพดานส่งต่อบัญชีใช้ค่าเดียวกัน · ปัจจุบัน {current ?? '—'} รายการ/วัน และ {current ?? '—'} คลิป/บัญชี/วัน (สูงสุดไม่เกินลิมิต Shopee 50 คลิป/บัญชี/วัน)</p>
      <label>
        เป้ารายวัน
        <input type="number" disabled={busy || current === null} min="1" max="50" step="1" value={count} onChange={e => { setCount(Number(e.target.value)); setPreview(null); }} />
      </label>
      <div className="button-row" aria-label="ค่าแนะนำเป้ารายวัน">
        {[15, 20, 30, 45, 50].map(preset => (
          <button key={preset} type="button" disabled={busy || current === null} onClick={() => { setCount(preset); setPreview(null); }}>
            {preset} คลิป{preset === 45 ? ' (แนะนำ)' : preset === 50 ? ' (เพดาน Shopee)' : ''}
          </button>
        ))}
      </div>
      <button disabled={busy || current === null || !Number.isInteger(count) || count < 1 || count > 50} onClick={() => void run(false)}>ตรวจผลกระทบ</button>
      {preview && (
        <div role="status">
          <p>เพิ่ม {preview.addProducts} สินค้า · พัก {preview.holdProducts} สินค้า / {preview.holdJobs} งาน · รักษา {preview.preserveProducts} สินค้า</p>
          <p>ชุดวันนี้จะมี {preview.resultCount} / {preview.count} สินค้า{preview.resultCount > preview.count ? ' · งานที่เริ่มแล้วเกินเป้า หยุดรับงานใหม่' : ''}</p>
          <button disabled={busy} onClick={() => void run(true)}>บันทึก · มีผลวันนี้</button>
        </div>
      )}
      {error && <p role="alert"><ErrorNotice message={error} /></p>}
    </section>
  );
}
