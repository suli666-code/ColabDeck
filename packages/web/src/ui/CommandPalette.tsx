import type { AcceleratorModel } from '@colab-deck/shared';
import {
  CornerDownLeft,
  Cpu,
  Moon,
  PanelBottom,
  PanelLeft,
  Receipt,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Sun,
  UserCheck,
  Users,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api/client';
import {
  pushToast,
  refreshAll,
  refreshCcu,
  setSelectedRuntimeId,
  toggleTheme,
  useAccounts,
  useActiveAccount,
  useTheme,
} from '../store/workbenchStore';

interface PaletteAction {
  id: string;
  group: string;
  label: string;
  hint?: string;
  icon: React.ReactNode;
  run: () => void | Promise<void>;
}

export const CommandPalette: React.FC<{
  open: boolean;
  onClose: () => void;
  showSidebar: boolean;
  showFiles: boolean;
  onToggleSidebar: () => void;
  onToggleFiles: () => void;
  onOpenAccounts: () => void;
  onOpenLedger: () => void;
  onOpenLaunch: () => void;
  onOpenDriveSetup: () => void;
}> = ({
  open,
  onClose,
  showSidebar,
  showFiles,
  onToggleSidebar,
  onToggleFiles,
  onOpenAccounts,
  onOpenLedger,
  onOpenLaunch,
  onOpenDriveSetup,
}) => {
  const accounts = useAccounts();
  const activeAccount = useActiveAccount();
  const theme = useTheme();
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (open) {
      setQuery('');
      setSelectedIndex(0);
      window.setTimeout(() => inputRef.current?.focus(), 10);
    }
  }, [open]);

  const actions = useMemo<PaletteAction[]>(() => {
    const list: PaletteAction[] = [];

    const quickConnect = async (acc: AcceleratorModel) => {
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
      }
    };

    if (accounts.length > 0) {
      for (const acc of ['A100', 'L4', 'T4', 'CPU'] as AcceleratorModel[]) {
        list.push({
          id: `launch-${acc}`,
          group: '算力实例',
          label: `一键开卡 · ${acc}`,
          hint: acc === 'A100' ? 'High-MEM 优先' : undefined,
          icon: <Cpu className="h-[18px] w-[18px] text-[var(--accent-primary)]" />,
          run: () => quickConnect(acc),
        });
      }
      list.push({
        id: 'launch-advanced',
        group: '算力实例',
        label: '高级开卡配置',
        hint: '降级链 / 排队',
        icon: <SlidersHorizontal className="h-[18px] w-[18px] text-[var(--text-secondary)]" />,
        run: onOpenLaunch,
      });
    }

    list.push(
      {
        id: 'nav-accounts',
        group: '工作台',
        label: '管理 Google 账号与余额',
        icon: <Users className="h-[18px] w-[18px] text-[var(--text-secondary)]" />,
        run: onOpenAccounts,
      },
      {
        id: 'nav-drive',
        group: '工作台',
        label: '配置 Google Drive 自动挂载',
        icon: <Users className="h-[18px] w-[18px] text-[var(--accent-emerald)]" />,
        run: onOpenDriveSetup,
      },
      {
        id: 'nav-ledger',
        group: '工作台',
        label: '查看算力账单',
        icon: <Receipt className="h-[18px] w-[18px] text-[var(--accent-emerald)]" />,
        run: onOpenLedger,
      },
      {
        id: 'act-refresh',
        group: '工作台',
        label: '同步算力余额与运行实例',
        icon: <RefreshCw className="h-[18px] w-[18px] text-[var(--accent-primary)]" />,
        run: async () => {
          await refreshAll();
          await refreshCcu(true);
        },
      },
      {
        id: 'ui-theme',
        group: '界面与布局',
        label: theme === 'dark' ? '切换为浅色冰晶毛玻璃主题' : '切换为深色暗空液态玻璃主题',
        icon:
          theme === 'dark' ? (
            <Sun className="h-[18px] w-[18px] text-[var(--accent-amber)]" />
          ) : (
            <Moon className="h-[18px] w-[18px] text-[var(--accent-primary)]" />
          ),
        run: toggleTheme,
      },
      {
        id: 'ui-sidebar',
        group: '界面与布局',
        label: showSidebar ? '隐藏左侧硬件监控岛' : '显示左侧硬件监控岛',
        icon: <PanelLeft className="h-[18px] w-[18px] text-[var(--text-secondary)]" />,
        run: onToggleSidebar,
      },
      {
        id: 'ui-files',
        group: '界面与布局',
        label: showFiles ? '隐藏底部文件管理坞' : '显示底部文件管理坞',
        icon: <PanelBottom className="h-[18px] w-[18px] text-[var(--text-secondary)]" />,
        run: onToggleFiles,
      },
    );

    for (const acct of accounts) {
      if (!acct.isActive) {
        list.push({
          id: `switch-${acct.id}`,
          group: '切换主账号',
          label: acct.email,
          hint: acct.ccu?.subscriptionTier ?? 'NONE',
          icon: <UserCheck className="h-[18px] w-[18px] text-[var(--accent-emerald)]" />,
          run: async () => {
            await api.activateAccount(acct.id);
            pushToast('success', `已切换主账号：${acct.email}`);
          },
        });
      }
    }

    return list;
  }, [
    accounts,
    activeAccount?.id,
    onOpenAccounts,
    onOpenDriveSetup,
    onOpenLaunch,
    onOpenLedger,
    onToggleFiles,
    onToggleSidebar,
    showFiles,
    showSidebar,
    theme,
  ]);

  const filtered = useMemo(() => {
    const kw = query.trim().toLowerCase();
    if (!kw) return actions;
    return actions.filter(
      (a) =>
        a.label.toLowerCase().includes(kw) ||
        a.group.toLowerCase().includes(kw) ||
        (a.hint && a.hint.toLowerCase().includes(kw)),
    );
  }, [actions, query]);

  useEffect(() => {
    setSelectedIndex((prev) => Math.min(prev, Math.max(0, filtered.length - 1)));
  }, [filtered.length]);

  const execute = (action?: PaletteAction) => {
    if (!action) return;
    onClose();
    void action.run();
  };

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          key="cmd-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.16 }}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) onClose();
          }}
          className="app-no-drag fixed inset-0 z-50 flex items-start justify-center bg-[var(--glass-backdrop)] px-5 pt-[13vh] backdrop-blur-xl"
        >
          <motion.div
            key="cmd-panel"
            initial={{ opacity: 0, scale: 0.955, y: -10 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.965, y: -6 }}
            transition={{ type: 'spring', stiffness: 410, damping: 32 }}
            className="glass-elevated relative w-full max-w-2xl overflow-hidden rounded-[26px]"
          >
            <div className="glass-header flex items-center gap-3 px-5 py-4">
              <Search className="h-[18px] w-[18px] shrink-0 text-[var(--text-muted)]" />
              <input
                ref={inputRef}
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setSelectedIndex((i) => Math.min(filtered.length - 1, i + 1));
                  } else if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setSelectedIndex((i) => Math.max(0, i - 1));
                  } else if (e.key === 'Enter') {
                    e.preventDefault();
                    execute(filtered[selectedIndex]);
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    onClose();
                  }
                }}
                placeholder="搜索指令、卡型、账号或界面操作..."
                className="w-full bg-transparent text-[15.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
              />
              <kbd className="shrink-0 rounded-lg border border-[var(--border-subtle)] bg-[var(--glass-surface-1)] px-2 py-0.5 font-mono text-[12px] text-[var(--text-muted)]">
                ESC
              </kbd>
            </div>

            <div className="max-h-96 overflow-y-auto p-2.5">
              {filtered.length === 0 ? (
                <div className="py-12 text-center text-[14px] text-[var(--text-muted)]">
                  没有匹配的快捷指令
                </div>
              ) : (
                filtered.map((item, idx) => {
                  const active = idx === selectedIndex;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onMouseEnter={() => setSelectedIndex(idx)}
                      onClick={() => execute(item)}
                      className={`flex w-full items-center justify-between gap-3 rounded-2xl px-3.5 py-2.5 text-left text-[14.5px] transition-colors ${
                        active
                          ? 'bg-[var(--glass-active-pill)] text-[var(--text-primary)]'
                          : 'text-[var(--text-secondary)] hover:bg-[var(--row-hover)]'
                      }`}
                    >
                      <div className="flex min-w-0 items-center gap-3">
                        {item.icon}
                        <span className="truncate font-medium">{item.label}</span>
                        <span className="shrink-0 rounded-full bg-[var(--glass-surface-1)] px-2 py-0.5 text-[12px] text-[var(--text-muted)]">
                          {item.group}
                        </span>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        {item.hint && (
                          <span className="font-mono text-[12.5px] text-[var(--text-muted)]">
                            {item.hint}
                          </span>
                        )}
                        {active && (
                          <CornerDownLeft className="h-4 w-4 text-[var(--accent-primary)]" />
                        )}
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
};
