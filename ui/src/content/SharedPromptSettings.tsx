import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { Channel, ContentApi } from './api';
import {
  MAX_PRODUCTION_PROMPT_BYTES,
  MAX_PRODUCTION_PROMPT_CODE_POINTS,
  productionPrompt,
  validateProductionPrompt,
} from '../../../src/content/prompt-presets';
import { renderProductionPrompt } from '../../../src/content/prompt-render';
import { useDraftGuard } from '../components/WorkspaceMotion';
import { STYLE_MARKER, parseStyleConfig } from '../../../src/content/prompt-style-config';
import { buildRoundOnePrompt } from '../../../src/content/round-one-template';
import {
  SHOPEE_COLOR_PALETTES,
  SHOPEE_COVER_ELEMENTS,
  SHOPEE_FX_ELEMENTS,
  SHOPEE_FX_PRESETS,
  SHOPEE_FX_PRESET_MAP,
  SHOPEE_TEMPLATE_VARIABLES,
  applyFullAutoStudioStyles,
  buildShopeeBlueprintSummary,
  defaultShopeePromptStudio,
  describeShopeeActiveFxSummary,
  hasLegacyShopeeDefaultTemplates,
  hasLegacyShopeeStyleAliases,
  hasNonDefaultStudioEffects,
  isCustomStudioMode,
  isShopeePromptStudio,
  parseShopeePromptStudio,
  previewShopeePrompts,
  resolveShopeeColorPalette,
  resolveShopeeCoverConfig,
  resolveShopeeCreativeFxConfig,
  resolveShopeeSpeechBudget,
  serializeShopeePromptStudio,
  type ShopeeCoverElementKey,
  type ShopeeFxElementKey,
  type ShopeeFxPresetId,
  type ShopeePromptStudio,
  type Turn,
} from '../../../src/content/shopee-prompt-studio';
import { StudioButton, StudioError, errorText } from './StudioPrimitives';

function editablePrompt(channel: Channel): string {
  const saved = channel.productionPrompt ? productionPrompt(channel).text : '';
  if (!saved || saved.includes(STYLE_MARKER)) {
    return serializeShopeePromptStudio(defaultShopeePromptStudio());
  }
  if (isShopeePromptStudio(saved) && (hasLegacyShopeeDefaultTemplates(saved) || hasLegacyShopeeStyleAliases(saved))) {
    return serializeShopeePromptStudio(parseShopeePromptStudio(saved));
  }
  return saved;
}

function PromptTabs({ label, labels, selectedIndex, onSelect, render }: {
  label: string;
  labels: readonly string[];
  selectedIndex?: number;
  onSelect?: (index: number) => void;
  render: (selected: number) => ReactNode;
}) {
  const id = useId();
  const [internalSelected, setInternalSelected] = useState(0);
  const selected = selectedIndex ?? internalSelected;
  const select = (next: number) => {
    setInternalSelected(next);
    onSelect?.(next);
  };
  return <>
    <div className="shopee-prompt-tabs" role="tablist" aria-label={label}>
      {labels.map((name, index) => <button
        key={name}
        id={`${id}-tab-${index}`}
        type="button"
        role="tab"
        tabIndex={selected === index ? 0 : -1}
        aria-selected={selected === index}
        aria-controls={`${id}-panel-${index}`}
        onClick={() => select(index)}
        onKeyDown={e => {
          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
          e.preventDefault();
          const next = e.key === 'Home' ? 0 : e.key === 'End' ? labels.length - 1
            : (index + (e.key === 'ArrowRight' ? 1 : labels.length - 1)) % labels.length;
          select(next);
          document.getElementById(`${id}-tab-${next}`)?.focus();
        }}
      >{name}</button>)}
    </div>
    {labels.map((name, index) => <div
      key={name}
      id={`${id}-panel-${index}`}
      role="tabpanel"
      tabIndex={0}
      hidden={selected !== index}
      aria-labelledby={`${id}-tab-${index}`}
    >{selected === index && render(index)}</div>)}
  </>;
}

const turns: readonly Turn[] = ['planning', 'cover', 'video'];
const turnLabels = ['1. วางแผน', '2. สร้างหน้าปก', '3. สร้างวิดีโอ'];

const RETIRED_KEY_LABELS: Record<string, string> = {
  cover_graphic_style: 'กราฟิกปก',
  video_graphic_density: 'ความแน่นเอฟเฟกต์',
  visual_style: 'สไตล์ภาพ',
  camera_style: 'มุมกล้อง',
  anti_repeat: 'ความหลากหลาย',
  script_length: 'ความยาวบทพูด',
  voice_pace_polish: 'เร่งกระชับเสียง',
  speech_tone: 'โทนพูด',
  voice_timbre: 'เนื้อเสียง',
  demo_action: 'ท่าสาธิต',
  closing_strategy: 'ปิดการขาย',
};
const RETIRED_UI_KEYS = new Set(Object.keys(RETIRED_KEY_LABELS));

const CURATED_PRESET_IDS: readonly ShopeeFxPresetId[] = [
  'auto',
  'luxury_glow_minimal',
  'handwritten_doodle',
  'clean_minimal',
  'pop_stickers_text',
  'tech_spec',
  'fresh_taste',
];

const CURATED_PRESET_LABELS: Record<Exclude<ShopeeFxPresetId, 'fx_icons_no_text' | 'clean_raw_ugc'>, { title: string; hint: string }> = {
  auto: { title: 'อัตโนมัติ (ตามสินค้า)', hint: 'AI จับสไตล์ตรงหมวด' },
  luxury_glow_minimal: { title: 'P1 · พรีเมียมหรู', hint: 'บิวตี้ · สกินแคร์ · เครื่องประดับ' },
  handwritten_doodle: { title: 'P2 · ลายมือป้ายยา', hint: 'แฟชั่น · รองเท้า · กระเป๋า' },
  clean_minimal: { title: 'P3 · มินิมอลคลีน', hint: 'ของแต่งบ้าน · โต๊ะทำงาน' },
  pop_stickers_text: { title: 'P4 · สดใสหยุดนิ้ว', hint: 'ของใช้ในบ้าน · สินค้าแมส' },
  tech_spec: { title: 'P5 · แคตตาล็อกสเปก', hint: 'แกดเจ็ต · เครื่องใช้ไฟฟ้า' },
  fresh_taste: { title: 'P6 · สายกินน่าอร่อย', hint: 'อาหาร · ขนม · เครื่องดื่ม' },
};

const CURATED_PALETTE_LABELS: Record<string, { title: string; hint: string }> = {
  auto: { title: 'Auto', hint: 'จับคู่ตามสินค้า' },
  warm_ivory: { title: 'C1 · ขาว-ทอง', hint: 'สินค้าเข้ม' },
  espresso_cream: { title: 'C2 · เอสเพรสโซ', hint: 'สินค้าขาว/ครีม' },
  berry_soft: { title: 'C3 · ขาว-ชมพู', hint: 'โทนชมพู/บิวตี้' },
  sage_fresh: { title: 'C4 · ขาว-เหลือง', hint: 'เขียว/อาหาร' },
  cyber_slate: { title: 'C5 · ขาว-ไซอัน', hint: 'ฟ้า/แกดเจ็ต' },
  contrast_lock: { title: 'C6 · ขาว-เหลืองคม', hint: 'หลากสี/ขายไว' },
};

type OptionChoice = { readonly value: string; readonly label: string };

const PRESENCE_CHOICES: readonly OptionChoice[] = [
  { value: 'auto', label: 'อัตโนมัติ' },
  { value: 'presenter', label: 'เห็นผู้รีวิว' },
  { value: 'hands', label: 'เห็นเฉพาะมือ' },
  { value: 'detail', label: 'โฟกัสจุดใช้งาน/เท้า' },
  { value: 'product', label: 'เห็นเฉพาะสินค้า' },
];

const SCENE_CHOICES: readonly OptionChoice[] = [
  { value: 'auto', label: 'อัตโนมัติ' },
  { value: 'home', label: 'ในบ้าน' },
  { value: 'outside', label: 'กลางแจ้ง' },
  { value: 'custom', label: 'ระบุฉากเอง' },
];

