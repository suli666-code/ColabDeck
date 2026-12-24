import {
  type AcceleratorModel,
  REFERENCE_CCU_RATES,
  type RuntimeInstance,
} from '@colab-deck/shared';
import {
  Bot,
  ChevronDown,
  HardDrive,
  Loader2,
  Moon,
  PanelBottom,
  PanelLeft,
  Plug,
  Plus,
  Receipt,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Sun,
  UserPlus,
  X,
} from 'lucide-react';
import { motion } from 'motion/react';
import React, { useMemo, useRef, useState } from 'react';
import { api } from '../api/client';
import {
  dismissPreemptedNotice,
  pushToast,
  refreshAll,
  refreshCcu,
  relaunchPreemptedRuntime,
  setCapyStatus,
  setCodexStatus,
  setSelectedRuntimeId,
  toggleTheme,
  useAccounts,
  useActiveAccount,
  useCapyStatus,
  useCodexStatus,
  usePreemptedNotice,
  useRelaunchingPreempted,
  useRuntimeKeepAlive,
  useRuntimes,
  useSelectedRuntimeId,
  useTheme,
  useWsConnected,
} from '../store/workbenchStore';
import { GlassPopover } from '../ui/GlassPopover';
import { handleLiquidPointerMove } from '../ui/liquidSheen';
import { balanceStatus, formatBalance } from './ccu';

const QUICK_SPECS: Array<{ acc: AcceleratorModel; desc: string }> = [
  { acc: 'A100', desc: '旗舰训练' },
  { acc: 'L4', desc: '均衡性价比' },
  { acc: 'T4', desc: '轻量推理' },
  { acc: 'CPU', desc: '数据预处理' },
];

const RuntimePill: React.FC<{
  runtime: RuntimeInstance;
  active: boolean;
  busyClosing: boolean;
  onSelect: () => void;
  onClose: (e: React.MouseEvent) => void;
}> = ({ runtime, active, busyClosing, onSelect, onClose }) => {
  const keepAliveActive = useRuntimeKeepAlive(runtime.id);
  const isExternal = runtime.ownership === 'external';
  const isReleasing = busyClosing || runtime.status === 'releasing';

  return (
    <div
      onClick={onSelect}
      className={`group relative flex h-[30px] shrink-0 cursor-pointer items-center gap-2 rounded-full px-3 text-[13.5px] transition-colors ${
        active
          ? 'font-semibold text-[var(--text-primary)]'
          : 'text-[var(--text-secondary)] hover:bg-[var(--row-hover)] hover:text-[var(--text-primary)]'
      }`}
    >
      {active && (
        <motion.span
          layoutId="active-runtime-pill"
          transition={{ type: 'spring', stiffness: 450, damping: 34 }}
          className="pointer-events-none absolute inset-0 rounded-full border border-[var(--glass-active-pill-border)] bg-[var(--glass-active-pill)] shadow-[var(--glass-highlight-sm)]"
        />
      )}
      <span className="relative z-10 flex items-center gap-2">
        <span
          className={`h-2 w-2 rounded-full ${
            runtime.status === 'releasing'
              ? 'animate-pulse bg-[var(--text-muted)]'
              : isExternal
                ? 'bg-[var(--accent-amber)]'
                : 'bg-[var(--accent-emerald)] shadow-[0_0_10px_var(--accent-emerald)]'
          }`}
        />
        <span className="tracking-tight">{runtime.accelerator}</span>
        {(runtime.workspaceReady || runtime.driveMounted) && (
          <HardDrive
            className="h-3.5 w-3.5 text-[var(--accent-emerald)] opacity-90"
            aria-label="工作区已挂载"
          />
        )}
        {keepAliveActive && (
          <ShieldCheck
            className="h-3.5 w-3.5 text-[var(--accent-primary)]"
            aria-label="智能保活中"
          />
        )}
        <button
          type="button"
          title={isExternal ? '释放外部实例' : '释放实例'}
          disabled={isReleasing}
          onClick={onClose}
          className="ml-0.5 rounded-full p-0.5 text-[var(--text-muted)] opacity-65 transition hover:bg-[var(--accent-rose-soft)] hover:text-[var(--accent-rose)] group-hover:opacity-100 disabled:cursor-not-allowed disabled:opacity-100"
        >
          {isReleasing ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent-rose)]" />
          ) : (
            <X className="h-3.5 w-3.5" />
          )}
        </button>
      </span>
    </div>
  );
};

