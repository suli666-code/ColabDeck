import type { TelemetrySnapshot } from '@colab-deck/shared';
import {
  Activity,
  Cpu,
  HardDrive,
  Lock,
  RefreshCw,
  ShieldCheck,
  Skull,
  Thermometer,
  Zap,
} from 'lucide-react';
import React, { useEffect, useMemo, useState } from 'react';
import { api } from '../api/client';
import {
  pushToast,
  useRuntimeTelemetry,
  useSelectedRuntime,
} from '../store/workbenchStore';
import { GlassTelemetryChart } from '../ui/GlassCharts';
import { handleLiquidPointerMove } from '../ui/liquidSheen';

const LiquidMeter: React.FC<{
  label: React.ReactNode;
  valueText: string;
  pct: number;
  gradientClass: string;
  accentColorClass?: string;
}> = ({ label, valueText, pct, gradientClass, accentColorClass = 'text-[var(--text-primary)]' }) => (
  <div>
    <div className="mb-2 flex items-center justify-between text-[13.5px]">
      <span className="inline-flex items-center gap-1.5 font-medium text-[var(--text-secondary)]">
        {label}
      </span>
      <span className={`font-mono text-[13px] font-semibold ${accentColorClass}`}>
        {valueText}
      </span>
    </div>
    <div className="h-2 w-full overflow-hidden rounded-full bg-[var(--divider)] shadow-[inset_0_1px_2px_rgba(0,0,0,0.18)]">
      <div
        className={`h-full rounded-full shadow-[inset_0_1px_0_rgba(255,255,255,0.45)] transition-all duration-300 ease-out ${gradientClass}`}
        style={{ width: `${Math.max(0, Math.min(100, pct))}%` }}
      />
    </div>
  </div>
);

