import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { displayDate } from '../display-time';
import type { LiteDailyPoint } from '../../../src/analytics/lite-types';
import { formatInt } from './analytics-model';

interface TrendChartProps {
  daily: LiteDailyPoint[];
  title: string;
  subtitle: string;
  highlightDate?: string | null;
}

function niceAxisMax(maxVal: number): number {
  if (maxVal <= 4) return 4;
  if (maxVal <= 6) return 6;
  if (maxVal <= 8) return 8;
  if (maxVal <= 10) return 10;
  const magnitude = 10 ** Math.floor(Math.log10(maxVal));
  const scaled = maxVal / magnitude;
  // Always yield an even ceiling so midTick = axisMax / 2 is an exact integer aligned with the 50% gridline.
  const step = scaled <= 1 ? 1
    : scaled <= 1.2 ? 1.2
      : scaled <= 1.6 ? 1.6
        : scaled <= 2 ? 2
          : scaled <= 3 ? 3
            : scaled <= 4 ? 4
              : scaled <= 5 ? 5
                : scaled <= 6 ? 6
                  : scaled <= 8 ? 8
                    : 10;
  return Math.ceil(step * magnitude);
}

function shortThaiDate(isoDay: string): string {
  const parts = isoDay.split('-');
  return parts.length === 3 ? `${parts[2]}/${parts[1]}` : isoDay;
}

