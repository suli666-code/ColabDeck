import {
  isLightTheme,
  isThemeId,
  type AcceleratorModel,
  type AccountSummary,
  type AppSettings,
  type CapyIntegrationStatus,
  type CodexIntegrationStatus,
  type DriveCredentialSummary,
  type LedgerSummary,
  type PreemptedRuntimeNotice,
  type RuntimeInstance,
  type RuntimeQueueState,
  type ServerEvent,
  type TelemetrySnapshot,
  type ThemeId,
  type TransferTask,
} from '@colab-deck/shared';
import { api } from '../api/client';
import { createStore, useStoreSelector } from './createStore';

export type ThemeMode = ThemeId;

export interface PendingDriveAuth {
  runtimeId: string;
  consentUrl: string;
  fallbackFromRclone?: boolean;
  fallbackReason?: string;
}

export interface ToastMessage {
  id: string;
  kind: 'info' | 'success' | 'warning' | 'error';
  text: string;
}

export interface WorkbenchState {
  theme: ThemeMode;
  previewTheme: ThemeMode | null;
  darkTerminalOnLight: boolean;
  wsConnected: boolean;
  accounts: AccountSummary[];
  refreshingCcu: boolean;
  runtimes: RuntimeInstance[];
  selectedRuntimeId: string | null;
  telemetryByRuntime: Record<string, TelemetrySnapshot[]>;
  ledgerSummary: LedgerSummary | null;
  settings: AppSettings | null;
  queueProgress: { requestId: string; accountId: string; state: RuntimeQueueState } | null;
  pendingDriveAuths: PendingDriveAuth[];
  preemptedNotice: PreemptedRuntimeNotice | null;
  relaunchingPreempted: boolean;
  toasts: ToastMessage[];
  transfers: TransferTask[];
  codexStatus: CodexIntegrationStatus | null;
  capyStatus: CapyIntegrationStatus | null;
  driveCredentials: DriveCredentialSummary[];
}

const THEME_STORAGE_KEY = 'colabdeck.theme';
const DARK_TERM_STORAGE_KEY = 'colabdeck.darkTerminalOnLight';

function readInitialTheme(): ThemeMode {
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (isThemeId(saved)) return saved;
  } catch {
    // Ignore storage access errors
  }
  return 'dark';
}

function readInitialDarkTerminalOnLight(): boolean {
  try {
    return window.localStorage.getItem(DARK_TERM_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

export interface ApplyThemeOptions {
  persist?: boolean;
  notifyDesktop?: boolean;
  darkTerminalOnLight?: boolean;
}

export function applyDocumentTheme(
  theme: ThemeMode,
  options: boolean | ApplyThemeOptions = true,
): void {
  const opts: ApplyThemeOptions =
    typeof options === 'boolean' ? { persist: options, notifyDesktop: options } : options;
  const persist = opts.persist ?? true;
  const notifyDesktop = opts.notifyDesktop ?? true;
  const darkTermOnLight = opts.darkTerminalOnLight ?? readInitialDarkTerminalOnLight();

  if (typeof document !== 'undefined') {
    document.documentElement.dataset.theme = theme;
    document.documentElement.dataset.terminalTone =
      isLightTheme(theme) && darkTermOnLight ? 'dark' : 'auto';
  }
  if (persist) {
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // Ignore storage access errors
    }
  }
  if (notifyDesktop && typeof fetch !== 'undefined') {
    void fetch('/api/desktop/theme', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ theme }),
    }).catch(() => undefined);
  }
}

const initialTheme = typeof window !== 'undefined' ? readInitialTheme() : 'dark';
const initialDarkTerminalOnLight =
  typeof window !== 'undefined' ? readInitialDarkTerminalOnLight() : false;
if (typeof document !== 'undefined') {
  document.documentElement.dataset.theme = initialTheme;
  document.documentElement.dataset.terminalTone =
    isLightTheme(initialTheme) && initialDarkTerminalOnLight ? 'dark' : 'auto';
}

export const workbenchStore = createStore<WorkbenchState>({
  theme: initialTheme,
  previewTheme: null,
  darkTerminalOnLight: initialDarkTerminalOnLight,
  wsConnected: false,
  accounts: [],
  refreshingCcu: false,
  runtimes: [],
  selectedRuntimeId: null,
  telemetryByRuntime: {},
  ledgerSummary: null,
  settings: null,
  queueProgress: null,
  pendingDriveAuths: [],
  preemptedNotice: null,
  relaunchingPreempted: false,
  toasts: [],
  transfers: [],
  codexStatus: null,
  capyStatus: null,
  driveCredentials: [],
});

