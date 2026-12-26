import React, { useId, useMemo, useState } from 'react';

export interface TelemetryPoint {
  time: string;
  cpuUtil: number;
  gpuUtil: number;
  vramPct: number;
}

function buildSmoothPath(points: Array<{ x: number; y: number }>): string {
  if (points.length === 0) return '';
  if (points.length === 1) return `M ${points[0].x.toFixed(2)} ${points[0].y.toFixed(2)}`;
  let d = `M ${points[0].x.toFixed(2)} ${points[0].y.toFixed(2)}`;
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1];
    const curr = points[i];
    const cx = (prev.x + curr.x) / 2;
    d += ` C ${cx.toFixed(2)} ${prev.y.toFixed(2)}, ${cx.toFixed(2)} ${curr.y.toFixed(2)}, ${curr.x.toFixed(2)} ${curr.y.toFixed(2)}`;
  }
  return d;
}

export const GlassTelemetryChart: React.FC<{
  data: TelemetryPoint[];
  height?: number;
  showGpu?: boolean;
}> = ({ data, height = 120, showGpu = true }) => {
  const uid = useId().replace(/:/g, '');
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const viewW = 320;
  const viewH = height;
  const padT = 8;
  const padB = 8;
  const usableH = viewH - padT - padB;

  const computed = useMemo(() => {
    const count = Math.max(1, data.length);
    const stepX = count > 1 ? viewW / (count - 1) : 0;
    const cpuPts = data.map((p, i) => ({
      x: count === 1 ? viewW / 2 : i * stepX,
      y: padT + usableH * (1 - Math.max(0, Math.min(100, p.cpuUtil)) / 100),
    }));
    const gpuPts = data.map((p, i) => ({
      x: count === 1 ? viewW / 2 : i * stepX,
      y: padT + usableH * (1 - Math.max(0, Math.min(100, p.gpuUtil)) / 100),
    }));
    const vramPts = data.map((p, i) => ({
      x: count === 1 ? viewW / 2 : i * stepX,
      y: padT + usableH * (1 - Math.max(0, Math.min(100, p.vramPct)) / 100),
    }));
    const cpuLine = buildSmoothPath(cpuPts);
    const gpuLine = buildSmoothPath(gpuPts);
    const vramLine = buildSmoothPath(vramPts);
    const baseY = viewH - padB;
    const cpuArea =
      cpuPts.length > 1
        ? `${cpuLine} L ${cpuPts[cpuPts.length - 1].x.toFixed(2)} ${baseY} L ${cpuPts[0].x.toFixed(2)} ${baseY} Z`
        : '';
    const gpuArea =
      gpuPts.length > 1
        ? `${gpuLine} L ${gpuPts[gpuPts.length - 1].x.toFixed(2)} ${baseY} L ${gpuPts[0].x.toFixed(2)} ${baseY} Z`
        : '';
    const vramArea =
      vramPts.length > 1
        ? `${vramLine} L ${vramPts[vramPts.length - 1].x.toFixed(2)} ${baseY} L ${vramPts[0].x.toFixed(2)} ${baseY} Z`
        : '';
    return { cpuPts, gpuPts, vramPts, cpuLine, gpuLine, vramLine, cpuArea, gpuArea, vramArea };
  }, [data, usableH, viewH]);

  if (data.length === 0) return null;

  const hovered = hoverIdx !== null ? data[hoverIdx] : null;
  const hoveredCpuPt = hoverIdx !== null ? computed.cpuPts[hoverIdx] : null;
  const hoveredGpuPt = hoverIdx !== null ? computed.gpuPts[hoverIdx] : null;
  const hoveredVramPt = hoverIdx !== null ? computed.vramPts[hoverIdx] : null;

  const handleMouseMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || data.length === 0) return;
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const idx = Math.round(ratio * (data.length - 1));
    setHoverIdx(idx);
  };

  return (
    <div className="relative w-full select-none pt-1">
      <div className="mb-1.5 flex items-center justify-between text-[12.5px] text-[var(--text-muted)]">
        <div className="flex items-center gap-3">
          {showGpu && (
            <>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2 w-2 rounded-full bg-[var(--accent-primary)]" />
                GPU
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2 w-2 rounded-full bg-[var(--accent-emerald)]" />
                VRAM
              </span>
            </>
          )}
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-[var(--accent-violet)]" />
            CPU
          </span>
        </div>
        <span className="font-mono text-[12.5px]">
          {hovered ? hovered.time : `${data.length} pts`}
        </span>
      </div>

      <svg
        viewBox={`0 0 ${viewW} ${viewH}`}
        preserveAspectRatio="none"
        className="w-full overflow-visible"
        style={{ height }}
        onMouseMove={handleMouseMove}
        onMouseLeave={() => setHoverIdx(null)}
      >
        <defs>
          <linearGradient id={`cpuGrad-${uid}`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--accent-violet)" stopOpacity="0.28" />
            <stop offset="100%" stopColor="var(--accent-violet)" stopOpacity="0.01" />
          </linearGradient>
          <linearGradient id={`gpuGrad-${uid}`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--accent-primary)" stopOpacity="0.38" />
            <stop offset="100%" stopColor="var(--accent-primary)" stopOpacity="0.02" />
          </linearGradient>
          <linearGradient id={`vramGrad-${uid}`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--accent-emerald)" stopOpacity="0.30" />
            <stop offset="100%" stopColor="var(--accent-emerald)" stopOpacity="0.01" />
          </linearGradient>
        </defs>

        {[0.25, 0.5, 0.75].map((f) => {
          const y = padT + usableH * f;
          return (
            <line
              key={f}
              x1="0"
              x2={viewW}
              y1={y}
              y2={y}
              stroke="var(--chart-grid)"
              strokeDasharray="3 4"
              vectorEffect="non-scaling-stroke"
            />
          );
        })}

        {computed.cpuArea && <path d={computed.cpuArea} fill={`url(#cpuGrad-${uid})`} />}
        {showGpu && computed.vramArea && (
          <path d={computed.vramArea} fill={`url(#vramGrad-${uid})`} />
        )}
        {showGpu && computed.gpuArea && (
          <path d={computed.gpuArea} fill={`url(#gpuGrad-${uid})`} />
        )}

        {computed.cpuLine && (
          <path
            d={computed.cpuLine}
            fill="none"
            stroke="var(--accent-violet)"
            strokeWidth="2"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
        )}
        {showGpu && computed.vramLine && (
          <path
            d={computed.vramLine}
            fill="none"
            stroke="var(--accent-emerald)"
            strokeWidth="2"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
        )}
        {showGpu && computed.gpuLine && (
          <path
            d={computed.gpuLine}
            fill="none"
            stroke="var(--accent-primary)"
            strokeWidth="2.2"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
        )}

        {hoveredCpuPt && (
          <>
            <line
              x1={hoveredCpuPt.x}
              x2={hoveredCpuPt.x}
              y1={padT}
              y2={viewH - padB}
              stroke="var(--border-strong)"
              strokeDasharray="2 3"
              vectorEffect="non-scaling-stroke"
            />
            <circle
              cx={hoveredCpuPt.x}
              cy={hoveredCpuPt.y}
              r="3.8"
              fill="var(--accent-violet)"
              stroke="var(--bg-canvas)"
              strokeWidth="1.5"
            />
            {showGpu && hoveredVramPt && (
              <circle
                cx={hoveredVramPt.x}
                cy={hoveredVramPt.y}
                r="3.8"
                fill="var(--accent-emerald)"
                stroke="var(--bg-canvas)"
                strokeWidth="1.5"
              />
            )}
            {showGpu && hoveredGpuPt && (
              <circle
                cx={hoveredGpuPt.x}
                cy={hoveredGpuPt.y}
                r="4.2"
                fill="var(--accent-primary)"
                stroke="var(--bg-canvas)"
                strokeWidth="1.5"
              />
            )}
          </>
        )}
      </svg>

      {hovered && (
        <div className="glass-elevated pointer-events-none absolute right-0 top-7 rounded-xl px-2.5 py-1.5 font-mono text-[12.5px] leading-snug">
          {showGpu && (
            <>
              <div className="text-[var(--accent-primary)]">GPU {hovered.gpuUtil}%</div>
              <div className="text-[var(--accent-emerald)]">VRAM {hovered.vramPct}%</div>
            </>
          )}
          <div className="text-[var(--accent-violet)]">CPU {hovered.cpuUtil}%</div>
        </div>
      )}
    </div>
  );
};