export const TopToolbar: React.FC<{
  showSidebar: boolean;
  onToggleSidebar: () => void;
  showFiles: boolean;
  onToggleFiles: () => void;
  onOpenAccounts: () => void;
  onOpenLedger: () => void;
  onOpenLaunch: () => void;
  onOpenCommandPalette: () => void;
}> = ({
  showSidebar,
  onToggleSidebar,
  showFiles,
  onToggleFiles,
  onOpenAccounts,
  onOpenLedger,
  onOpenLaunch,
  onOpenCommandPalette,
}) => {
  const accounts = useAccounts();
  const activeAccount = useActiveAccount();
  const runtimes = useRuntimes();
  const selectedRuntimeId = useSelectedRuntimeId();
  const preemptedNotice = usePreemptedNotice();
  const relaunchingPreempted = useRelaunchingPreempted();
  const wsConnected = useWsConnected();
  const codexStatus = useCodexStatus();
  const capyStatus = useCapyStatus();
  const theme = useTheme();

  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [launchMenuOpen, setLaunchMenuOpen] = useState(false);
  const [mcpMenuOpen, setMcpMenuOpen] = useState(false);
  const launchBtnRef = useRef<HTMLButtonElement | null>(null);
  const mcpBtnRef = useRef<HTMLButtonElement | null>(null);

  const isElectron = useMemo(
    () => typeof navigator !== 'undefined' && navigator.userAgent.includes('Electron/'),
    [],
  );

  const handleQuickOAuth = async () => {
    setBusyKey('oauth');
    try {
      const { state, authUrl } = await api.startOAuth();
      window.open(authUrl, '_blank', 'noopener,noreferrer');
      pushToast('info', '已在浏览器打开 Google 登录，请在完成授权后返回');

      const poll = window.setInterval(async () => {
        try {
          const st = await api.getOAuthStatus(state);
          if (st.status === 'completed') {
            window.clearInterval(poll);
            setBusyKey(null);
            await refreshAll();
            pushToast('success', `登录成功：${st.account?.email}`);
          } else if (st.status === 'failed') {
            window.clearInterval(poll);
            setBusyKey(null);
            pushToast('error', st.error || 'OAuth 登录失败');
          }
        } catch {
          window.clearInterval(poll);
          setBusyKey(null);
        }
      }, 1500);
    } catch (err) {
      setBusyKey(null);
      pushToast('error', err instanceof Error ? err.message : '无法启动 OAuth 登录');
    }
  };

  const handleQuickConnect = async (acc: AcceleratorModel) => {
    setLaunchMenuOpen(false);
    setBusyKey(`connect-${acc}`);
    try {
      const res = await api.connectRuntime({
        accountId: activeAccount?.id,
        variant: acc === 'CPU' ? 'DEFAULT' : 'GPU',
        accelerator: acc,
        fallbackAccelerators: acc === 'A100' ? ['L4', 'T4'] : acc === 'L4' ? ['T4'] : [],
        highMem: acc === 'A100',
        retryOnUnavailable: false,
      });
      setSelectedRuntimeId(res.runtime.id);
      pushToast('success', `已连接 ${res.runtime.accelerator} (${res.runtime.endpoint})`);
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '开机失败');
    } finally {
      setBusyKey(null);
    }
  };

  const handleCloseRuntime = async (e: React.MouseEvent, runtimeId: string) => {
    e.stopPropagation();
    if (busyKey === `close-${runtimeId}`) return;
    setBusyKey(`close-${runtimeId}`);
    try {
      await api.disconnectRuntime(runtimeId);
      pushToast('info', '实例已释放');
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '释放失败');
    } finally {
      setBusyKey(null);
    }
  };

  const handleSyncCodex = async () => {
    setBusyKey('codex');
    try {
      const res = await api.syncCodex();
      setCodexStatus(res.status);
      pushToast('success', `Codex MCP 已绑定 (${res.status.configPath})`);
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '同步 Codex 配置失败');
    } finally {
      setBusyKey(null);
    }
  };

  const handleSyncCapy = async () => {
    setBusyKey('capy');
    try {
      const res = await api.syncCapy();
      setCapyStatus(res.status);
      let copied = false;
      try {
        await navigator.clipboard.writeText(JSON.stringify(res.status.mcpConfig, null, 2));
        copied = true;
      } catch {
        // Clipboard permission optional
      }
      pushToast(
        'success',
        copied
          ? 'Capy MCP 配置已复制到剪贴板，可在 Capy 设置中粘贴导入'
          : 'Capy MCP 配置已生成',
      );
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '生成 Capy 配置失败');
    } finally {
      setBusyKey(null);
    }
  };

  const handleRefreshAll = async () => {
    setBusyKey('refresh');
    try {
      await refreshAll();
      await refreshCcu(true);
    } finally {
      setBusyKey(null);
    }
  };

  const codexReady = Boolean(codexStatus?.configured && codexStatus.pathValid);
  const capyReady = Boolean(capyStatus?.configured && capyStatus.pathValid);
  const capyConnected = Boolean(capyStatus?.lastMcpTool);
  const anyMcpReady = codexReady || capyConnected || capyReady;

  return (
    <header
      className={`app-drag-region relative z-30 flex h-[52px] shrink-0 items-center justify-between gap-2.5 px-3.5 select-none ${
        isElectron ? 'pr-[148px]' : ''
      }`}
    >
      {/* Left: Brand + Account Liquid Capsule */}
      <div className="app-no-drag flex min-w-0 shrink-0 items-center gap-2.5">
        <div className="flex items-center gap-2.5 pr-1">
          <span className="text-[16px] font-bold tracking-tight text-[var(--text-primary)]">
            ColabDeck
          </span>
          <span
            title={wsConnected ? '事件通道在线' : '重连中'}
            className={`h-2 w-2 rounded-full transition-colors ${
              wsConnected
                ? 'bg-[var(--accent-emerald)] shadow-[0_0_10px_var(--accent-emerald)]'
                : 'animate-pulse bg-[var(--accent-rose)]'
            }`}
          />
        </div>

        {accounts.length === 0 ? (
          <button
            type="button"
            disabled={busyKey === 'oauth'}
            onClick={() => void handleQuickOAuth()}
            className="glass-btn-primary inline-flex h-[38px] items-center gap-2 rounded-full px-4 text-[14px] font-semibold disabled:opacity-60"
          >
            <UserPlus className="h-[18px] w-[18px]" />
            {busyKey === 'oauth' ? '等待授权...' : '登录 Google'}
          </button>
        ) : (
          <button
            type="button"
            onClick={onOpenAccounts}
            onPointerMove={handleLiquidPointerMove}
            className="glass-btn liquid-sheen inline-flex h-[38px] items-center gap-2.5 rounded-full px-3.5 text-[14px]"
          >
            <span className="max-w-[140px] truncate font-semibold text-[var(--text-primary)]">
              {activeAccount?.email?.split('@')[0] ?? '账号'}
            </span>
            <span className="rounded-full bg-[var(--accent-primary-soft)] px-2 py-0.5 font-mono text-[12.5px] font-semibold text-[var(--accent-primary)]">
              {activeAccount?.ccu?.subscriptionTier ?? 'NONE'}
            </span>
            <span
              title={balanceStatus(activeAccount)}
              className={`font-mono text-[13.5px] font-bold ${
                activeAccount?.ccuRefreshError
                  ? 'text-[var(--accent-amber)]'
                  : 'text-[var(--accent-emerald)]'
              }`}
            >
              {formatBalance(activeAccount)}
            </span>
            {activeAccount?.ccu &&
              !activeAccount.ccuRefreshError &&
              activeAccount.ccu.consumptionRateHourly > 0 && (
                <span className="hidden font-mono text-[12.5px] font-semibold text-[var(--accent-amber)] xl:inline">
                  -{activeAccount.ccu.consumptionRateHourly}/h
                </span>
              )}
            <ChevronDown className="h-4 w-4 text-[var(--text-muted)]" />
          </button>
        )}
      </div>

      {/* Center: Floating Runtime Capsule Strip + Unified Launch */}
      <div className="flex min-w-0 flex-1 items-center gap-2 px-1">
        {runtimes.length > 0 && (
          <div className="app-no-drag glass-pill flex h-[38px] max-w-full min-w-0 items-center gap-1 overflow-x-auto rounded-full px-1">
            {runtimes.map((rt) => (
              <RuntimePill
                key={rt.id}
                runtime={rt}
                active={rt.id === selectedRuntimeId}
                busyClosing={busyKey === `close-${rt.id}`}
                onSelect={() => setSelectedRuntimeId(rt.id)}
                onClose={(e) => void handleCloseRuntime(e, rt.id)}
              />
            ))}
          </div>
        )}

        {preemptedNotice && (
          <div className="app-no-drag flex h-[38px] shrink-0 items-center gap-2 rounded-full border border-[var(--accent-amber)]/40 bg-[var(--accent-amber-soft)] px-3.5 text-[13.5px] text-[var(--accent-amber)] backdrop-blur-xl">
            <span className="font-semibold">{preemptedNotice.accelerator} 已断开</span>
            <button
              type="button"
              disabled={relaunchingPreempted}
              onClick={() => void relaunchPreemptedRuntime()}
              className="inline-flex items-center gap-1 rounded-full bg-[var(--accent-amber)] px-2.5 py-0.5 text-[12.5px] font-semibold text-slate-950 transition hover:brightness-110 disabled:opacity-60"
            >
              {relaunchingPreempted ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <RotateCcw className="h-3.5 w-3.5" />
              )}
              恢复
            </button>
            <button
              type="button"
              title="忽略提示"
              onClick={() => dismissPreemptedNotice(preemptedNotice.runtimeId)}
              className="rounded-full p-0.5 opacity-75 hover:opacity-100"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {accounts.length > 0 && (
          <div className="app-no-drag relative shrink-0">
            <button
              ref={launchBtnRef}
              type="button"
              disabled={busyKey?.startsWith('connect-')}
              onClick={() => setLaunchMenuOpen((v) => !v)}
              onPointerMove={handleLiquidPointerMove}
              className="glass-btn liquid-sheen inline-flex h-[38px] items-center gap-1.5 rounded-full px-3.5 text-[14px] font-semibold"
            >
              {busyKey?.startsWith('connect-') ? (
                <Loader2 className="h-[18px] w-[18px] animate-spin text-[var(--accent-primary)]" />
              ) : (
                <Plus className="h-[18px] w-[18px] text-[var(--accent-primary)]" />
              )}
              <span>新建实例</span>
            </button>

            <GlassPopover
              open={launchMenuOpen}
              onClose={() => setLaunchMenuOpen(false)}
              anchorRef={launchBtnRef}
              className="w-72"
            >
              <div className="px-2 pb-2 pt-1 text-[12.5px] font-medium text-[var(--text-muted)]">
                一键连接加速器
              </div>
              <div className="grid grid-cols-2 gap-2">
                {QUICK_SPECS.map((item) => (
                  <button
                    key={item.acc}
                    type="button"
                    onPointerMove={handleLiquidPointerMove}
                    onClick={() => void handleQuickConnect(item.acc)}
                    className="glass-card-interactive liquid-sheen flex flex-col items-start rounded-2xl px-3 py-2.5 text-left"
                  >
                    <div className="flex w-full items-center justify-between gap-1">
                      <span className="text-[15px] font-bold text-[var(--text-primary)]">
                        {item.acc}
                      </span>
                      <span className="font-mono text-[12px] font-medium text-[var(--accent-primary)]">
                        {REFERENCE_CCU_RATES[item.acc]}/h
                      </span>
                    </div>
                    <span className="mt-0.5 text-[12.5px] text-[var(--text-muted)]">
                      {item.desc}
                    </span>
                  </button>
                ))}
              </div>
              <div className="mt-2.5 border-t border-[var(--divider)] pt-2">
                <button
                  type="button"
                  onClick={() => {
                    setLaunchMenuOpen(false);
                    onOpenLaunch();
                  }}
                  className="flex w-full items-center justify-between rounded-2xl px-3 py-2 text-[13.5px] text-[var(--text-secondary)] transition hover:bg-[var(--row-hover)] hover:text-[var(--text-primary)]"
                >
                  <span className="inline-flex items-center gap-2 font-medium">
                    <SlidersHorizontal className="h-4 w-4" />
                    高级开卡选项
                  </span>
                  <span className="text-[12px] text-[var(--text-muted)]">降级 / 高内存</span>
                </button>
              </div>
            </GlassPopover>
          </div>
        )}
      </div>

      {/* Right: Utility Liquid Capsule Cluster */}
      <div className="app-no-drag flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          onClick={onOpenCommandPalette}
          onPointerMove={handleLiquidPointerMove}
          title="打开命令面板 (Ctrl+K)"
          className="glass-btn liquid-sheen hidden h-[38px] items-center gap-2 rounded-full px-3.5 text-[13.5px] text-[var(--text-muted)] lg:inline-flex"
        >
          <Search className="h-4 w-4" />
          <span className="font-mono text-[12.5px]">Ctrl K</span>
        </button>

        {/* Aggregated MCP Status */}
        <div className="relative">
          <button
            ref={mcpBtnRef}
            type="button"
            onClick={() => setMcpMenuOpen((v) => !v)}
            onPointerMove={handleLiquidPointerMove}
            title="AI Agent / MCP 集成"
            className="glass-btn liquid-sheen inline-flex h-[38px] items-center gap-2 rounded-full px-3.5 text-[13.5px] font-semibold"
          >
            <span
              className={`h-2 w-2 rounded-full ${
                anyMcpReady ? 'bg-[var(--accent-emerald)]' : 'bg-[var(--accent-amber)]'
              }`}
            />
            <span className="text-[var(--text-secondary)]">MCP</span>
          </button>

          <GlassPopover
            open={mcpMenuOpen}
            onClose={() => setMcpMenuOpen(false)}
            anchorRef={mcpBtnRef}
            align="right"
            className="w-72 space-y-2"
          >
            <div className="px-2 pt-1 text-[12.5px] font-medium text-[var(--text-muted)]">
              本地 AI 助手桥接
            </div>
            <button
              type="button"
              disabled={busyKey === 'codex'}
              onPointerMove={handleLiquidPointerMove}
              onClick={() => void handleSyncCodex()}
              className="glass-card-interactive liquid-sheen flex w-full items-center justify-between rounded-2xl px-3.5 py-2.5 text-left text-[14px]"
            >
              <span className="inline-flex items-center gap-2.5">
                {busyKey === 'codex' ? (
                  <Loader2 className="h-[18px] w-[18px] animate-spin" />
                ) : (
                  <Bot className="h-[18px] w-[18px] text-[var(--accent-primary)]" />
                )}
                <span className="font-semibold text-[var(--text-primary)]">Codex</span>
              </span>
              <span
                className={`rounded-full px-2.5 py-0.5 text-[12px] font-semibold ${
                  codexReady
                    ? 'bg-[var(--accent-emerald-soft)] text-[var(--accent-emerald)]'
                    : 'bg-[var(--accent-amber-soft)] text-[var(--accent-amber)]'
                }`}
              >
                {codexReady ? '已同步' : '绑定'}
              </span>
            </button>

            <button
              type="button"
              disabled={busyKey === 'capy'}
              onPointerMove={handleLiquidPointerMove}
              onClick={() => void handleSyncCapy()}
              className="glass-card-interactive liquid-sheen flex w-full items-center justify-between rounded-2xl px-3.5 py-2.5 text-left text-[14px]"
            >
              <span className="inline-flex items-center gap-2.5">
                {busyKey === 'capy' ? (
                  <Loader2 className="h-[18px] w-[18px] animate-spin" />
                ) : (
                  <Plug className="h-[18px] w-[18px] text-[var(--accent-emerald)]" />
                )}
                <span className="font-semibold text-[var(--text-primary)]">Capy</span>
              </span>
              <span
                className={`rounded-full px-2.5 py-0.5 text-[12px] font-semibold ${
                  capyConnected
                    ? 'bg-[var(--accent-emerald-soft)] text-[var(--accent-emerald)]'
                    : capyReady
                      ? 'bg-[var(--accent-primary-soft)] text-[var(--accent-primary)]'
                      : 'bg-[var(--accent-amber-soft)] text-[var(--accent-amber)]'
                }`}
              >
                {capyConnected ? '已接入' : capyReady ? '复制' : '导入'}
              </span>
            </button>
          </GlassPopover>
        </div>

        <button
          type="button"
          onClick={onOpenLedger}
          title="算力账单"
          className="glass-btn flex h-[38px] w-[38px] items-center justify-center rounded-full text-[var(--text-secondary)] hover:text-[var(--accent-emerald)]"
        >
          <Receipt className="h-[18px] w-[18px]" />
        </button>

        <button
          type="button"
          title="同步算力与实例"
          disabled={busyKey === 'refresh'}
          onClick={() => void handleRefreshAll()}
          className="glass-btn flex h-[38px] w-[38px] items-center justify-center rounded-full text-[var(--text-secondary)]"
        >
          <RefreshCw className={`h-[18px] w-[18px] ${busyKey === 'refresh' ? 'animate-spin' : ''}`} />
        </button>

        <button
          type="button"
          onClick={toggleTheme}
          title={theme === 'dark' ? '切换浅色冰晶主题' : '切换深色液态玻璃主题'}
          className="glass-btn flex h-[38px] w-[38px] items-center justify-center rounded-full text-[var(--text-secondary)] hover:text-[var(--accent-primary)]"
        >
          <motion.span
            key={theme}
            initial={{ rotate: -45, opacity: 0.4, scale: 0.8 }}
            animate={{ rotate: 0, opacity: 1, scale: 1 }}
            transition={{ type: 'spring', stiffness: 420, damping: 24 }}
            className="block"
          >
            {theme === 'dark' ? (
              <Sun className="h-[18px] w-[18px]" />
            ) : (
              <Moon className="h-[18px] w-[18px]" />
            )}
          </motion.span>
        </button>

        <div className="mx-0.5 h-5 w-px bg-[var(--divider)]" />

        <button
          type="button"
          title="显示/隐藏监控岛"
          onClick={onToggleSidebar}
          className={`flex h-[38px] w-[38px] items-center justify-center rounded-full transition ${
            showSidebar
              ? 'border border-[var(--glass-active-pill-border)] bg-[var(--glass-active-pill)] text-[var(--accent-primary)] shadow-[var(--glass-highlight-sm)]'
              : 'glass-btn text-[var(--text-muted)]'
          }`}
        >
          <PanelLeft className="h-[18px] w-[18px]" />
        </button>

        <button
          type="button"
          title="显示/隐藏文件管理坞"
          onClick={onToggleFiles}
          className={`flex h-[38px] w-[38px] items-center justify-center rounded-full transition ${
            showFiles
              ? 'border border-[var(--glass-active-pill-border)] bg-[var(--glass-active-pill)] text-[var(--accent-primary)] shadow-[var(--glass-highlight-sm)]'
              : 'glass-btn text-[var(--text-muted)]'
          }`}
        >
          <PanelBottom className="h-[18px] w-[18px]" />
        </button>
      </div>
    </header>
  );
};