const EMPTY_TELEMETRY: TelemetrySnapshot[] = [];

export function shallowEqualArray<T>(a: readonly T[], b: readonly T[]): boolean {
  if (Object.is(a, b)) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!Object.is(a[i], b[i])) return false;
  }
  return true;
}

// Actions
export function setTheme(theme: ThemeMode): void {
  const { darkTerminalOnLight } = workbenchStore.getState();
  workbenchStore.setState({ theme, previewTheme: null });
  applyDocumentTheme(theme, {
    persist: true,
    notifyDesktop: true,
    darkTerminalOnLight,
  });
}

export function setPreviewTheme(previewTheme: ThemeMode | null): void {
  const state = workbenchStore.getState();
  if (state.previewTheme === previewTheme) return;
  workbenchStore.setState({ previewTheme });
  applyDocumentTheme(previewTheme ?? state.theme, {
    persist: false,
    notifyDesktop: false,
    darkTerminalOnLight: state.darkTerminalOnLight,
  });
}

export function setDarkTerminalOnLight(enabled: boolean): void {
  try {
    window.localStorage.setItem(DARK_TERM_STORAGE_KEY, enabled ? 'true' : 'false');
  } catch {
    // Ignore storage access errors
  }
  const state = workbenchStore.getState();
  workbenchStore.setState({ darkTerminalOnLight: enabled });
  applyDocumentTheme(state.previewTheme ?? state.theme, {
    persist: false,
    notifyDesktop: false,
    darkTerminalOnLight: enabled,
  });
}

export function toggleTheme(): void {
  setTheme(isLightTheme(workbenchStore.getState().theme) ? 'dark' : 'light');
}

export function setSelectedRuntimeId(id: string | null): void {
  workbenchStore.setState({ selectedRuntimeId: id });
}

export function setPendingDriveAuth(val: PendingDriveAuth): void {
  workbenchStore.setState(({ pendingDriveAuths, runtimes }) => {
    const runtime = runtimes.find((rt) => rt.id === val.runtimeId);
    if (runtime?.status !== 'connected' || runtime.driveMounted) return {};
    const next = [...pendingDriveAuths];
    const index = next.findIndex((item) => item.runtimeId === val.runtimeId);
    if (index < 0) next.push(val);
    else next[index] = val;
    return { pendingDriveAuths: next };
  });
}

export function clearPendingDriveAuth(runtimeId: string, consentUrl?: string): void {
  workbenchStore.setState(({ pendingDriveAuths }) => ({
    pendingDriveAuths: pendingDriveAuths.filter(
      (item) => item.runtimeId !== runtimeId || (consentUrl !== undefined && item.consentUrl !== consentUrl),
    ),
  }));
}

export function mergeRuntimeTelemetry(runtimeId: string, samples: TelemetrySnapshot[]): void {
  workbenchStore.setState((prev) => {
    if (!prev.runtimes.some((rt) => rt.id === runtimeId && rt.status === 'connected')) return prev;
    const current = prev.telemetryByRuntime[runtimeId] ?? EMPTY_TELEMETRY;
    const incoming = samples.filter((sample) => sample.runtimeId === runtimeId);
    if (!incoming.length) return prev;
    const last = current.at(-1);
    let history: TelemetrySnapshot[];
    if (incoming.length === 1 && (!last || incoming[0].timestamp > last.timestamp)) {
      history = [...current.slice(-59), incoming[0]];
    } else {
      // HTTP history can arrive after a newer WebSocket tick.
      const byTime = new Map([...current, ...incoming].map((sample) => [sample.timestamp, sample]));
      history = Array.from(byTime.values())
        .sort((a, b) => a.timestamp.localeCompare(b.timestamp))
        .slice(-60);
    }
    return { telemetryByRuntime: { ...prev.telemetryByRuntime, [runtimeId]: history } };
  });
}

export function setCodexStatus(status: CodexIntegrationStatus | null): void {
  workbenchStore.setState({ codexStatus: status });
}

export function setCapyStatus(status: CapyIntegrationStatus | null): void {
  workbenchStore.setState({ capyStatus: status });
}

const toastTimers = new Map<string, number>();

export function pushToast(kind: ToastMessage['kind'], text: string): void {
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  workbenchStore.setState((prev) => ({
    toasts: [...prev.toasts.slice(-4), { id, kind, text }],
  }));
  const timer = window.setTimeout(() => {
    toastTimers.delete(id);
    dismissToast(id);
  }, 4500);
  toastTimers.set(id, timer);
}