const LEGACY_SCENE_LABELS: Record<string, string> = {
  kitchen: 'ห้องครัว/โต๊ะอาหาร (เดิม)',
  vanity: 'โต๊ะเครื่องแป้ง (เดิม)',
  desk: 'โต๊ะทำงาน (เดิม)',
  live: 'โต๊ะไลฟ์ (เดิม)',
};

const VOICE_DELIVERY_CHOICES: readonly OptionChoice[] = [
  { value: 'auto', label: 'อัตโนมัติ (ตามสินค้า)' },
  { value: 'lip_sync', label: 'พูดหน้ากล้อง' },
  { value: 'voiceover', label: 'เสียงพากย์' },
];

const BGM_CHOICES: readonly OptionChoice[] = [
  { value: 'auto', label: 'อัตโนมัติ' },
  { value: 'upbeat', label: 'มีเพลงสนุก' },
  { value: 'none', label: 'ไม่มีเพลง' },
];

const SPEAKING_PACE_CHOICES: readonly OptionChoice[] = [
  { value: 'auto', label: 'อัตโนมัติ · กระชับพอดี 10 วินาที' },
  { value: 'normal', label: 'ปกติ · ฟังสบาย (~4.2 พยางค์/วิ)' },
  { value: 'brisk', label: 'กระชับ · จังหวะป้ายยา (~4.9 พยางค์/วิ)' },
  { value: 'creator_fast', label: 'เร็วป้ายยา · ฉับไวหยุดนิ้ว (~5.8 พยางค์/วิ)' },
];

const VOICE_EMOTION_CHOICES: readonly OptionChoice[] = [
  { value: 'auto', label: 'อัตโนมัติ · อินเนอร์ตรงหมวดสินค้า' },
  { value: 'lively_bestie', label: 'สดใสป้ายยา · เน้นคำมีชีวิตชีวา' },
  { value: 'warm_genuine', label: 'คนใช้จริงอบอุ่น · จริงใจเล่าให้ฟัง' },
  { value: 'high_energy', label: 'ตื่นเต้นจัดเต็ม · ดึงหูตั้งแต่คำแรก' },
  { value: 'calm_trust', label: 'สุขุมน่าเชื่อถือ · ชัดถ้อยชัดคำ' },
];

const HOOK_CHOICES: readonly OptionChoice[] = [
  { value: 'auto', label: 'อัตโนมัติ · เลือก Hook ตามจุดขาย' },
  { value: 'problem', label: 'จี้จุดปัญหา (Pain Point)' },
  { value: 'bestie_paya', label: 'บอกต่อของเด็ด · ป้ายยาเพื่อน' },
  { value: 'detail', label: 'ซูมดีเทลตรงปก · โชว์วัสดุ' },
  { value: 'result', label: 'โชว์ผลลัพธ์จริงทันที' },
];

const LEGACY_HOOK_LABELS: Record<string, string> = {
  wow_surprise: 'ว้าวเกินคาด (เดิม)',
  shopper_warning: 'คำเตือนสายช้อป (เดิม)',
  question: 'เปิดด้วยคำถาม (เดิม)',
};

const ACCENT_CHOICES: readonly OptionChoice[] = [
  { value: 'auto', label: 'กลาง (ปกติ)' },
  { value: 'north', label: 'เหนือ' },
  { value: 'isan', label: 'อีสาน' },
  { value: 'south', label: 'ใต้' },
];

const COVER_MODE_CHOICES: readonly { value: 'graphic' | 'clean' | 'skip'; label: string }[] = [
  { value: 'graphic', label: 'ปกกราฟิก' },
  { value: 'clean', label: 'ภาพคลีน' },
  { value: 'skip', label: 'ข้ามปก' },
];

const COVER_ELEMENT_LABELS: Record<ShopeeCoverElementKey, string> = {
  cover_fx_headline: 'พาดหัว 0°',
  cover_fx_badge: 'ป้ายคำเสริม',
};

const FX_ELEMENT_LABELS: Record<ShopeeFxElementKey, string> = {
  video_fx_shimmer: 'ประกายแสง',
  video_fx_doodles: 'เส้นวาดชี้',
  video_fx_stickers: 'สติ๊กเกอร์/ไอคอน',
  video_scene_text: 'ข้อความสั้น 2–3 คำ',
};

function handleRadioGroupKeyDown(e: KeyboardEvent<HTMLElement>) {
  if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) return;
  const radios = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]:not(:disabled)'));
  if (!radios.length) return;
  const idx = radios.indexOf(document.activeElement as HTMLButtonElement);
  if (idx < 0) return;
  e.preventDefault();
  const next = e.key === 'Home' ? 0
    : e.key === 'End' ? radios.length - 1
      : (idx + (e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : radios.length - 1)) % radios.length;
  radios[next]?.click();
  radios[next]?.focus();
}

function renderPresetSvgIcon(presetId: ShopeeFxPresetId): ReactNode {
  switch (presetId) {
    case 'auto':
      return (
        <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M4 8V5.5A1.5 1.5 0 0 1 5.5 4H8M16 4h2.5A1.5 1.5 0 0 1 20 5.5V8M20 16v2.5a1.5 1.5 0 0 1-1.5 1.5H16M8 20H5.5A1.5 1.5 0 0 1 4 18.5V16" />
          <path d="M12 6.2 13.6 10.4 17.8 12l-4.2 1.6L12 17.8l-1.6-4.2L6.2 12l4.2-1.6L12 6.2Z" />
        </svg>
      );
    case 'luxury_glow_minimal':
      return (
        <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M6.8 4.8h10.4L20.5 9.6 12 19.5 3.5 9.6l3.3-4.8Z" />
          <path d="M3.5 9.6h17M12 4.8v14.7" />
        </svg>
      );
    case 'handwritten_doodle':
      return (
        <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="m15.2 4.3 4.5 4.5L9.2 19.3H4.7v-4.5L15.2 4.3Z" />
          <path d="m13.2 6.3 4.5 4.5" />
          <path d="M13.8 19.5c2.6 0 4.6-1.2 5.7-3.4" />
        </svg>
      );
    case 'clean_minimal':
      return (
        <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="4" y="5" width="16" height="14" rx="2.5" />
          <path d="M8 15h4.5M12.5 15l4-5" />
          <circle cx="17" cy="9.5" r="1.3" />
        </svg>
      );
    case 'pop_stickers_text':
      return (
        <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M4.5 7.5A2.5 2.5 0 0 1 7 5h10a2.5 2.5 0 0 1 2.5 2.5v6A2.5 2.5 0 0 1 17 16h-5.2L8 19.3V16H7a2.5 2.5 0 0 1-2.5-2.5v-6Z" />
          <path d="M8.8 9.4h6.4M8.8 12.4h4" />
        </svg>
      );
    case 'tech_spec':
      return (
        <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="6" y="6" width="12" height="12" rx="2" />
          <path d="M9.5 10h5M9.5 14h3M12 3v3M12 18v3M3 12h3M18 12h3" />
        </svg>
      );
    case 'fresh_taste':
      return (
        <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M5 13a7 7 0 0 0 14 0H5Z" />
          <path d="M9.5 6.5c0 1.4-1 2-1 3.3M14.5 5.5c0 1.6-1 2.2-1 3.8" />
        </svg>
      );
    default:
      return (
        <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="6.5" y="3" width="11" height="18" rx="2.4" />
          <circle cx="12" cy="11.2" r="2.6" />
        </svg>
      );
  }
}

