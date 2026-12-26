import { Snowflake } from 'lucide-react';
import React, { useEffect, useRef, useState } from 'react';
import { useTheme } from '../../store/workbenchStore';

const STORAGE_KEY = 'colabdeck.seasonalSnowHidden';
const FLAKE_COUNT = 46;

export function isHolidaySeasonActive(now: Date = new Date()): boolean {
  const month = now.getMonth();
  const day = now.getDate();
  return month === 11 || (month === 0 && day === 1);
}

interface SnowflakeParticle {
  x: number;
  y: number;
  radius: number;
  speedY: number;
  swayAmp: number;
  swayFreq: number;
  phase: number;
  alpha: number;
}

function readHiddenPreference(): boolean {
  try {
    return window.localStorage.getItem(STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function writeHiddenPreference(hidden: boolean): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, hidden ? '1' : '0');
  } catch {
    // Storage access optional
  }
}

function createFlake(width: number, height: number, scatterY: boolean): SnowflakeParticle {
  return {
    x: Math.random() * width,
    y: scatterY ? Math.random() * height : -Math.random() * 14,
    radius: 0.9 + Math.random() * 1.5,
    speedY: 11 + Math.random() * 17,
    swayAmp: 6 + Math.random() * 12,
    swayFreq: 0.45 + Math.random() * 0.75,
    phase: Math.random() * Math.PI * 2,
    alpha: 0.45 + Math.random() * 0.45,
  };
}

export const SeasonalDockSnow: React.FC = () => {
  const theme = useTheme();
  const [inSeason, setInSeason] = useState<boolean>(() => isHolidaySeasonActive());
  const [hidden, setHidden] = useState<boolean>(() =>
    typeof window !== 'undefined' ? readHiddenPreference() : false,
  );
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const sync = () => setInSeason(isHolidaySeasonActive());
    const id = window.setInterval(sync, 60_000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    if (!inSeason || hidden) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let width = 0;
    let height = 0;
    let flakes: SnowflakeParticle[] = [];

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      width = Math.max(1, rect.width);
      height = Math.max(1, rect.height);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      if (flakes.length === 0) {
        flakes = Array.from({ length: FLAKE_COUNT }, () => createFlake(width, height, true));
      } else {
        for (const flake of flakes) {
          if (flake.x > width) flake.x = Math.random() * width;
          if (flake.y > height) flake.y = Math.random() * height;
        }
      }
    };

    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(canvas);

    let rafId = 0;
    let lastTs = performance.now();
    const isDark = theme === 'dark';

    const tick = (now: number) => {
      const dt = Math.min(0.05, Math.max(0.001, (now - lastTs) / 1000));
      lastTs = now;
      const elapsedSec = now / 1000;

      ctx.clearRect(0, 0, width, height);

      for (let i = 0; i < flakes.length; i += 1) {
        const f = flakes[i];
        f.y += f.speedY * dt;
        const drawX = f.x + Math.sin(elapsedSec * f.swayFreq + f.phase) * f.swayAmp;

        if (f.y > height + 3) {
          flakes[i] = createFlake(width, height, false);
          continue;
        }

        const fadeIn = Math.min(1, Math.max(0, (f.y + 2) / 10));
        const fadeOut = Math.min(1, Math.max(0, (height - f.y) / 5));
        const alpha = f.alpha * fadeIn * fadeOut;
        if (alpha <= 0.01) continue;

        ctx.beginPath();
        ctx.arc(drawX, f.y, f.radius, 0, Math.PI * 2);
        if (isDark) {
          ctx.fillStyle = `rgba(240, 249, 255, ${alpha.toFixed(3)})`;
          ctx.shadowColor = 'rgba(186, 230, 253, 0.72)';
          ctx.shadowBlur = f.radius * 2.4;
        } else {
          ctx.fillStyle = `rgba(255, 255, 255, ${(alpha * 0.96).toFixed(3)})`;
          ctx.shadowColor = 'rgba(125, 211, 252, 0.85)';
          ctx.shadowBlur = f.radius * 2.8;
        }
        ctx.fill();
      }

      ctx.shadowBlur = 0;
      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => {
      window.cancelAnimationFrame(rafId);
      ro.disconnect();
    };
  }, [inSeason, hidden, theme]);

  if (!inSeason) return null;

  const toggleHidden = () => {
    setHidden((prev) => {
      const next = !prev;
      writeHiddenPreference(next);
      return next;
    });
  };

  return (
    <>
      {!hidden && (
        <>
          {/* Falling snow band just above FileManagerDock */}
          <canvas
            ref={canvasRef}
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-3 -top-11 z-20 h-12"
          />

          {/* Subtle frosted snow crest perched on the dock top rim */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-6 -top-[3px] z-20 h-[8px] overflow-hidden"
          >
            <svg
              viewBox="0 0 1200 16"
              preserveAspectRatio="none"
              className="h-full w-full"
            >
              <defs>
                <linearGradient id="dock-snow-crest" x1="0" y1="0" x2="0" y2="1">
                  <stop
                    offset="0%"
                    stopColor={
                      theme === 'dark' ? 'rgba(248, 252, 255, 0.92)' : 'rgba(255, 255, 255, 0.98)'
                    }
                  />
                  <stop
                    offset="60%"
                    stopColor={
                      theme === 'dark' ? 'rgba(206, 232, 255, 0.52)' : 'rgba(224, 242, 254, 0.72)'
                    }
                  />
                  <stop offset="100%" stopColor="rgba(255, 255, 255, 0)" />
                </linearGradient>
              </defs>
              <path
                d="M0,12 C48,4 96,10 156,5 C220,1 268,9 336,6 C412,2 470,11 540,5 C612,0 682,9 758,4 C832,1 898,10 972,5 C1048,1 1122,9 1200,6 L1200,16 L0,16 Z"
                fill="url(#dock-snow-crest)"
              />
            </svg>
          </div>
        </>
      )}

      {/* Hover quick-toggle in top-right corner of the snowfall area */}
      <div className="group/snow absolute -top-8 right-3.5 z-30 flex h-8 items-center justify-end">
        <button
          type="button"
          onClick={toggleHidden}
          className="glass-btn pointer-events-auto inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-secondary)] opacity-0 transition-opacity duration-150 hover:text-[var(--text-primary)] group-hover/snow:opacity-100 focus-within:opacity-100 focus:opacity-100"
        >
          <Snowflake className="h-3 w-3 text-[var(--accent-primary)]" />
          <span>{hidden ? '开启飘雪' : '隐藏飘雪'}</span>
        </button>
      </div>
    </>
  );
};