export function dismissToast(id: string): void {
  const timer = toastTimers.get(id);
  if (timer !== undefined) {
    window.clearTimeout(timer);
    toastTimers.delete(id);
  }
  workbenchStore.setState((prev) => ({
    toasts: prev.toasts.filter((t) => t.id !== id),
  }));
}

export function dismissTransfer(id: string): void {
  workbenchStore.setState((prev) => ({
    transfers: prev.transfers.filter((t) => t.id !== id),
  }));
}

export function clearCompletedTransfers(): void {
  workbenchStore.setState((prev) => ({
    transfers: prev.transfers.filter(
      (t) => t.status !== 'completed' && t.status !== 'failed' && t.status !== 'cancelled',
    ),
  }));
}

export async function refreshCcu(notify = true): Promise<void> {
  workbenchStore.setState({ refreshingCcu: true });
  try {
    const res = await api.refreshAllCcu();
    workbenchStore.setState({ accounts: res.accounts });
    const sum = await api.getLedgerSummary();
    workbenchStore.setState({ ledgerSummary: sum.summary });
    const failed = res.accounts.filter((a) => a.ccuRefreshError || !a.ccu);
    if (notify && failed.length) {
      pushToast('warning', `${failed.length} 个账号未能更新 CU 余额，请查看账号管理`);
    } else if (notify && res.accounts.length) {
      pushToast('success', 'CU 余额已刷新');
    }
  } catch (err) {
    pushToast('error', err instanceof Error ? err.message : '账单刷新失败');
  } finally {
    workbenchStore.setState({ refreshingCcu: false });
  }
}

function applyRuntimeList(prev: WorkbenchState, runtimes: RuntimeInstance[]) {
  const selected = runtimes.find((rt) => rt.id === prev.selectedRuntimeId)
    ?? runtimes.find((rt) => rt.ownership === 'managed')
    ?? runtimes[0];
  const connected = new Map(runtimes.filter((rt) => rt.status === 'connected').map((rt) => [rt.id, rt]));
  return {
    runtimes,
    selectedRuntimeId: selected?.id ?? null,
    telemetryByRuntime: Object.fromEntries(
      Object.entries(prev.telemetryByRuntime).filter(([id]) => connected.has(id)),
    ),
    pendingDriveAuths: prev.pendingDriveAuths.filter(
      (auth) => connected.get(auth.runtimeId)?.driveMounted === false,
    ),
  };
}

let refreshSequence = 0;

export async function refreshAll(): Promise<void> {
  const sequence = ++refreshSequence;
  const start = workbenchStore.getState();
  const [accts, rts, sum, cfg, tr, codex, capy, driveCreds] = await Promise.all([
    api.listAccounts(),
    api.listRuntimes(),
    api.getLedgerSummary(),
    api.getSettings(),
    api.listTransfers().catch(() => null),
    api.getCodexStatus().catch(() => null),
    api.getCapyStatus().catch(() => null),
    api.listDriveCredentials().catch(() => null),
  ]);

  if (sequence !== refreshSequence) return;
  // Keep slices already updated by live events during the parallel requests.
  workbenchStore.setState((prev) => ({
    ...(prev.accounts === start.accounts ? { accounts: accts.accounts } : {}),
    ...(prev.runtimes === start.runtimes ? applyRuntimeList(prev, rts.runtimes) : {}),
    ...(prev.ledgerSummary === start.ledgerSummary ? { ledgerSummary: sum.summary } : {}),
    settings: cfg.settings,
    ...(tr && prev.transfers === start.transfers ? { transfers: tr.transfers } : {}),
    ...(codex && prev.codexStatus === start.codexStatus ? { codexStatus: codex.status } : {}),
    ...(capy && prev.capyStatus === start.capyStatus ? { capyStatus: capy.status } : {}),
    ...(driveCreds && prev.driveCredentials === start.driveCredentials
      ? { driveCredentials: driveCreds.credentials } : {}),
  }));
}

export function dismissPreemptedNotice(runtimeId?: string): void {
  const targetId = runtimeId ?? workbenchStore.getState().preemptedNotice?.runtimeId;
  if (targetId) {
    void api.dismissPreempted(targetId).catch(() => undefined);
  }
  workbenchStore.setState({ preemptedNotice: null });
}