export interface DailyBarPoint {
  date: string;
  ccu: number;
  hours?: number;
}

function formatLocalDay(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function normalizeBarSeries(raw: DailyBarPoint[]): DailyBarPoint[] {
  if (raw.length >= 7) {
    return raw.slice(-14);
  }
  const map = new Map<string, DailyBarPoint>();
  for (const item of raw) {
    map.set(item.date, item);
  }
  // Anchor trailing 7-day axis to latest data date (or today if empty)
  let anchor = new Date();
  if (raw.length > 0) {
    const latestStr = raw[raw.length - 1].date;
    const parts = latestStr.split('-').map(Number);
    if (parts.length === 3 && parts.every((n) => Number.isFinite(n))) {
      anchor = new Date(parts[0], parts[1] - 1, parts[2]);
    }
  }
  const out: DailyBarPoint[] = [];
  for (let i = 6; i >= 0; i--) {
    const dt = new Date(anchor);
    dt.setDate(anchor.getDate() - i);
    const key = formatLocalDay(dt);
    out.push(map.get(key) ?? { date: key, ccu: 0, hours: 0 });
  }
  return out;
}

/**
 * Pure SVG Liquid Glass bar chart.
 * Eliminates CSS flex percentage-height collapse bugs and scales accurately even for < 1 CU usage.
 */
export const GlassDailyBarChart: React.FC<{ data: DailyBarPoint[]; height?: number }> = ({
  data,
  height = 200,
}) => {
  const uid = useId().replace(/:/g, '');
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const series = useMemo(() => normalizeBarSeries(data), [data]);
  const hasAnyUsage = data.some((d) => d.ccu > 0);
  const maxVal = Math.max(0.1, ...series.map((d) => d.ccu));

  const viewW = 720;
  const viewH = height;
  const padL = 44;
  const padR = 16;
  const padT = 18;
  const padB = 34;
  const plotW = viewW - padL - padR;
  const plotH = viewH - padT - padB;
  const baseY = padT + plotH;

  const slotW = plotW / Math.max(1, series.length);
  const barW = Math.min(44, Math.max(16, slotW * 0.48));
  const hovered = hoverIdx !== null ? series[hoverIdx] : null;
  const yTicks = [1, 0.5, 0];

  return (
    <div className="relative w-full select-none">
      <svg
        viewBox={`0 0 ${viewW} ${viewH}`}
        className="w-full overflow-visible"
        style={{ height }}
        onMouseLeave={() => setHoverIdx(null)}
      >
        <defs>
          <linearGradient id={`barFill-${uid}`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--accent-primary)" stopOpacity="0.96" />
            <stop offset="100%" stopColor="var(--accent-primary-strong)" stopOpacity="0.34" />
          </linearGradient>
          <linearGradient id={`barFillActive-${uid}`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#9ee4ff" stopOpacity="1" />
            <stop offset="100%" stopColor="var(--accent-primary)" stopOpacity="0.58" />
          </linearGradient>
        </defs>

        {yTicks.map((ratio) => {
          const y = padT + plotH * (1 - ratio);
          const labelVal = maxVal * ratio;
          const label =
            labelVal === 0
              ? '0'
              : maxVal < 1
                ? labelVal.toFixed(2)
                : labelVal < 10
                  ? labelVal.toFixed(1)
                  : Math.round(labelVal).toString();
          return (
            <g key={ratio}>
              <line
                x1={padL}
                x2={viewW - padR}
                y1={y}
                y2={y}
                stroke="var(--chart-grid)"
                strokeDasharray={ratio === 0 ? undefined : '4 5'}
              />
              <text
                x={padL - 10}
                y={y + 4}
                textAnchor="end"
                fill="var(--text-muted)"
                fontSize="12"
                fontFamily="var(--font-mono)"
              >
                {label}
              </text>
            </g>
          );
        })}

        {series.map((item, idx) => {
          const cx = padL + slotW * idx + slotW / 2;
          const x = cx - barW / 2;
          const active = hoverIdx === idx;
          const hasValue = item.ccu > 0;
          const h = hasValue ? Math.max(8, (item.ccu / maxVal) * plotH) : 3;
          const y = baseY - h;
          const shortDate = item.date.length >= 5 ? item.date.slice(-5) : item.date;

          return (
            <g
              key={item.date}
              className="cursor-pointer"
              onMouseEnter={() => setHoverIdx(idx)}
            >
              {/* Wider invisible hit area for effortless hovering */}
              <rect x={padL + slotW * idx} y={padT} width={slotW} height={plotH + padB} fill="transparent" />

              {active && (
                <rect
                  x={x - 6}
                  y={padT}
                  width={barW + 12}
                  height={plotH}
                  rx="12"
                  fill="var(--glass-surface-1)"
                />
              )}

              <rect
                x={x}
                y={y}
                width={barW}
                height={h}
                rx={hasValue ? Math.min(10, barW / 2) : 1.5}
                fill={
                  hasValue
                    ? active
                      ? `url(#barFillActive-${uid})`
                      : `url(#barFill-${uid})`
                    : 'var(--border-strong)'
                }
                opacity={hasValue ? 1 : 0.45}
              />

              {hasValue && (
                <rect
                  x={x + 2}
                  y={y + 1}
                  width={Math.max(4, barW - 4)}
                  height="2"
                  rx="1"
                  fill="rgba(255,255,255,0.68)"
                />
              )}

              <text
                x={cx}
                y={viewH - 10}
                textAnchor="middle"
                fill={active ? 'var(--text-primary)' : 'var(--text-muted)'}
                fontSize="12.5"
                fontFamily="var(--font-mono)"
                fontWeight={active ? 600 : 400}
              >
                {shortDate}
              </text>
            </g>
          );
        })}
      </svg>

      {hovered ? (
        <div className="glass-elevated pointer-events-none absolute right-2 top-0 rounded-xl px-3 py-1.5 font-mono text-[13px] shadow-md">
          <span className="text-[var(--text-muted)]">{hovered.date} · </span>
          <span className="font-semibold text-[var(--accent-primary)]">
            {hovered.ccu.toFixed(2)} CU
          </span>
          {typeof hovered.hours === 'number' && hovered.hours > 0 && (
            <span className="ml-1.5 text-[var(--text-secondary)]">
              ({hovered.hours.toFixed(2)}h)
            </span>
          )}
        </div>
      ) : !hasAnyUsage ? (
        <div className="pointer-events-none absolute inset-x-0 top-12 text-center text-[13.5px] text-[var(--text-muted)]">
          该月份暂无消耗记录（已展示空基准轴）
        </div>
      ) : null}
    </div>
  );
};
