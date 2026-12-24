import {
  type AcceleratorModel,
  REFERENCE_CCU_RATES,
  type RuntimeVariant,
} from '@colab-deck/shared';
import { Cpu, Loader2, X } from 'lucide-react';
import React, { useMemo, useState } from 'react';
import { api } from '../api/client';
import {
  pushToast,
  setSelectedRuntimeId,
  useAccounts,
  useActiveAccount,
  useQueueProgress,
} from '../store/workbenchStore';
import { GlassModal } from '../ui/GlassModal';
import { GlassSelect } from '../ui/GlassSelect';
import { GlassSwitch } from '../ui/GlassSwitch';
import { handleLiquidPointerMove } from '../ui/liquidSheen';
import { formatBalance } from './ccu';

const ALL_ACCELERATORS: AcceleratorModel[] = ['A100', 'L4', 'T4', 'V5E1', 'V28', 'CPU'];

export const LaunchModal: React.FC<{ open: boolean; onClose: () => void }> = ({
  open,
  onClose,
}) => {
  const accounts = useAccounts();
  const activeAccount = useActiveAccount();
  const queueProgress = useQueueProgress();

  const [accountId, setAccountId] = useState<string>(activeAccount?.id || '');
  const [accelerator, setAccelerator] = useState<AcceleratorModel>('L4');
  const [fallbacks, setFallbacks] = useState<AcceleratorModel[]>(['T4']);
  const [highMem, setHighMem] = useState(false);
  const [retryOnUnavailable, setRetryOnUnavailable] = useState(true);
  const [label, setLabel] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const selectedAccountId = accountId || activeAccount?.id || '';

  const accountOptions = useMemo(
    () =>
      accounts.map((a) => ({
        value: a.id,
        label: a.email,
        sublabel: `${a.ccu?.subscriptionTier ?? 'NONE'} · ${formatBalance(a)}`,
      })),
    [accounts],
  );

  const toggleFallback = (acc: AcceleratorModel) => {
    if (acc === accelerator) return;
    setFallbacks((prev) =>
      prev.includes(acc) ? prev.filter((item) => item !== acc) : [...prev, acc],
    );
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    try {
      const variant: RuntimeVariant =
        accelerator === 'CPU'
          ? 'DEFAULT'
          : accelerator === 'V5E1' || accelerator === 'V28'
            ? 'TPU'
            : 'GPU';
      const res = await api.connectRuntime({
        accountId: selectedAccountId || undefined,
        label: label.trim() || undefined,
        variant,
        accelerator,
        fallbackAccelerators: fallbacks.filter((f) => f !== accelerator),
        highMem,
        retryOnUnavailable,
        retryIntervalSec: 8,
        maxRetryAttempts: 4,
      });
      setSelectedRuntimeId(res.runtime.id);
      pushToast('success', `已连接 ${res.runtime.accelerator} 运行时 (${res.runtime.endpoint})`);
      onClose();
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '申请运行时失败');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <GlassModal open={open} onClose={onClose} maxWidthClass="max-w-xl">
      <div className="glass-header flex items-center justify-between px-6 py-4">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-[var(--accent-primary-soft)] text-[var(--accent-primary)]">
            <Cpu className="h-5 w-5" />
          </div>
          <div>
            <h3 className="text-[18px] font-bold text-[var(--text-primary)]">高级开卡配置</h3>
            <p className="text-[13px] text-[var(--text-muted)]">
              支持 High-MEM、库存降级链与自动排队重试
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="flex h-9 w-9 items-center justify-center rounded-full text-[var(--text-muted)] transition hover:bg-[var(--row-hover)] hover:text-[var(--text-primary)]"
        >
          <X className="h-[18px] w-[18px]" />
        </button>
      </div>

      <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4 p-6 text-[14px]">
        <div>
          <label className="mb-1.5 block text-[13px] font-medium text-[var(--text-secondary)]">
            扣费账号
          </label>
          <GlassSelect
            value={selectedAccountId}
            onChange={setAccountId}
            options={accountOptions}
            placeholder="请选择 Google 账号"
          />
        </div>

        <div>
          <label className="mb-1.5 block text-[13px] font-medium text-[var(--text-secondary)]">
            目标加速器卡型
          </label>
          <div className="grid grid-cols-3 gap-2.5">
            {ALL_ACCELERATORS.map((acc) => {
              const active = accelerator === acc;
              return (
                <button
                  key={acc}
                  type="button"
                  onPointerMove={handleLiquidPointerMove}
                  onClick={() => {
                    setAccelerator(acc);
                    setFallbacks((prev) => prev.filter((item) => item !== acc));
                  }}
                  className={`liquid-sheen rounded-2xl border px-3.5 py-2.5 text-left transition ${
                    active
                      ? 'border-[var(--glass-active-pill-border)] bg-[var(--glass-active-pill)] shadow-[var(--glass-highlight-sm)]'
                      : 'glass-card-interactive'
                  }`}
                >
                  <div className="text-[15px] font-bold text-[var(--text-primary)]">{acc}</div>
                  <div className="font-mono text-[12px] text-[var(--text-muted)]">
                    ~{REFERENCE_CCU_RATES[acc]} CU/hr
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        <div>
          <label className="mb-1.5 block text-[13px] font-medium text-[var(--text-secondary)]">
            库存不足降级链
          </label>
          <div className="flex flex-wrap gap-2">
            {ALL_ACCELERATORS.filter((acc) => acc !== accelerator).map((acc) => {
              const selected = fallbacks.includes(acc);
              return (
                <button
                  key={acc}
                  type="button"
                  onClick={() => toggleFallback(acc)}
                  className={`rounded-full px-3.5 py-1.5 text-[13px] font-semibold transition ${
                    selected
                      ? 'border border-[var(--accent-emerald)]/45 bg-[var(--accent-emerald-soft)] text-[var(--accent-emerald)]'
                      : 'glass-btn text-[var(--text-secondary)]'
                  }`}
                >
                  {selected ? `→ ${acc}` : acc}
                </button>
              );
            })}
          </div>
        </div>

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <GlassSwitch
            checked={highMem}
            onChange={setHighMem}
            label="High-MEM"
            description="高内存规格"
          />
          <GlassSwitch
            checked={retryOnUnavailable}
            onChange={setRetryOnUnavailable}
            label="排队重试"
            description="无卡自动轮询"
          />
        </div>

        <div>
          <label className="mb-1.5 block text-[13px] font-medium text-[var(--text-secondary)]">
            备注名称（可选）
          </label>
          <input
            type="text"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder={`例如：${accelerator} 训练`}
            className="glass-input h-[42px] w-full rounded-2xl px-3.5 text-[14px]"
          />
        </div>

        {submitting && queueProgress && (
          <div className="rounded-2xl border border-[var(--accent-primary)]/35 bg-[var(--accent-primary-soft)] p-3.5 text-[13.5px] text-[var(--accent-primary)]">
            <div className="flex items-center gap-2 font-medium">
              <Loader2 className="h-4 w-4 animate-spin" />
              正在尝试申请 {queueProgress.state.activeCandidate}（第 {queueProgress.state.attempt} 轮）...
            </div>
          </div>
        )}

        <div className="flex justify-end gap-2.5 pt-2">
          <button
            type="button"
            onClick={onClose}
            className="glass-btn h-[42px] rounded-full px-5 text-[14px] font-medium"
          >
            取消
          </button>
          <button
            type="submit"
            disabled={submitting}
            className="glass-btn-primary inline-flex h-[42px] items-center gap-2 rounded-full px-6 text-[14px] font-semibold disabled:opacity-60"
          >
            {submitting && <Loader2 className="h-4 w-4 animate-spin" />}
            {submitting ? '分配中...' : '立即连接'}
          </button>
        </div>
      </form>
    </GlassModal>
  );
};