export async function relaunchPreemptedRuntime(
  overrideNotice?: PreemptedRuntimeNotice,
): Promise<void> {
  const state = workbenchStore.getState();
  const target = overrideNotice ?? state.preemptedNotice;
  if (!target || state.relaunchingPreempted) return;
  workbenchStore.setState({ relaunchingPreempted: true });
  try {
    const fallbacks: AcceleratorModel[] =
      target.accelerator === 'A100'
        ? ['L4', 'T4']
        : target.accelerator === 'L4'
          ? ['T4']
          : [];
    const res = await api.connectRuntime({
      accountId: target.accountId,
      label: target.label,
      variant: target.variant,
      accelerator: target.accelerator,
      fallbackAccelerators: fallbacks,
      highMem: target.shape === 'SHAPE_HIGHMEM',
      retryOnUnavailable: true,
      retryIntervalSec: 8,
      maxRetryAttempts: 4,
    });
    setSelectedRuntimeId(res.runtime.id);
    await api.dismissPreempted(target.runtimeId).catch(() => undefined);
    workbenchStore.setState((prev) => ({
      preemptedNotice:
        prev.preemptedNotice?.runtimeId === target.runtimeId ? null : prev.preemptedNotice,
    }));
    pushToast(
      'success',
      `已重开 ${res.runtime.accelerator} (${res.runtime.endpoint})，正在恢复工作区`,
    );
  } catch (err) {
    pushToast('error', err instanceof Error ? err.message : '重开实例失败');
  } finally {
    workbenchStore.setState({ relaunchingPreempted: false });
  }
}

export function handleServerEvent(event: ServerEvent): void {
  switch (event.type) {
    case 'accounts.updated':
      workbenchStore.setState({ accounts: event.accounts });
      break;
    case 'runtimes.updated':
      workbenchStore.setState((prev) => ({
        ...applyRuntimeList(prev, event.runtimes),
        queueProgress: null,
      }));
      break;
    case 'runtime.queue_progress':
      workbenchStore.setState({
        queueProgress: {
          requestId: event.requestId,
          accountId: event.accountId,
          state: event.state,
        },
      });
      break;
    case 'runtime.preempted':
      workbenchStore.setState({ preemptedNotice: event.notice });
      pushToast(
        'warning',
        `实例 ${event.notice.accelerator} 已被远端回收，终端输出与云盘工作区已保留`,
      );
      break;
    case 'telemetry.tick':
      mergeRuntimeTelemetry(event.snapshot.runtimeId, [event.snapshot]);
      break;
    case 'drive.auth_required':
      setPendingDriveAuth(event);
      if (event.fallbackFromRclone && event.fallbackReason) {
        pushToast('warning', `Drive 自动挂载已降级：${event.fallbackReason}`);
      }
      break;
    case 'drive.mount_status':
      if (event.status !== 'mounting') clearPendingDriveAuth(event.runtimeId);
      if (event.status === 'mounted') {
        const timingParts: string[] = [];
        if (typeof event.timings?.kernelMs === 'number') {
          timingParts.push(`内核 ${(event.timings.kernelMs / 1000).toFixed(1)}s`);
        }
        if (typeof event.timings?.prepMs === 'number') {
          timingParts.push(`准备 ${(event.timings.prepMs / 1000).toFixed(1)}s`);
        }
        if (typeof event.timings?.mountMs === 'number') {
          timingParts.push(`挂载 ${(event.timings.mountMs / 1000).toFixed(1)}s`);
        }
        if (
          typeof event.timings?.workspaceMs === 'number' &&
          event.timings.workspaceMs >= 500
        ) {
          timingParts.push(`工作区 ${(event.timings.workspaceMs / 1000).toFixed(1)}s`);
        }
        const timingDetail = timingParts.length > 0 ? `：${timingParts.join(' / ')}` : '';
        const timingLabel =
          typeof event.durationMs === 'number' && event.durationMs > 0
            ? ` · ${(event.durationMs / 1000).toFixed(1)}s${timingDetail}`
            : '';
        pushToast(
          'success',
          event.method === 'rclone' || event.method === 'ocamlfuse'
            ? `Google Drive 已自动挂载（${event.method}${timingLabel}），/content/workspace 已就绪`
            : 'Google Drive 与 /content/workspace 工作区已就绪',
        );
      } else if (event.status === 'cancelled') {
        pushToast('info', '已取消 Google Drive 挂载授权');
      } else if (event.status === 'error') {
        pushToast('error', `Drive 挂载失败: ${event.message || '未知错误'}`);
      }
      break;
    case 'drive.credentials_updated':
      workbenchStore.setState({ driveCredentials: event.credentials });
      break;
    case 'transfer.updated':
      workbenchStore.setState((prev) => {
        const idx = prev.transfers.findIndex((t) => t.id === event.task.id);
        if (idx === -1) {
          return { transfers: [event.task, ...prev.transfers].slice(0, 25) };
        }
        const next = [...prev.transfers];
        next[idx] = event.task;
        return { transfers: next };
      });
      break;
    case 'ledger.updated':
      workbenchStore.setState({ ledgerSummary: event.summary });
      break;
    case 'training.alert':
      pushToast(event.level, `${event.title}: ${event.message}`);
      break;
    case 'codex.activity':
      workbenchStore.setState((prev) => ({
        codexStatus: prev.codexStatus
          ? {
              ...prev.codexStatus,
              lastMcpCallAt: event.timestamp,
              lastMcpTool: event.toolName,
            }
          : prev.codexStatus,
      }));
      break;
    case 'capy.activity':
      workbenchStore.setState((prev) => ({
        capyStatus: prev.capyStatus
          ? {
              ...prev.capyStatus,
              lastMcpCallAt: event.timestamp,
              lastMcpTool: event.toolName,
            }
          : prev.capyStatus,
      }));
      break;
  }
}