function PillGroupField({
  label,
  name,
  value,
  options,
  disabled,
  onChange,
}: {
  label: string;
  name: string;
  value: string;
  options: readonly OptionChoice[];
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <fieldset className="shopee-pill-fieldset" disabled={disabled}>
      <legend>{label}</legend>
      <div className="shopee-style-pills">
        {options.map(option => (
          <label key={option.value}>
            <input
              type="radio"
              name={name}
              value={option.value}
              checked={value === option.value}
              onChange={() => onChange(option.value)}
            />
            <span>{option.label}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function SelectField({
  label,
  value,
  options,
  disabled,
  onChange,
}: {
  label: string;
  value: string;
  options: readonly OptionChoice[];
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const id = useId();
  return (
    <div className="shopee-select-field">
      <label htmlFor={id}>{label}</label>
      <select id={id} disabled={disabled} value={value} onChange={e => onChange(e.target.value)}>
        {options.map(option => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </div>
  );
}

function ShopeeBlueprintSummary({ studio, productName }: { studio: ShopeePromptStudio; productName: string }) {
  const stages = buildShopeeBlueprintSummary(studio, productName);
  return (
    <section className="shopee-blueprint-panel" aria-label="สรุปแผนคำสั่ง Meta AI รายจังหวะ">
      <div className="shopee-blueprint-grid">
        {stages.map(stage => (
          <article key={stage.turn} className={`shopee-blueprint-card is-${stage.turn}`}>
            <header className="shopee-blueprint-card-head">
              <span className="shopee-blueprint-badge">{stage.badge}</span>
              <small>{stage.windowLabel}</small>
            </header>
            <strong>{stage.title}</strong>
            <p>{stage.headline}</p>
            <ul>
              {stage.bullets.map(item => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </article>
        ))}
      </div>
    </section>
  );
}

function ShopeeStylePanel({ studio, disabled, onChange }: {
  studio: ShopeePromptStudio;
  disabled: boolean;
  onChange: (value: ShopeePromptStudio) => void;
}) {
  const customSceneId = useId();
  const customSceneErrId = useId();
  const lastActivePresetRef = useRef<Exclude<ShopeeFxPresetId, 'clean_raw_ugc'>>(
    studio.styles.video_fx_preset &&
      studio.styles.video_fx_preset !== 'clean_raw_ugc' &&
      SHOPEE_FX_PRESETS.some(p => p.id === studio.styles.video_fx_preset)
      ? (studio.styles.video_fx_preset as Exclude<ShopeeFxPresetId, 'clean_raw_ugc'>)
      : 'auto',
  );

  const customMode = isCustomStudioMode(studio.styles);
  const hasNonDefaultFx = hasNonDefaultStudioEffects(studio.styles);
  const activeLegacyLabels = [...RETIRED_UI_KEYS]
    .filter(k => {
      const val = studio.styles[k];
      return Boolean(val && val !== 'auto');
    })
    .map(k => RETIRED_KEY_LABELS[k] ?? k);

  const budget = resolveShopeeSpeechBudget(studio.styles);
  const fxCfg = resolveShopeeCreativeFxConfig(studio.styles);
  const coverCfg = resolveShopeeCoverConfig(studio.styles);
  const fxSummary = describeShopeeActiveFxSummary(fxCfg);
  const activeCoverMode: 'graphic' | 'clean' | 'skip' = coverCfg.skip ? 'skip' : coverCfg.cleanPhotoOnly ? 'clean' : 'graphic';
  const activePresetId = fxCfg.enabled ? fxCfg.preset : 'clean_raw_ugc';
  const colorCfg = resolveShopeeColorPalette(studio.styles);

  function setStudioMode(mode: 'auto' | 'custom') {
    if (mode === 'auto') {
      lastActivePresetRef.current = 'auto';
      onChange({ ...studio, styles: applyFullAutoStudioStyles(studio.styles, { resetEffects: false }) });
    } else {
      onChange({ ...studio, styles: { ...studio.styles, studio_mode: 'custom' } });
    }
  }

  function resetAllToFullAuto() {
    lastActivePresetRef.current = 'auto';
    onChange({ ...studio, styles: applyFullAutoStudioStyles(studio.styles, { resetEffects: true }) });
  }

  function clearRetiredLegacyKeys() {
    const nextStyles = { ...studio.styles };
    for (const k of RETIRED_UI_KEYS) nextStyles[k] = 'auto';
    onChange({ ...studio, styles: nextStyles });
  }

  function style(key: string, value: string) {
    const nextStyles = { ...studio.styles, [key]: value };
    if (key === 'color_palette' || key === 'video_fx_preset') {
      nextStyles.cover_graphic_style = 'auto';
      nextStyles.video_graphic_density = 'auto';
    } else if (key === 'speaking_pace') {
      nextStyles.script_length = 'auto';
      nextStyles.voice_pace_polish = 'auto';
    } else if (key === 'voice_emotion') {
      nextStyles.speech_tone = 'auto';
      nextStyles.voice_timbre = 'auto';
    } else if (key === 'presence_mode') {
      nextStyles.demo_action = 'auto';
    } else if (key === 'scene_context') {
      nextStyles.visual_style = 'auto';
      nextStyles.camera_style = 'auto';
      nextStyles.anti_repeat = 'auto';
    } else if (key === 'hook_angle') {
      nextStyles.closing_strategy = 'auto';
    }
    onChange({ ...studio, styles: nextStyles });
  }

  function setCoverMode(mode: 'graphic' | 'clean' | 'skip') {
    const nextStyles: Record<string, string> = { ...studio.styles, cover_graphic_style: 'auto' };
    if (!customMode) nextStyles.studio_mode = 'auto';
    if (mode === 'skip') {
      nextStyles.cover_richness = 'skip';
    } else if (mode === 'clean') {
      nextStyles.cover_richness = 'clean';
      nextStyles.cover_fx_headline = 'off';
      nextStyles.cover_fx_badge = 'off';
    } else {
      nextStyles.cover_richness = 'auto';
      if (nextStyles.cover_fx_headline === 'off' && nextStyles.cover_fx_badge === 'off') {
        nextStyles.cover_fx_headline = 'auto';
        nextStyles.cover_fx_badge = 'auto';
      }
    }
    onChange({ ...studio, styles: nextStyles });
  }

  function toggleCoverElement(key: ShopeeCoverElementKey, nextOn: boolean) {
    const nextStyles: Record<string, string> = { ...studio.styles, cover_graphic_style: 'auto' };
    if (!customMode) nextStyles.studio_mode = 'auto';
    if (coverCfg.skip || coverCfg.cleanPhotoOnly) {
      if (!nextOn) return;
      nextStyles.cover_richness = 'auto';
      for (const el of SHOPEE_COVER_ELEMENTS) {
        nextStyles[el.key] = el.key === key ? 'on' : 'off';
      }
      onChange({ ...studio, styles: nextStyles });
      return;
    }
    const nextMap: Record<ShopeeCoverElementKey, boolean> = {
      cover_fx_headline: coverCfg.allowHeadline,
      cover_fx_badge: coverCfg.allowBadge,
    };
    nextMap[key] = nextOn;
    const anyOn = SHOPEE_COVER_ELEMENTS.some(el => nextMap[el.key]);
    if (!anyOn) {
      nextStyles.cover_richness = 'clean';
      for (const el of SHOPEE_COVER_ELEMENTS) nextStyles[el.key] = 'off';
    } else {
      nextStyles.cover_richness =
        nextStyles.cover_richness === 'clean' || nextStyles.cover_richness === 'skip'
          ? 'auto'
          : (nextStyles.cover_richness ?? 'auto');
      for (const el of SHOPEE_COVER_ELEMENTS) {
        if (el.key === key) {
          nextStyles[el.key] = nextMap[el.key] ? 'auto' : 'off';
        } else if (nextStyles[el.key] !== 'auto' && nextStyles[el.key] !== undefined) {
          nextStyles[el.key] = nextMap[el.key] ? 'on' : 'off';
        } else {
          nextStyles[el.key] = 'auto';
        }
      }
    }
    onChange({ ...studio, styles: nextStyles });
  }

  function selectPreset(presetId: ShopeeFxPresetId) {
    const nextStyles: Record<string, string> = {
      ...studio.styles,
      cover_graphic_style: 'auto',
      video_graphic_density: 'auto',
    };
    if (!customMode) nextStyles.studio_mode = 'auto';
    if (presetId === 'clean_raw_ugc') {
      const cur = studio.styles.video_fx_preset;
      if (customMode && cur && cur !== 'clean_raw_ugc' && SHOPEE_FX_PRESETS.some(p => p.id === cur)) {
        lastActivePresetRef.current = cur as Exclude<ShopeeFxPresetId, 'clean_raw_ugc'>;
      } else if (!customMode) {
        lastActivePresetRef.current = 'auto';
      }
      nextStyles.video_graphic_fx = 'off';
      nextStyles.video_fx_preset = 'clean_raw_ugc';
      for (const el of SHOPEE_FX_ELEMENTS) nextStyles[el.key] = 'off';
    } else if (presetId === 'auto') {
      lastActivePresetRef.current = 'auto';
      nextStyles.video_graphic_fx = 'auto';
      nextStyles.video_fx_preset = 'auto';
      for (const el of SHOPEE_FX_ELEMENTS) nextStyles[el.key] = 'auto';
    } else {
      lastActivePresetRef.current = presetId;
      nextStyles.video_graphic_fx = 'on';
      nextStyles.video_fx_preset = presetId;
      // Inherit the preset's clean defaults via 'auto' so returning to Full Auto later does not carry stale sub-locks
      for (const el of SHOPEE_FX_ELEMENTS) nextStyles[el.key] = 'auto';
    }
    onChange({ ...studio, styles: nextStyles });
  }

  function toggleMasterFx(enabled: boolean) {
    if (!enabled) {
      selectPreset('clean_raw_ugc');
    } else if (!customMode) {
      selectPreset('auto');
    } else {
      const restore = lastActivePresetRef.current === 'fx_icons_no_text' ? 'fx_icons_no_text' : (lastActivePresetRef.current || 'auto');
      selectPreset(restore);
    }
  }

  function toggleFxElement(key: ShopeeFxElementKey, nextOn: boolean) {
    const nextStyles: Record<string, string> = { ...studio.styles, video_graphic_density: 'auto' };
    if (!customMode) nextStyles.studio_mode = 'auto';
    if (!fxCfg.enabled) {
      if (!nextOn) return;
      nextStyles.video_graphic_fx = 'on';
      nextStyles.video_fx_preset = !customMode
        ? 'auto'
        : (lastActivePresetRef.current === 'fx_icons_no_text' ? 'auto' : (lastActivePresetRef.current || 'auto'));
      if (!customMode) lastActivePresetRef.current = 'auto';
      for (const el of SHOPEE_FX_ELEMENTS) {
        nextStyles[el.key] = el.key === key ? 'on' : 'off';
      }
      onChange({ ...studio, styles: nextStyles });
      return;
    }

    const nextMap: Record<ShopeeFxElementKey, boolean> = {
      video_fx_shimmer: fxCfg.allowShimmer,
      video_fx_doodles: fxCfg.allowDoodles,
      video_fx_stickers: fxCfg.allowStickers,
      video_scene_text: fxCfg.allowSceneText,
    };
    nextMap[key] = nextOn;

    const anyOn = SHOPEE_FX_ELEMENTS.some(el => nextMap[el.key]);
    if (!anyOn) {
      const cur = studio.styles.video_fx_preset;
      if (customMode && cur && cur !== 'clean_raw_ugc' && SHOPEE_FX_PRESETS.some(p => p.id === cur)) {
        lastActivePresetRef.current = cur as Exclude<ShopeeFxPresetId, 'clean_raw_ugc'>;
      } else if (!customMode) {
        lastActivePresetRef.current = 'auto';
      }
      nextStyles.video_graphic_fx = 'off';
      nextStyles.video_fx_preset = 'clean_raw_ugc';
      for (const el of SHOPEE_FX_ELEMENTS) nextStyles[el.key] = 'off';
    } else {
      if (key === 'video_scene_text' && nextOn && nextStyles.video_fx_preset === 'fx_icons_no_text') {
        nextStyles.video_fx_preset = 'auto';
      } else if (!nextStyles.video_fx_preset || nextStyles.video_fx_preset === 'clean_raw_ugc') {
        nextStyles.video_fx_preset = !customMode ? 'auto' : (lastActivePresetRef.current || 'auto');
      }
      const presetKey = (nextStyles.video_fx_preset || 'auto') as ShopeeFxPresetId;
      const presetDefaults = (SHOPEE_FX_PRESET_MAP[presetKey] ?? SHOPEE_FX_PRESET_MAP.auto).defaults;
      const fxKeyToDefault: Record<ShopeeFxElementKey, boolean> = {
        video_fx_shimmer: presetDefaults.shimmer,
        video_fx_doodles: presetDefaults.doodles,
        video_fx_stickers: presetDefaults.stickers,
        video_scene_text: presetDefaults.sceneText,
      };
      for (const el of SHOPEE_FX_ELEMENTS) {
        if (el.key === key) {
          nextStyles[el.key] = nextMap[el.key] === fxKeyToDefault[el.key] ? 'auto' : (nextMap[el.key] ? 'on' : 'off');
        } else if (nextStyles[el.key] !== 'auto' && nextStyles[el.key] !== undefined) {
          nextStyles[el.key] = nextMap[el.key] ? 'on' : 'off';
        } else {
          nextStyles[el.key] = 'auto';
        }
      }
      const allAuto = SHOPEE_FX_ELEMENTS.every(el => nextStyles[el.key] === 'auto');
      nextStyles.video_graphic_fx = allAuto && (!customMode || presetKey === 'auto') ? 'auto' : 'on';
    }
    onChange({ ...studio, styles: nextStyles });
  }

  const savedScene = studio.styles.scene_context ?? 'auto';
  const sceneOptions: OptionChoice[] = LEGACY_SCENE_LABELS[savedScene]
    ? [...SCENE_CHOICES.slice(0, 3), { value: savedScene, label: LEGACY_SCENE_LABELS[savedScene]! }, SCENE_CHOICES[3]!]
    : [...SCENE_CHOICES];
  const customSceneMissing = savedScene === 'custom' && !(studio.styles.custom_scene ?? '').trim();

  const savedHook = studio.styles.hook_angle ?? 'auto';
  const hookOptions: OptionChoice[] = LEGACY_HOOK_LABELS[savedHook]
    ? [...HOOK_CHOICES, { value: savedHook, label: LEGACY_HOOK_LABELS[savedHook]! }]
    : [...HOOK_CHOICES];

  const curatedPresets = SHOPEE_FX_PRESETS.filter(p => CURATED_PRESET_IDS.includes(p.id));
  const spokenPriceOn = studio.styles.spoken_price === 'title_only';
  const badgePriceOn = studio.styles.price_badge_mode === 'title_only';
  const coverPriceLocked = coverCfg.skip || coverCfg.cleanPhotoOnly;
  const coverPriceDisabled = disabled || coverPriceLocked;
  const autoFxLabel = !fxCfg.enabled
    ? 'ปิด · คลิปคลีนธรรมชาติ'
    : fxSummary.activeCount < 4
      ? `เปิด ${fxSummary.activeCount}/4 · ${fxCfg.allowSceneText ? 'ตัดบางลูกเล่น' : 'ปลอดข้อความลอย'}`
      : fxSummary.stageTitle.replace(/^เปิด · /, '');

  return (
    <section className="shopee-style-panel" aria-label="ตั้งค่าสไตล์การผลิต">
      <div className="shopee-style-title-row">
        <div>
          <h4>ตั้งค่าสไตล์การผลิต</h4>
          <span className="shopee-header-sub">
            เลือกโหมดที่ต้องการ แล้วบันทึกได้ทันที
          </span>
        </div>
        {(customMode || hasNonDefaultFx || activeLegacyLabels.length > 0) && (
          <button
            type="button"
            className="shopee-reset-auto-btn"
            disabled={disabled}
            onClick={resetAllToFullAuto}
          >
            คืนค่าเริ่มต้น Full Auto
          </button>
        )}
      </div>

      <div
        className="shopee-mode-switcher"
        role="radiogroup"
        aria-label="โหมดสั่งงานการผลิต"
        onKeyDown={handleRadioGroupKeyDown}
      >
        <button
          type="button"
          role="radio"
          aria-checked={!customMode}
          disabled={disabled}
          data-studio-mode="auto"
          className={`shopee-mode-card${!customMode ? ' is-selected is-auto' : ''}`}
          onClick={() => setStudioMode('auto')}
        >
          <span className="shopee-mode-icon" aria-hidden="true">
            {renderPresetSvgIcon('auto')}
          </span>
          <span className="shopee-mode-copy">
            <span className="shopee-mode-title-line">
              <strong>อัตโนมัติ (Full Auto AI)</strong>
              <span className="shopee-fx-preset-badge is-lime">แนะนำ</span>
            </span>
            <small>AI เลือกพรีเซ็ต คู่สี มุมกล้อง และบทพูดให้ตรงกับสินค้าทุกชิ้นอัตโนมัติ</small>
          </span>
        </button>

        <button
          type="button"
          role="radio"
          aria-checked={customMode}
          disabled={disabled}
          data-studio-mode="custom"
          className={`shopee-mode-card${customMode ? ' is-selected is-custom' : ''}`}
          onClick={() => setStudioMode('custom')}
        >
          <span className="shopee-mode-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="M4 6h16M7 12h10M10 18h4" />
            </svg>
          </span>
          <span className="shopee-mode-copy">
            <span className="shopee-mode-title-line">
              <strong>กำหนดเอง (Custom)</strong>
            </span>
            <small>ตั้งค่าเฉพาะจุดใน 3 ขั้นตอน (สไตล์ · ภาพ · เสียง)</small>
          </span>
        </button>
      </div>

      {!customMode ? (
        <div className="shopee-auto-panel" role="region" aria-label="สรุปและปรับแต่งด่วนในโหมดอัตโนมัติ">
          <ul className="shopee-auto-summary">
            <li>
              <small>หน้าปก 3:4</small>
              <strong>{coverCfg.summaryTitle.replace(/^(เปิด|ปิด) · /, '')}</strong>
            </li>
            <li>
              <small>เอฟเฟกต์ 9:16</small>
              <strong>{autoFxLabel}</strong>
            </li>
            <li>
              <small>บทพูดไทย</small>
              <strong>{budget.targetMin}–{budget.targetMax} พยางค์ · ~10 วินาที</strong>
            </li>
          </ul>

          <div className="shopee-quick-bar">
            <div className="shopee-quick-group">
              <span className="shopee-quick-label">หน้าปกต้นคลิป</span>
              <div
                className="shopee-segmented"
                role="radiogroup"
                aria-label="หน้าปกต้นคลิป"
                onKeyDown={handleRadioGroupKeyDown}
              >
                {COVER_MODE_CHOICES.map(choice => (
                  <button
                    key={choice.value}
                    type="button"
                    role="radio"
                    aria-checked={activeCoverMode === choice.value}
                    disabled={disabled}
                    data-cover-mode={choice.value}
                    className={`shopee-seg-btn${activeCoverMode === choice.value ? ' is-active' : ''}`}
                    onClick={() => setCoverMode(choice.value)}
                  >
                    {choice.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="shopee-quick-switches">
              <button
                type="button"
                role="switch"
                aria-checked={fxCfg.enabled}
                aria-label="สวิตช์ลูกเล่นในวิดีโอ Meta AI"
                disabled={disabled}
                className={`shopee-chip-switch${fxCfg.enabled ? ' is-on' : ''}`}
                onClick={() => toggleMasterFx(!fxCfg.enabled)}
              >
                <span className="autopilot-switch-track" aria-hidden="true">
                  <span className="autopilot-switch-thumb" />
                </span>
                <span>เอฟเฟกต์ในคลิป</span>
              </button>

              <button
                type="button"
                role="switch"
                aria-checked={fxCfg.allowSceneText}
                aria-label="ข้อความสั้นในคลิป"
                data-fx-key="video_scene_text"
                disabled={disabled}
                className={`shopee-chip-switch${fxCfg.allowSceneText ? ' is-on' : ''}`}
                onClick={() => toggleFxElement('video_scene_text', !fxCfg.allowSceneText)}
              >
                <span className="autopilot-switch-track" aria-hidden="true">
                  <span className="autopilot-switch-thumb" />
                </span>
                <span>ข้อความสั้นในคลิป</span>
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div className="shopee-custom-steps" aria-label="ตั้งค่าแบบกำหนดเอง">
          {activeLegacyLabels.length > 0 && (
            <div className="shopee-legacy-note" role="status">
              <span>
                มีค่าปรับแต่งเสริมจากรุ่นก่อนยังทำงานร่วมอยู่: {activeLegacyLabels.join(' · ')}
              </span>
              <button type="button" className="shopee-text-btn" disabled={disabled} onClick={clearRetiredLegacyKeys}>
                ล้างค่าเสริมรุ่นเก่า
              </button>
            </div>
          )}

          {/* Step 1: Visual Style, Palette, Cover & Video FX */}
          <section className="shopee-step-card" aria-label="1. สไตล์หน้าปกและเอฟเฟกต์">
            <header className="shopee-step-head">
              <span className="shopee-step-badge">1</span>
              <div>
                <h5>สไตล์หน้าปก &amp; เอฟเฟกต์</h5>
                <small>เลือกโทนสไตล์ คู่สี และองค์ประกอบที่ต้องการเปิดหรือปิด</small>
              </div>
            </header>

            <div className="shopee-step-subblock">
              <div className="shopee-subblock-head">
                <span className="shopee-subblock-title">พรีเซ็ตสไตล์ (ซิงก์ปก + คลิป)</span>
                {fxCfg.enabled && activePresetId === 'fx_icons_no_text' && (
                  <span className="shopee-resolved-pill is-on">โหมดเดิม: เอฟเฟกต์ล้วน (ปิดข้อความ)</span>
                )}
              </div>
              <div
                className="shopee-preset-grid"
                role="radiogroup"
                aria-label="พรีเซ็ตลูกเล่นวิดีโอ Meta AI"
                onKeyDown={handleRadioGroupKeyDown}
              >
                {curatedPresets.map(preset => {
                  const checked = fxCfg.enabled && activePresetId === preset.id;
                  const copy = CURATED_PRESET_LABELS[preset.id as keyof typeof CURATED_PRESET_LABELS];
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      role="radio"
                      aria-checked={checked}
                      disabled={disabled}
                      data-preset={preset.id}
                      data-accent={preset.accent}
                      className={`shopee-preset-tile${checked ? ' is-selected' : ''}`}
                      onClick={() => selectPreset(preset.id)}
                    >
                      <span className="shopee-preset-tile-icon" aria-hidden="true">
                        {renderPresetSvgIcon(preset.id)}
                      </span>
                      <span className="shopee-preset-tile-copy">
                        <strong>{copy.title}</strong>
                        <small>{copy.hint}</small>
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="shopee-step-subblock">
              <span className="shopee-subblock-title">คู่สีตัวอักษรตามสีสินค้า</span>
              <div
                className="shopee-palette-strip"
                role="radiogroup"
                aria-label="คู่สีตามสีสินค้าและแสงฉาก"
                onKeyDown={handleRadioGroupKeyDown}
              >
                {SHOPEE_COLOR_PALETTES.map(palette => {
                  const checked = colorCfg.mode === palette.id;
                  const copy = CURATED_PALETTE_LABELS[palette.id] ?? { title: palette.code, hint: palette.title };
                  return (
                    <button
                      key={palette.id}
                      type="button"
                      role="radio"
                      aria-checked={checked}
                      disabled={disabled}
                      data-palette={palette.id}
                      className={`shopee-palette-pill${checked ? ' is-selected' : ''}`}
                      onClick={() => style('color_palette', palette.id)}
                    >
                      <span className="shopee-color-dots" aria-hidden="true">
                        {palette.swatches.map((hex, idx) => (
                          <i key={`${palette.id}-${idx}`} style={{ backgroundColor: hex }} />
                        ))}
                      </span>
                      <span className="shopee-palette-copy">
                        <strong>{copy.title}</strong>
                        <small>{copy.hint}</small>
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="shopee-fx-split">
              <div className="shopee-fx-box">
                <div className="shopee-fx-box-head">
                  <span className="shopee-subblock-title">หน้าปกต้นคลิป (0.00–0.15s)</span>
                </div>
                <div
                  className="shopee-segmented"
                  role="radiogroup"
                  aria-label="หน้าปกต้นคลิป"
                  onKeyDown={handleRadioGroupKeyDown}
                >
                  {COVER_MODE_CHOICES.map(choice => (
                    <button
                      key={choice.value}
                      type="button"
                      role="radio"
                      aria-checked={activeCoverMode === choice.value}
                      disabled={disabled}
                      data-cover-mode={choice.value}
                      className={`shopee-seg-btn${activeCoverMode === choice.value ? ' is-active' : ''}`}
                      onClick={() => setCoverMode(choice.value)}
                    >
                      {choice.label}
                    </button>
                  ))}
                </div>
                {!coverCfg.skip && (
                  <div className="shopee-chip-row" role="group" aria-label="สวิตช์เปิด-ปิดองค์ประกอบหน้าปก">
                    {SHOPEE_COVER_ELEMENTS.map(el => {
                      const isOn = coverCfg[el.flag];
                      return (
                        <button
                          key={el.key}
                          type="button"
                          role="switch"
                          aria-checked={isOn}
                          data-cover-fx-key={el.key}
                          disabled={disabled}
                          className={`shopee-chip-switch${isOn ? ' is-on' : ''}`}
                          onClick={() => toggleCoverElement(el.key, !isOn)}
                        >
                          <span className="autopilot-switch-track" aria-hidden="true">
                            <span className="autopilot-switch-thumb" />
                          </span>
                          <span>{COVER_ELEMENT_LABELS[el.key]}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="shopee-fx-box">
                <div className="shopee-fx-box-head">
                  <span className="shopee-subblock-title">
                    เอฟเฟกต์ในคลิป ({fxCfg.enabled ? `เปิด ${fxSummary.activeCount}/4` : 'คลิปคลีน'})
                  </span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={fxCfg.enabled}
                    aria-label="สวิตช์ลูกเล่นในวิดีโอ Meta AI"
                    disabled={disabled}
                    className={`shopee-chip-switch is-compact${fxCfg.enabled ? ' is-on' : ''}`}
                    onClick={() => toggleMasterFx(!fxCfg.enabled)}
                  >
                    <span className="autopilot-switch-track" aria-hidden="true">
                      <span className="autopilot-switch-thumb" />
                    </span>
                    <span>{fxCfg.enabled ? 'เปิดอยู่' : 'ปิดทั้งหมด'}</span>
                  </button>
                </div>

                <div className="shopee-chip-row" role="group" aria-label="สวิตช์เปิด-ปิดเอฟเฟกต์รายตัว">
                  {SHOPEE_FX_ELEMENTS.map(el => {
                    const isOn = fxCfg[el.flag];
                    return (
                      <button
                        key={el.key}
                        type="button"
                        role="switch"
                        aria-checked={isOn}
                        data-fx-key={el.key}
                        disabled={disabled}
                        className={`shopee-chip-switch${isOn ? ' is-on' : ''}`}
                        onClick={() => toggleFxElement(el.key, !isOn)}
                      >
                        <span className="autopilot-switch-track" aria-hidden="true">
                          <span className="autopilot-switch-thumb" />
                        </span>
                        <span>{FX_ELEMENT_LABELS[el.key]}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </section>

          {/* Step 2: Framing & Scene */}
          <section className="shopee-step-card" aria-label="2. ภาพและฉากหลัง">
            <header className="shopee-step-head">
              <span className="shopee-step-badge">2</span>
              <div>
                <h5>ภาพ &amp; ฉากหลัง</h5>
                <small>ยึดรูปลักษณ์และโลโก้สินค้าจริงจาก PRODUCT_REFERENCE 100%</small>
              </div>
            </header>

            <div className="shopee-fields-grid">
              <PillGroupField
                label="ตัวละครและการนำเสนอ"
                name="presence_mode"
                value={studio.styles.presence_mode ?? 'auto'}
                options={PRESENCE_CHOICES}
                disabled={disabled}
                onChange={v => style('presence_mode', v)}
              />
              <div>
                <PillGroupField
                  label="ฉากสถานที่"
                  name="scene_context"
                  value={savedScene}
                  options={sceneOptions}
                  disabled={disabled}
                  onChange={v => style('scene_context', v)}
                />
                {savedScene === 'custom' && (
                  <div className="shopee-inline-input">
                    <label className="shopee-prompt-field" htmlFor={customSceneId}>
                      ฉากที่กำหนดเอง
                    </label>
                    <input
                      id={customSceneId}
                      required
                      disabled={disabled}
                      aria-invalid={customSceneMissing ? 'true' : undefined}
                      aria-describedby={customSceneMissing ? customSceneErrId : undefined}
                      value={studio.styles.custom_scene ?? ''}
                      maxLength={200}
                      placeholder="เช่น ห้องนั่งเล่นแสงธรรมชาติ / สวนริมบ้าน"
                      onChange={e => style('custom_scene', e.target.value)}
                    />
                    {customSceneMissing && (
                      <p id={customSceneErrId} className="field-error shopee-inline-err" role="alert">
                        ระบุฉากที่ต้องการก่อนบันทึก
                      </p>
                    )}
                  </div>
                )}
              </div>
            </div>
          </section>

          {/* Step 3: Voice, Script & Conversion */}
          <section className="shopee-step-card" aria-label="3. เสียง บทพูด และการปิดการขาย">
            <header className="shopee-step-head">
              <span className="shopee-step-badge">3</span>
              <div>
                <h5>เสียง บทพูด &amp; ราคา</h5>
                <small>คุมจังหวะพูดไทยให้จบพอดีภายในคลิป ~10 วินาที</small>
              </div>
              <span className="shopee-meter-pill" aria-label="งบพยางค์ปัจจุบัน">
                {budget.targetMin}–{budget.targetMax} พยางค์ · ~10 วิ
              </span>
            </header>

            <div className="shopee-fields-grid">
              <PillGroupField
                label="รูปแบบเสียง"
                name="voice_delivery"
                value={studio.styles.voice_delivery ?? 'auto'}
                options={VOICE_DELIVERY_CHOICES}
                disabled={disabled}
                onChange={v => style('voice_delivery', v)}
              />
              <PillGroupField
                label="เพลงประกอบ"
                name="bgm_style"
                value={studio.styles.bgm_style ?? 'auto'}
                options={BGM_CHOICES}
                disabled={disabled}
                onChange={v => style('bgm_style', v)}
              />
            </div>

            <div className="shopee-select-grid" aria-label="ปรับแต่งจังหวะและสไตล์เสียงพูด">
              <SelectField
                label="ความเร็วการพูด"
                value={studio.styles.speaking_pace ?? 'auto'}
                options={SPEAKING_PACE_CHOICES}
                disabled={disabled}
                onChange={v => style('speaking_pace', v)}
              />
              <SelectField
                label="โทนอารมณ์ผู้พูด"
                value={studio.styles.voice_emotion ?? 'auto'}
                options={VOICE_EMOTION_CHOICES}
                disabled={disabled}
                onChange={v => style('voice_emotion', v)}
              />
              <SelectField
                label="แนวเปิดคลิป (Hook)"
                value={savedHook}
                options={hookOptions}
                disabled={disabled}
                onChange={v => style('hook_angle', v)}
              />
              <SelectField
                label="สำเนียงภาษาไทย"
                value={studio.styles.thai_accent ?? 'auto'}
                options={ACCENT_CHOICES}
                disabled={disabled}
                onChange={v => style('thai_accent', v)}
              />
            </div>

            <div className="shopee-price-row" role="group" aria-label="ตัวเลือกราคาจากชื่อสินค้า">
              <span className="shopee-subblock-title">
                ราคา (ค่าเริ่มต้น: ไม่ระบุราคา)
                {(coverCfg.skip || coverCfg.cleanPhotoOnly) && (
                  <small className="shopee-inline-note"> · ป้ายราคาบนปกปิดอัตโนมัติเมื่อเลือกปกคลีน/ข้ามปก</small>
                )}
              </span>
              <div className="shopee-chip-row">
                <button
                  type="button"
                  role="switch"
                  aria-checked={spokenPriceOn}
                  disabled={disabled}
                  className={`shopee-chip-switch${spokenPriceOn ? ' is-on' : ''}`}
                  onClick={() => style('spoken_price', spokenPriceOn ? 'auto' : 'title_only')}
                >
                  <span className="autopilot-switch-track" aria-hidden="true">
                    <span className="autopilot-switch-thumb" />
                  </span>
                  <span>พูดราคาจากชื่อสินค้า</span>
                </button>
                <button
                  type="button"
                  role="switch"
                  aria-checked={!coverPriceLocked && badgePriceOn}
                  disabled={coverPriceDisabled}
                  className={`shopee-chip-switch${!coverPriceLocked && badgePriceOn ? ' is-on' : ''}`}
                  onClick={() => style('price_badge_mode', badgePriceOn ? 'auto' : 'title_only')}
                >
                  <span className="autopilot-switch-track" aria-hidden="true">
                    <span className="autopilot-switch-thumb" />
                  </span>
                  <span>ติดป้ายราคาบนปก</span>
                </button>
              </div>
            </div>
          </section>
        </div>
      )}
    </section>
  );
}

function PromptStudio({ studio, disabled, templateError, onChange, previewTitle, onPreviewTitleChange }: {
  studio: ShopeePromptStudio;
  disabled: boolean;
  templateError: string;
  onChange: (value: ShopeePromptStudio) => void;
  previewTitle: string;
  onPreviewTitleChange: (title: string) => void;
}) {
  const editor = useRef<HTMLTextAreaElement>(null);
  const templateErrId = useId();
  const defaults = defaultShopeePromptStudio().templates;
  const hasCustomNote = Boolean(studio.customNote.trim());
  const hasCustomTemplate = turns.some(t => studio.templates[t] !== defaults[t]);

  function edit(turn: Turn, template: string) {
    onChange({ ...studio, templates: { ...studio.templates, [turn]: template } });
  }
  function insert(turn: Turn, name: string) {
    const input = editor.current;
    if (!input) return;
    const token = `{{${name}}}`;
    const start = input.selectionStart;
    edit(turn, input.value.slice(0, start) + token + input.value.slice(input.selectionEnd));
    requestAnimationFrame(() => {
      if (editor.current !== input) return;
      input.focus();
      input.setSelectionRange(start + token.length, start + token.length);
    });
  }
  return (
    <details className="autopilot-preview-details shopee-prompt-studio">
      <summary>
        <span>ดูตัวอย่าง &amp; ปรับแต่ง Prompt ขั้นสูง</span>
        {(hasCustomNote || hasCustomTemplate) && (
          <span className="shopee-resolved-pill is-on">
            {[hasCustomNote ? 'มีคำสั่งเสริม' : null, hasCustomTemplate ? 'แม่แบบกำหนดเอง' : null].filter(Boolean).join(' · ')}
          </span>
        )}
      </summary>
      <label className="shopee-prompt-field">
        คำสั่งเสริมพิเศษสำหรับล็อตนี้ (ไม่บังคับ)
        <textarea
          rows={2}
          value={studio.customNote}
          disabled={disabled}
          placeholder="เช่น เน้นโชว์ดีเทลพื้นผิว หรือห้ามพูดคำว่าโปรโมชัน"
          onChange={e => onChange({ ...studio, customNote: e.target.value })}
        />
      </label>
      <PromptTabs
        label="Prompt Studio"
        labels={['แผน 3 จังหวะ', 'ตัวอย่างคำสั่ง', 'แก้ไขแม่แบบ']}
        render={mode => {
          if (mode === 0) {
            return <ShopeeBlueprintSummary studio={studio} productName={previewTitle} />;
          }
          return (
            <>
              {mode === 1 && (
                <label className="shopee-prompt-field">
                  ชื่อสินค้าสำหรับดูตัวอย่าง
                  <input value={previewTitle} onChange={e => onPreviewTitleChange(e.target.value)} />
                </label>
              )}
              <PromptTabs
                label="จังหวะคำสั่ง"
                labels={turnLabels}
                render={index => {
                  const turn = turns[index]!;
                  if (mode === 1) {
                    let preview = '';
                    try { preview = previewShopeePrompts(studio, previewTitle)[turn]; } catch (error) {
                      return <StudioError message={errorText(error)} />;
                    }
                    return (
                      <>
                        {turn !== 'planning' && (
                          <p className="shopee-prompt-hint">ใช้แผนตัวอย่างจากจังหวะที่ 1 เพื่อแสดงรูปแบบคำสั่ง</p>
                        )}
                        <pre className="studio-prompt" aria-label="ตัวอย่างคำสั่งที่จะส่งให้ Meta AI">
                          {preview || 'ข้ามการสร้างหน้าปกตามที่ตั้งไว้'}
                        </pre>
                      </>
                    );
                  }
                  return (
                    <>
                      <label className="shopee-prompt-field">
                        แม่แบบ {turnLabels[index]}
                        <textarea
                          key={turn}
                          ref={editor}
                          rows={10}
                          spellCheck={false}
                          disabled={disabled}
                          aria-invalid={templateError ? 'true' : undefined}
                          aria-describedby={templateError ? templateErrId : undefined}
                          value={studio.templates[turn]}
                          onChange={e => edit(turn, e.target.value)}
                        />
                      </label>
                      {templateError && (
                        <p id={templateErrId} className="field-error shopee-inline-err" role="alert">
                          {templateError}
                        </p>
                      )}
                      <div className="shopee-prompt-variables" role="group" aria-label="แทรกตัวแปร">
                        {SHOPEE_TEMPLATE_VARIABLES[turn].map(name => (
                          <StudioButton key={name} disabled={disabled} onClick={() => insert(turn, name)}>
                            {`{{${name}}}`}
                          </StudioButton>
                        ))}
                      </div>
                      <div className="autopilot-save-row">
                        <StudioButton
                          disabled={disabled}
                          onClick={() => onChange({ ...studio, templates: defaultShopeePromptStudio().templates })}
                        >
                          คืนค่าเริ่มต้นทั้งสามแม่แบบ
                        </StudioButton>
                      </div>
                    </>
                  );
                }}
              />
            </>
          );
        }}
      />
    </details>
  );
}

export function SharedPromptSettings({
  client,
  channels,
  fresh,
  onSaved,
  onBusy,
}: {
  client: ContentApi;
  channels: Channel[];
  fresh: boolean;
  onSaved: () => Promise<void> | void;
  onBusy?: (busy: boolean) => void;
}) {
  const [base, setBase] = useState<Channel | null>(null);
  const [text, setText] = useState('');
  const [title, setTitle] = useState('ชื่อสินค้าจริง');
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [reload, setReload] = useState(0);

  const anchorId = base?.id ?? channels[0]?.id ?? null;
  const anchor = channels.find(c => c.id === anchorId);
  const readyChannels = channels.filter(c => Boolean(c.presenterAssetId)).length;

  const dirty = !!base && text !== editablePrompt(base);
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  useDraftGuard(dirty);

  useEffect(() => {
    onBusy?.(busy);
    return () => onBusy?.(false);
  }, [busy, onBusy]);

  const baseRef = useRef(base);
  baseRef.current = base;
  const pending = useRef(false);
  const command = useRef({ body: '', key: '' });
  const lastReloadRef = useRef(reload);

  useEffect(() => {
    setBase(null);
    setText('');
    setLoaded(false);
    setConflict(false);
  }, [anchorId]);

  useEffect(() => {
    if (!anchorId) return;
    if (lastReloadRef.current === reload && baseRef.current?.id === anchorId && baseRef.current?.revision === anchor?.revision) {
      setLoaded(true);
      return;
    }
    lastReloadRef.current = reload;
    const controller = new AbortController();
    setLoaded(false);
    void client.api
      .request<Channel>('/api/v1/content/channels/' + encodeURIComponent(anchorId), {
        signal: controller.signal,
      })
      .then(channel => {
        if (controller.signal.aborted) return;
        const previous = baseRef.current;
        if (dirtyRef.current && previous && channel.revision !== previous.revision) {
          setConflict(true);
        } else {
          if (!dirtyRef.current) {
            setText(editablePrompt(channel));
            setConflict(false);
          }
          setBase(channel);
        }
        setLoaded(true);
        setError('');
      })
      .catch(e => {
        if (!controller.signal.aborted) setError(errorText(e));
      });
    return () => controller.abort();
  }, [client, anchorId, anchor?.revision, reload]);

  let invalid = '';
  let preview = '';
  let studio: ShopeePromptStudio | undefined;
  const promptCharacters = Array.from(text).length;
  const promptBytes = new TextEncoder().encode(text).length;
  if (base) {
    try {
      if (isShopeePromptStudio(text)) studio = parseShopeePromptStudio(text);
      validateProductionPrompt(text);
      if (!studio) preview = text.includes(STYLE_MARKER)
        ? buildRoundOnePrompt({ productName: title, channelName: 'ตัวอย่างช่อง', jobIndex: 1, styleConfig: parseStyleConfig(text) })
        : renderProductionPrompt(title, text);
    } catch (e) {
      invalid = errorText(e);
    }
  }

  function updateStudio(value: ShopeePromptStudio) {
    setText(serializeShopeePromptStudio(value));
    setMessage('');
  }

  const needsStudioSave =
    !base?.productionPrompt ||
    base.productionPrompt.text.includes(STYLE_MARKER) ||
    hasLegacyShopeeDefaultTemplates(base.productionPrompt.text) ||
    hasLegacyShopeeStyleAliases(base.productionPrompt.text);
  const canSave = dirty || (!!base && needsStudioSave && !!studio);
  const isCustomSceneInvalid = invalid === 'ระบุฉากที่ต้องการ';
  const showTopError = error || (invalid && !isCustomSceneInvalid ? invalid : '');
  const saveStatusText = invalid
    ? invalid
    : dirty
      ? 'มีการเปลี่ยนแปลงที่ยังไม่บันทึก'
      : canSave
        ? 'พร้อมบันทึกอัปเกรดเป็นแม่แบบ 3 จังหวะล่าสุด'
        : '';

  async function save() {
    if (pending.current || !base || !anchor || !fresh || !loaded || conflict || !canSave || invalid) return;
    pending.current = true;
    setBusy(true);
    setError('');
    setMessage('');
    const body = JSON.stringify({ revision: base.revision, productionPrompt: { preset: 'fashion-ugc', text } });
    if (command.current.body !== body) command.current = { body, key: crypto.randomUUID() };
    try {
      const saved = await client.api.request<Channel>(
        '/api/v1/content/channels/' + encodeURIComponent(base.id) + '/production-prompt',
        {
          method: 'PATCH',
          body,
          headers: { 'idempotency-key': command.current.key },
        },
      );
      setBase(saved);
      setText(editablePrompt(saved));
      setConflict(false);
      setMessage('บันทึกคำสั่งร่วมทุกช่องแล้ว');
      await onSaved();
    } catch (e) {
      setError(errorText(e));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return (
    <section className="production-shared-prompt" aria-label="ตั้งค่า คำสั่งผลิตวิดีโอร่วมทุกช่อง (Prompt)">
      <h3>คำสั่งผลิตวิดีโอร่วมทุกช่อง (Prompt)</h3>
      <p className="autopilot-subtitle">
        ตั้งค่าครั้งเดียวใช้ร่วมกันทุกช่อง · ยึดรูปทรงและโลโก้จริงตามภาพสินค้า PRODUCT_REFERENCE 100%
      </p>
      <StudioError message={showTopError} />
      {!anchorId ? (
        <p role="status">เพิ่มช่องในหน้าโทรศัพท์และช่องก่อนตั้งค่า Prompt</p>
      ) : (
        <>
          {base && !anchor && (
            <p role="alert">
              ช่องต้นทางไม่พร้อม ข้อความที่กำลังแก้ยังอยู่ · ปิดแล้วเปิดการตั้งค่าอีกครั้งเพื่อเลือกช่องที่ใช้อยู่
            </p>
          )}
          {(!loaded || !fresh) && (
            <p role="status">
              {loaded ? 'ข้อมูลความพร้อมยังไม่อัปเดต · รออ่านสถานะก่อนบันทึก' : 'กำลังอ่าน Prompt ที่บันทึกจริง…'}
            </p>
          )}
          {conflict && (
            <p role="alert">
              Prompt หรือโปรไฟล์ต้นทางเปลี่ยนแล้ว ข้อความที่กำลังแก้ยังอยู่{' '}
              <StudioButton
                disabled={busy}
                onClick={() => {
                  dirtyRef.current = false;
                  setBase(null);
                  setText('');
                  setConflict(false);
                  setReload(n => n + 1);
                }}
              >
                อ่านฉบับล่าสุดแทนฟอร์มนี้
              </StudioButton>
            </p>
          )}

          <div className="autopilot-console-card">
            <div className="autopilot-character-strip">
              <div className="autopilot-strip-main">
                <svg className="autopilot-icon" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                  <circle cx="10" cy="6.5" r="3.25" stroke="currentColor" strokeWidth="1.6" />
                  <path
                    d="M4.2 16.4c.7-2.7 2.9-4.2 5.8-4.2s5.1 1.5 5.8 4.2"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                  />
                </svg>
                <div className="autopilot-strip-copy">
                  <strong>รูปตัวละครประจำช่องพร้อมใช้ {readyChannels}/{channels.length} ช่อง</strong>
                  <span>ระบบจับคู่ชุดตัวละครให้สีตัดกับสินค้าอัตโนมัติ</span>
                </div>
              </div>
              <a
                className="autopilot-manage-link"
                href={anchorId ? '#devices/channel/' + encodeURIComponent(anchorId) : '#devices'}
              >
                จัดการรูปตัวละครประจำช่อง
              </a>
            </div>

            {studio ? <ShopeeStylePanel studio={studio} disabled={!loaded || busy} onChange={updateStudio} /> : base && (
              <div className="autopilot-upgrade-banner">
                <span>ใช้คำสั่งที่บันทึกไว้ หรือโหลดแม่แบบ Shopee Video 3 จังหวะเพื่อปรับก่อนบันทึก</span>
                <StudioButton disabled={!loaded || busy} onClick={() => updateStudio(defaultShopeePromptStudio())}>
                  โหลดแม่แบบ 3 จังหวะ
                </StudioButton>
              </div>
            )}
          </div>

          {studio ? (
            <PromptStudio
              studio={studio}
              disabled={!loaded || busy}
              templateError={invalid && !isCustomSceneInvalid ? invalid : ''}
              onChange={updateStudio}
              previewTitle={title}
              onPreviewTitleChange={setTitle}
            />
          ) : base && (
            <>
              <label className="autopilot-raw-prompt-label">
                {text.includes(STYLE_MARKER) ? 'แม่แบบเดิมและค่าตั้งค่าที่บันทึก' : 'คำสั่งร่วมทุกช่อง (Prompt)'}
                <textarea
                  aria-label="คำสั่งร่วมทุกช่อง (Prompt)"
                  rows={5}
                  spellCheck={false}
                  value={text}
                  disabled={busy}
                  onChange={e => { setText(e.target.value); setMessage(''); }}
                />
              </label>
              <details className="autopilot-preview-details">
                <summary>{text.includes(STYLE_MARKER) ? 'ดูตัวอย่าง Prompt รอบวิเคราะห์' : 'ดู Prompt จริงที่จะส่ง Meta'}</summary>
                <label>
                  ชื่อสินค้าสำหรับดู Prompt จริง
                  <input value={title} onChange={e => setTitle(e.target.value)} />
                </label>
                <pre className="studio-prompt" aria-label="Prompt จริงที่จะส่ง Meta">{preview}</pre>
              </details>
            </>
          )}

          <div className="autopilot-save-footer">
            <div className="autopilot-save-row">
              <StudioButton
                primary
                disabled={busy || !anchor || !loaded || !fresh || conflict || !canSave || !!invalid}
                onClick={() => void save()}
              >
                {busy ? 'กำลังบันทึก…' : studio ? 'บันทึกแม่แบบและสไตล์' : 'บันทึกคำสั่งร่วมทุกช่อง'}
              </StudioButton>
              {error && (
                <StudioButton disabled={busy} onClick={() => setReload(n => n + 1)}>
                  อ่านสถานะใหม่
                </StudioButton>
              )}
              {message && <p role="status">{message}</p>}
              {!message && saveStatusText && (
                <span className={`shopee-save-hint${invalid ? ' is-error' : ''}`} role={invalid ? 'status' : undefined}>
                  {saveStatusText}
                </span>
              )}
            </div>
            {base && (
              <div className="studio-prompt-tools">
                <small>
                  {promptCharacters.toLocaleString()}/{MAX_PRODUCTION_PROMPT_CODE_POINTS.toLocaleString()} ตัวอักษร ·{' '}
                  {(promptBytes / 1024).toFixed(1)}/{MAX_PRODUCTION_PROMPT_BYTES / 1024} KiB
                </small>
              </div>
            )}
          </div>
        </>
      )}
    </section>
  );
}