export const TrendChart = memo(function TrendChart({
  daily,
  title,
  subtitle,
  highlightDate,
}: TrendChartProps) {
  const [showTable, setShowTable] = useState(false);
  const [containerWidth, setContainerWidth] = useState(0);
  const [activeIndex, setActiveIndex] = useState<number>(() => {
    if (!daily.length) return -1;
    if (highlightDate) {
      const idx = daily.findIndex(d => d.date === highlightDate);
      if (idx >= 0) return idx;
    }
    return daily.length - 1;
  });
  const scrollRef = useRef<HTMLDivElement>(null);
  const slotRefs = useRef<Array<SVGGElement | null>>([]);

  const hasAnyData = daily.length > 0 && daily.some(d => d.uploaded !== null || d.produced !== null);

  useEffect(() => {
    if (!daily.length) {
      setActiveIndex(-1);
      return;
    }
    if (highlightDate) {
      const idx = daily.findIndex(d => d.date === highlightDate);
      if (idx >= 0) {
        setActiveIndex(idx);
        return;
      }
    }
    setActiveIndex(daily.length - 1);
  }, [daily, highlightDate]);

  // Measure chart container so <=7d fits 1:1 on narrow mobile viewports without horizontal overflow.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => {
      const width = Math.floor(el.clientWidth);
      if (width > 0) setContainerWidth(prev => (prev === width ? prev : width));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasAnyData]);

  const maxRaw = Math.max(0, ...daily.flatMap(d => [d.produced ?? 0, d.uploaded ?? 0]));
  const axisMax = niceAxisMax(maxRaw);
  const midTick = Math.round(axisMax / 2);

  const count = daily.length;
  const effectiveContainer = containerWidth > 0 ? containerWidth : 860;
  const isNarrow = effectiveContainer < 480;
  const padLeft = isNarrow
    ? Math.max(28, axisMax.toLocaleString('th-TH').length * 7 + 10)
    : Math.max(42, axisMax.toLocaleString('th-TH').length * 8 + 14);
  const padRight = isNarrow ? 8 : 18;
  const padTop = isNarrow ? 22 : 26;
  const plotHeight = isNarrow ? 150 : 166;
  const padBottom = isNarrow ? 28 : 32;
  const chartHeight = padTop + plotHeight + padBottom;
  const minSlotWidth = count <= 7 ? 0 : count <= 14 ? (isNarrow ? 38 : 44) : count <= 31 ? 34 : 26;
  const minRequiredWidth = minSlotWidth > 0 ? padLeft + padRight + count * minSlotWidth : 0;
  const chartWidth = Math.max(effectiveContainer, minRequiredWidth);
  const isScrollable = chartWidth > effectiveContainer + 1;
  const innerWidth = Math.max(1, chartWidth - padLeft - padRight);
  const actualSlot = count > 0 ? innerWidth / count : 80;
  const pairGap = actualSlot >= 70 ? 8 : actualSlot >= 48 ? 5 : actualSlot >= 34 ? 3 : 2;
  const slotPadding = actualSlot >= 90 ? 28 : actualSlot >= 56 ? 16 : actualSlot >= 36 ? 10 : 6;
  const barWidth = Math.max(6, Math.min(28, Math.floor((actualSlot - slotPadding - pairGap) / 2)));
  const minLabelStride = actualSlot < 34 ? 2 : 1;
  const labelStride = Math.max(minLabelStride, count <= 10 ? 1 : count <= 20 ? 2 : count <= 35 ? 3 : 5);
  const axisFontSize = isNarrow ? 10 : 11;
  const maxLabelChars = axisMax.toLocaleString('th-TH').length;
  const minBarLabelSpace = Math.ceil(maxLabelChars * axisFontSize * 0.58 + 3);
  const showBarValues = count <= 14 && barWidth >= 10 && barWidth + pairGap >= minBarLabelSpace;

  // Auto-scroll wide charts to the most recent dates on the right; reset to 0 when chart fits cleanly.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (el.scrollWidth > el.clientWidth + 1) {
      el.scrollLeft = el.scrollWidth - el.clientWidth;
    } else {
      el.scrollLeft = 0;
    }
  }, [daily, chartWidth, containerWidth]);

  const activePoint = activeIndex >= 0 && activeIndex < daily.length ? daily[activeIndex]! : null;

  const moveFocus = (nextIndex: number) => {
    const clamped = Math.max(0, Math.min(count - 1, nextIndex));
    setActiveIndex(clamped);
    const node = slotRefs.current[clamped];
    if (node) {
      node.focus();
      node.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    }
  };

  return (
    <section className="an-panel" aria-label="แนวโน้มรายวัน">
      <div className="an-panel-head">
        <div>
          <h2>{title}</h2>
          <p className="an-muted">
            {subtitle}
            {isScrollable ? ' · เลื่อนแนวนอนเพื่อดูวันย้อนหลัง' : ''}
          </p>
        </div>
        <div className="an-chart-controls">
          <div className="an-legend" aria-label="คำอธิบายสีกราฟ">
            <span><i className="an-dot an-dot-produced" aria-hidden="true" /> ผลิตผ่าน</span>
            <span><i className="an-dot an-dot-uploaded" aria-hidden="true" /> อัปโหลดสำเร็จ</span>
          </div>
          {hasAnyData && (
            <button
              type="button"
              className="an-btn-subtle"
              aria-pressed={showTable}
              onClick={() => setShowTable(v => !v)}
            >
              {showTable ? 'ซ่อนตารางรายวัน' : 'ดูแบบตาราง'}
            </button>
          )}
        </div>
      </div>

      {!hasAnyData ? (
        <div className="an-empty-box">
          <p>ยังไม่มีข้อมูลแนวโน้มในช่วงเวลาที่เลือก</p>
        </div>
      ) : (
        <>
          {activePoint && (
            <div className="an-chart-readout" role="status" aria-live="polite">
              <span className="an-readout-date">วันที่ {displayDate(activePoint.date)}</span>
              <span className="an-readout-sep" aria-hidden="true">·</span>
              <span className="an-readout-item">
                <i className="an-dot an-dot-produced" aria-hidden="true" />
                ผลิตผ่าน <strong>{formatInt(activePoint.produced)}</strong> คลิป
              </span>
              <span className="an-readout-sep" aria-hidden="true">·</span>
              <span className="an-readout-item">
                <i className="an-dot an-dot-uploaded" aria-hidden="true" />
                อัปโหลดสำเร็จ <strong>{formatInt(activePoint.uploaded)}</strong> คลิป
              </span>
            </div>
          )}

          <div className="an-chart-scroll" ref={scrollRef}>
            <svg
              className={isScrollable ? 'an-chart-svg an-chart-svg-wide' : 'an-chart-svg'}
              style={{ width: `${chartWidth}px`, minWidth: `${chartWidth}px`, height: `${chartHeight}px` }}
              viewBox={`0 0 ${chartWidth} ${chartHeight}`}
              role="img"
              aria-label={`${title} ช่วง ${daily[0]?.date ?? ''} ถึง ${daily.at(-1)?.date ?? ''}`}
            >
              <defs>
                <linearGradient id="an-grad-produced" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#35E7FF" stopOpacity="0.96" />
                  <stop offset="100%" stopColor="#1B8DA8" stopOpacity="0.82" />
                </linearGradient>
                <linearGradient id="an-grad-uploaded" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#B7FF3C" stopOpacity="0.98" />
                  <stop offset="100%" stopColor="#5EC962" stopOpacity="0.88" />
                </linearGradient>
              </defs>

              {[
                { val: axisMax, y: padTop },
                { val: midTick, y: padTop + Math.round(plotHeight / 2) },
                { val: 0, y: padTop + plotHeight },
              ].map(tick => (
                <g key={tick.val} className="an-chart-yaxis">
                  <line
                    x1={padLeft}
                    y1={tick.y}
                    x2={chartWidth - padRight}
                    y2={tick.y}
                    stroke={tick.val === 0 ? '#324150' : '#202B36'}
                    strokeDasharray={tick.val === 0 ? undefined : '4 4'}
                    strokeWidth="1"
                  />
                  <text
                    x={padLeft - (isNarrow ? 6 : 8)}
                    y={tick.y + 4}
                    textAnchor="end"
                    fill="#95A4B5"
                    fontSize={axisFontSize}
                  >
                    {tick.val.toLocaleString('th-TH')}
                  </text>
                </g>
              ))}

              {daily.map((point, index) => {
                const slotX = padLeft + index * actualSlot;
                const centerX = slotX + actualSlot / 2;
                const groupWidth = barWidth * 2 + pairGap;
                const leftBarX = centerX - groupWidth / 2;
                const rightBarX = leftBarX + barWidth + pairGap;
                const isSelected = index === activeIndex;
                const isHighlighted = highlightDate === point.date;

                const prodVal = point.produced ?? 0;
                const uplVal = point.uploaded ?? 0;
                const prodH = prodVal > 0 ? Math.max(4, Math.round((prodVal / axisMax) * plotHeight)) : 2;
                const uplH = uplVal > 0 ? Math.max(4, Math.round((uplVal / axisMax) * plotHeight)) : 2;
                const prodY = padTop + plotHeight - prodH;
                const uplY = padTop + plotHeight - uplH;
                const highlightWidth = Math.min(Math.max(8, actualSlot - 4), Math.max(groupWidth + 80, 180));
                const highlightX = centerX - highlightWidth / 2;
                const farFromEdge = count - 1 - index >= Math.ceil(labelStride / 2);
                const showLabel = index === 0 || index === count - 1 || isHighlighted || (index % labelStride === 0 && farFromEdge);

                return (
                  <g
                    key={point.date}
                    ref={el => { slotRefs.current[index] = el; }}
                    className="an-chart-slot"
                    tabIndex={0}
                    role="button"
                    aria-label={`${displayDate(point.date)}: ผลิตผ่าน ${formatInt(point.produced)} คลิป, อัปโหลดสำเร็จ ${formatInt(point.uploaded)} คลิป`}
                    onMouseEnter={() => setActiveIndex(index)}
                    onFocus={() => setActiveIndex(index)}
                    onClick={() => setActiveIndex(index)}
                    onKeyDown={event => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        setActiveIndex(index);
                      } else if (event.key === 'ArrowLeft') {
                        event.preventDefault();
                        moveFocus(index - 1);
                      } else if (event.key === 'ArrowRight') {
                        event.preventDefault();
                        moveFocus(index + 1);
                      } else if (event.key === 'Home') {
                        event.preventDefault();
                        moveFocus(0);
                      } else if (event.key === 'End') {
                        event.preventDefault();
                        moveFocus(count - 1);
                      }
                    }}
                  >
                    <title>{`${displayDate(point.date)} · ผลิตผ่าน ${formatInt(point.produced)} คลิป · อัปโหลดสำเร็จ ${formatInt(point.uploaded)} คลิป`}</title>
                    {(isSelected || isHighlighted) && (
                      <rect
                        x={highlightX}
                        y={padTop}
                        width={highlightWidth}
                        height={plotHeight}
                        rx="6"
                        fill={isSelected ? 'rgba(183, 255, 60, 0.09)' : 'rgba(53, 231, 255, 0.05)'}
                        stroke={isSelected ? 'rgba(183, 255, 60, 0.32)' : 'none'}
                        strokeWidth="1"
                      />
                    )}
                    <rect
                      x={slotX}
                      y={padTop}
                      width={actualSlot}
                      height={plotHeight + padBottom}
                      fill="transparent"
                    />
                    {point.produced !== null && (
                      <>
                        <rect
                          x={leftBarX}
                          y={prodY}
                          width={barWidth}
                          height={prodH}
                          rx="4"
                          fill={prodVal > 0 ? 'url(#an-grad-produced)' : '#263240'}
                        />
                        {showBarValues && prodVal > 0 && (
                          <text
                            x={leftBarX + barWidth / 2}
                            y={prodY - 5}
                            textAnchor="middle"
                            fill="#7EE9FF"
                            fontSize={axisFontSize}
                            fontWeight="600"
                          >
                            {prodVal.toLocaleString('th-TH')}
                          </text>
                        )}
                      </>
                    )}
                    {point.uploaded !== null && (
                      <>
                        <rect
                          x={rightBarX}
                          y={uplY}
                          width={barWidth}
                          height={uplH}
                          rx="4"
                          fill={uplVal > 0 ? 'url(#an-grad-uploaded)' : '#263240'}
                        />
                        {showBarValues && uplVal > 0 && (
                          <text
                            x={rightBarX + barWidth / 2}
                            y={uplY - 5}
                            textAnchor="middle"
                            fill="#D9FF9C"
                            fontSize={axisFontSize}
                            fontWeight="700"
                          >
                            {uplVal.toLocaleString('th-TH')}
                          </text>
                        )}
                      </>
                    )}
                    {showLabel && (
                      <text
                        x={centerX}
                        y={chartHeight - 9}
                        textAnchor="middle"
                        fill={isSelected || isHighlighted ? '#E8EDF3' : '#95A4B5'}
                        fontWeight={isSelected || isHighlighted ? '700' : '400'}
                        fontSize={axisFontSize}
                      >
                        {shortThaiDate(point.date)}
                      </text>
                    )}
                  </g>
                );
              })}
            </svg>
          </div>

          {showTable && (
            <div className="an-table-scroll an-daily-table" tabIndex={0}>
              <table className="an-table" aria-label="ตารางสรุปรายวัน">
                <thead>
                  <tr>
                    <th>วันที่ (เวลาไทย)</th>
                    <th className="an-num">ผลิตผ่าน (คลิป)</th>
                    <th className="an-num">อัปโหลดสำเร็จ (คลิป)</th>
                  </tr>
                </thead>
                <tbody>
                  {[...daily].reverse().map(point => (
                    <tr key={point.date} className={highlightDate === point.date ? 'an-row-highlight' : undefined}>
                      <td>{displayDate(point.date)}</td>
                      <td className="an-num">{formatInt(point.produced)}</td>
                      <td className="an-num an-num-accent">{formatInt(point.uploaded)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </section>
  );
});