// Fine-grained React hooks (isolate high-frequency telemetry & transfer ticks)
export function useTheme(): ThemeMode {
  return useStoreSelector(workbenchStore, (s) => s.theme);
}

export function useEffectiveTheme(): ThemeMode {
  return useStoreSelector(workbenchStore, (s) => s.previewTheme ?? s.theme);
}

export function useDarkTerminalOnLight(): boolean {
  return useStoreSelector(workbenchStore, (s) => s.darkTerminalOnLight);
}

export function useWsConnected(): boolean {
  return useStoreSelector(workbenchStore, (s) => s.wsConnected);
}

export function useAccounts(): AccountSummary[] {
  return useStoreSelector(workbenchStore, (s) => s.accounts);
}

export function useActiveAccount(): AccountSummary | null {
  return useStoreSelector(workbenchStore, (s) => s.accounts.find((a) => a.isActive) ?? s.accounts[0] ?? null);
}

export function useRuntimes(): RuntimeInstance[] {
  return useStoreSelector(workbenchStore, (s) => s.runtimes);
}

export function useSelectedRuntimeId(): string | null {
  return useStoreSelector(workbenchStore, (s) => s.selectedRuntimeId);
}

export function useSelectedRuntime(): RuntimeInstance | null {
  return useStoreSelector(
    workbenchStore,
    (s) => s.runtimes.find((r) => r.id === s.selectedRuntimeId) ?? null,
  );
}

export function useRuntimeTelemetry(runtimeId: string | null): TelemetrySnapshot[] {
  return useStoreSelector(workbenchStore, (s) =>
    runtimeId ? (s.telemetryByRuntime[runtimeId] ?? EMPTY_TELEMETRY) : EMPTY_TELEMETRY,
  );
}

export function useRuntimeKeepAlive(runtimeId: string): boolean {
  return useStoreSelector(workbenchStore, (s) => {
    const list = s.telemetryByRuntime[runtimeId];
    return Boolean(list && list.length > 0 && list[list.length - 1].keepAliveActive);
  });
}

export function useTransfers(): TransferTask[] {
  return useStoreSelector(workbenchStore, (s) => s.transfers);
}

export function useToasts(): ToastMessage[] {
  return useStoreSelector(workbenchStore, (s) => s.toasts);
}

export function useSettings(): AppSettings | null {
  return useStoreSelector(workbenchStore, (s) => s.settings);
}

export function useDriveCredentials(): DriveCredentialSummary[] {
  return useStoreSelector(workbenchStore, (s) => s.driveCredentials);
}

export function useLedgerSummary(): LedgerSummary | null {
  return useStoreSelector(workbenchStore, (s) => s.ledgerSummary);
}

export function useQueueProgress() {
  return useStoreSelector(workbenchStore, (s) => s.queueProgress);
}

export function usePendingDriveAuth(): PendingDriveAuth | null {
  return useStoreSelector(workbenchStore, (s) => s.pendingDriveAuths[0] ?? null);
}

export function usePreemptedNotice(): PreemptedRuntimeNotice | null {
  return useStoreSelector(workbenchStore, (s) => s.preemptedNotice);
}

export function useRelaunchingPreempted(): boolean {
  return useStoreSelector(workbenchStore, (s) => s.relaunchingPreempted);
}

export function useRefreshingCcu(): boolean {
  return useStoreSelector(workbenchStore, (s) => s.refreshingCcu);
}

export function useCodexStatus(): CodexIntegrationStatus | null {
  return useStoreSelector(workbenchStore, (s) => s.codexStatus);
}

export function useCapyStatus(): CapyIntegrationStatus | null {
  return useStoreSelector(workbenchStore, (s) => s.capyStatus);
}