export const MonitorSidebar: React.FC = () => {
  const selectedRuntime = useSelectedRuntime();
  const runtimeId = selectedRuntime?.id ?? null;
  const liveTicks = useRuntimeTelemetry(runtimeId);

  const [history, setHistory] = useState<TelemetrySnapshot[]>([]);
  const [latest, setLatest] = useState<TelemetrySnapshot | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!runtimeId) {
      setHistory([]);
      setLatest(null);
      return;
    }
    if (selectedRuntime?.status !== 'connected') {
      return;
    }
    let cancelled = false;
    void api
      .getTelemetry(runtimeId, true)
      .then((res) => {
        if (cancelled) return;
        setLatest(res.latest);
        setHistory(res.history);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [runtimeId, selectedRuntime?.status]);

  useEffect(() => {
    if (!runtimeId || liveTicks.length === 0) return;
    setHistory((prev) => {
      const seen = new Set(prev.map((p) => p.timestamp));
      const added = liveTicks.filter((t) => !seen.has(t.timestamp));
      if (added.length === 0) return prev;
      return [...prev, ...added].slice(-60);
    });
    setLatest(liveTicks[liveTicks.length - 1]);
  }, [runtimeId, liveTicks]);

  const handleSample = async () => {
    if (!runtimeId) return;
    setBusy(true);
    try {
      const res = await api.getTelemetry(runtimeId, true);
      setLatest(res.latest);
      setHistory(res.history);
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '采样失败');
    } finally {
      setBusy(false);
    }
  };

  const handleKill = async (pid: number, signal: 'SIGTERM' | 'SIGKILL') => {
    if (!runtimeId) return;
    setBusy(true);
    try {
      const res = await api.killProcess(runtimeId, pid, signal);
      setLatest(res.telemetry);
      pushToast('success', `已向 PID ${pid} 发送 ${signal}`);
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '终止进程失败');
    } finally {
      setBusy(false);
    }
  };

  const primaryGpu = latest?.gpus[0];
  const ramPct =
    latest && latest.ramTotalMb > 0
      ? Math.min(100, Math.round((latest.ramUsedMb / latest.ramTotalMb) * 100))
      : 0;
  const diskPct =
    latest && latest.diskTotalGb > 0
      ? Math.min(100, Math.round((latest.diskUsedGb / latest.diskTotalGb) * 100))
      : 0;
  const vramPct =
    primaryGpu && primaryGpu.memoryTotalMb > 0
      ? Math.min(100, Math.round((primaryGpu.memoryUsedMb / primaryGpu.memoryTotalMb) * 100))
      : 0;

  const chartData = useMemo(
    () =>
      history.map((snap) => {
        const gpu = snap.gpus[0];
        return {
          time: new Date(snap.timestamp).toLocaleTimeString('zh-CN', { hour12: false }),
          gpuUtil: gpu?.utilizationGpuPct ?? 0,
          vramPct:
            gpu && gpu.memoryTotalMb > 0
              ? Number(((gpu.memoryUsedMb / gpu.memoryTotalMb) * 100).toFixed(1))
              : 0,
        };
      }),
    [history],
  );

  return (
    <aside className="glass-island flex h-full w-full flex-col overflow-hidden rounded-[24px]">
      <div className="glass-header flex h-[46px] shrink-0 items-center justify-between px-4">
        <div className="flex items-center gap-2 text-[15px] font-semibold text-[var(--text-primary)]">
          <Activity className="h-[18px] w-[18px] text-[var(--accent-primary)]" />
          <span>硬件遥测</span>
        </div>
        {selectedRuntime && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleSample()}
            title="立即刷新遥测"
            className="rounded-xl p-1.5 text-[var(--text-muted)] transition hover:bg-[var(--row-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            <RefreshCw className={`h-[17px] w-[17px] ${busy ? 'animate-spin' : ''}`} />
          </button>
        )}
      </div>

      {!selectedRuntime ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-[14.5px] text-[var(--text-muted)]">
          <Cpu className="h-9 w-9 opacity-35" />
          <span>未选中运行实例</span>
        </div>
      ) : (
        <div className="flex-1 space-y-3 overflow-y-auto p-3">
          {/* Runtime Identity */}
          <div
            onPointerMove={handleLiquidPointerMove}
            className="glass-card liquid-sheen rounded-2xl p-3.5"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-[19px] font-bold tracking-tight text-[var(--text-primary)]">
                {selectedRuntime.accelerator}
              </span>
              <span className="rounded-full border border-[var(--border-subtle)] bg-[var(--glass-surface-2)] px-2.5 py-0.5 font-mono text-[12px] font-semibold text-[var(--text-secondary)]">
                {selectedRuntime.shape === 'SHAPE_HIGHMEM' ? 'HIGH-RAM' : 'STD'}
              </span>
            </div>
            <div className="mt-1 truncate font-mono text-[12.5px] text-[var(--text-muted)]">
              {selectedRuntime.endpoint}
            </div>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <span
                className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[12.5px] font-medium ${
                  latest?.keepAliveActive
                    ? 'bg-[var(--accent-emerald-soft)] text-[var(--accent-emerald)]'
                    : 'bg-[var(--glass-surface-2)] text-[var(--text-muted)]'
                }`}
              >
                <ShieldCheck className="h-3.5 w-3.5" />
                {latest?.keepAliveActive ? '智能保活中' : '空闲待机'}
              </span>
              <span
                className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[12.5px] font-medium ${
                  selectedRuntime.driveMounted
                    ? 'bg-[var(--accent-primary-soft)] text-[var(--accent-primary)]'
                    : 'bg-[var(--glass-surface-2)] text-[var(--text-muted)]'
                }`}
              >
                <HardDrive className="h-3.5 w-3.5" />
                {selectedRuntime.driveMounted
                  ? selectedRuntime.driveMountMethod
                    ? `云盘 (${selectedRuntime.driveMountMethod})`
                    : '工作区已挂载'
                  : '云盘未挂载'}
              </span>
            </div>
          </div>

          {/* GPU Metrics */}
          <div className="glass-card space-y-3 rounded-2xl p-3.5">
            <div className="flex items-center gap-2 text-[14.5px] font-semibold text-[var(--text-primary)]">
              <Cpu className="h-[18px] w-[18px] text-[var(--accent-primary)]" />
              <span className="truncate">
                {primaryGpu ? primaryGpu.name : 'CPU 模式（无独立 GPU）'}
              </span>
            </div>

            {primaryGpu && (
              <>
                <LiquidMeter
                  label="计算负载"
                  valueText={`${primaryGpu.utilizationGpuPct}%`}
                  pct={primaryGpu.utilizationGpuPct}
                  gradientClass="bg-gradient-to-r from-sky-400 to-blue-500"
                  accentColorClass="text-[var(--accent-primary)]"
                />

                <LiquidMeter
                  label="显存 (VRAM)"
                  valueText={`${(primaryGpu.memoryUsedMb / 1024).toFixed(1)} / ${(primaryGpu.memoryTotalMb / 1024).toFixed(0)} GB`}
                  pct={vramPct}
                  gradientClass="bg-gradient-to-r from-emerald-400 to-teal-500"
                  accentColorClass="text-[var(--accent-emerald)]"
                />

                <div className="grid grid-cols-3 gap-2 pt-0.5 text-center font-mono text-[13.5px] font-semibold">
                  <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--input-bg)] py-2 text-[var(--accent-amber)]">
                    <Thermometer className="mx-auto mb-0.5 h-4 w-4 opacity-85" />
                    {primaryGpu.temperatureC}°C
                  </div>
                  <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--input-bg)] py-2 text-[var(--accent-violet)]">
                    <Zap className="mx-auto mb-0.5 h-4 w-4 opacity-85" />
                    {primaryGpu.powerDrawW}W
                  </div>
                  <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--input-bg)] py-2 text-[var(--accent-primary)]">
                    <span className="block text-[11px] font-normal text-[var(--text-muted)]">SM</span>
                    {primaryGpu.clockSmMhz}
                  </div>
                </div>
              </>
            )}

            <GlassTelemetryChart data={chartData} height={116} />
          </div>

          {/* System RAM & Disk */}
          <div className="glass-card space-y-3 rounded-2xl p-3.5">
            <LiquidMeter
              label="内存 (RAM)"
              valueText={
                latest
                  ? `${(latest.ramUsedMb / 1024).toFixed(1)} / ${(latest.ramTotalMb / 1024).toFixed(1)} GB`
                  : '--'
              }
              pct={ramPct}
              gradientClass="bg-gradient-to-r from-violet-400 to-indigo-500"
            />
            <LiquidMeter
              label={
                <>
                  <HardDrive className="h-4 w-4" />
                  SSD (/content)
                </>
              }
              valueText={latest ? `${latest.diskUsedGb} / ${latest.diskTotalGb} GB` : '--'}
              pct={diskPct}
              gradientClass="bg-gradient-to-r from-cyan-400 to-sky-500"
            />
          </div>

          {/* CUDA Processes */}
          <div className="glass-card overflow-hidden rounded-2xl">
            <div className="glass-header px-3.5 py-2.5 text-[13.5px] font-semibold text-[var(--text-secondary)]">
              占卡 CUDA 进程 ({latest?.processes.length ?? 0})
            </div>
            <div className="divide-y divide-[var(--divider)]">
              {(latest?.processes ?? []).map((proc) => (
                <div
                  key={proc.pid}
                  className="group flex items-center justify-between gap-2 px-3.5 py-2.5 text-[13.5px] transition-colors hover:bg-[var(--row-hover)]"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-[12.5px] text-[var(--text-muted)]">
                        {proc.pid}
                      </span>
                      <span className="truncate font-semibold text-[var(--text-primary)]">
                        {proc.processName}
                      </span>
                    </div>
                    <div className="truncate font-mono text-[12px] text-[var(--text-muted)]">
                      {proc.command}
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <span className="font-mono text-[12.5px] font-semibold text-[var(--accent-emerald)]">
                      {proc.usedMemoryMb}M
                    </span>
                    {proc.protected ? (
                      <Lock className="h-4 w-4 text-[var(--text-muted)]" />
                    ) : (
                      <div className="flex items-center gap-1 opacity-80 transition group-hover:opacity-100">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleKill(proc.pid, 'SIGTERM')}
                          className="rounded-lg bg-[var(--accent-amber-soft)] px-2 py-1 text-[12px] font-semibold text-[var(--accent-amber)] transition hover:brightness-110"
                        >
                          TERM
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleKill(proc.pid, 'SIGKILL')}
                          title="SIGKILL 强杀"
                          className="rounded-lg bg-[var(--accent-rose-soft)] p-1.5 text-[var(--accent-rose)] transition hover:brightness-110"
                        >
                          <Skull className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              ))}
              {(!latest || latest.processes.length === 0) && (
                <div className="py-6 text-center text-[13.5px] text-[var(--text-muted)]">
                  暂无占卡进程
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </aside>
  );
};
