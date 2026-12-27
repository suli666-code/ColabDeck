import type { ServerEvent } from '@colab-deck/shared';
import React, { useEffect } from 'react';
import { finishStartupWhenReady } from '../startup';
import {
  applyDocumentTheme,
  handleServerEvent,
  refreshAll,
  workbenchStore,
} from '../store/workbenchStore';

export {
  clearCompletedTransfers,
  dismissPreemptedNotice,
  dismissToast,
  dismissTransfer,
  pushToast,
  refreshAll,
  refreshCcu,
  relaunchPreemptedRuntime,
  setCapyStatus,
  setCodexStatus,
  setDarkTerminalOnLight,
  setPendingDriveAuth,
  setPreviewTheme,
  setSelectedRuntimeId,
  setTheme,
  toggleTheme,
  useAccounts,
  useActiveAccount,
  useCapyStatus,
  useCodexStatus,
  useDarkTerminalOnLight,
  useDriveCredentials,
  useEffectiveTheme,
  useLedgerSummary,
  usePendingDriveAuth,
  usePreemptedNotice,
  useQueueProgress,
  useRefreshingCcu,
  useRelaunchingPreempted,
  useRuntimes,
  useRuntimeKeepAlive,
  useRuntimeTelemetry,
  useSelectedRuntime,
  useSelectedRuntimeId,
  useSettings,
  useTheme,
  useToasts,
  useTransfers,
  useWsConnected,
  type PendingDriveAuth,
  type ToastMessage,
} from '../store/workbenchStore';

/**
 * Mounts initial data hydration, theme sync to Electron host, and resilient /ws/events bridge.
 * Deliberately renders children directly with no monolithic Context value so high-frequency ticks
 * never trigger subtree-wide re-renders.
 */
export const ColabDeckProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  useEffect(() => {
    const state = workbenchStore.getState();
    applyDocumentTheme(state.theme, {
      persist: false,
      notifyDesktop: true,
      darkTerminalOnLight: state.darkTerminalOnLight,
    });
    return finishStartupWhenReady(refreshAll().catch(() => undefined), state.theme);
  }, []);

  useEffect(() => {
    let ws: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let retryAttempt = 0;
    let disposed = false;

    const connect = () => {
      if (disposed) return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(`${proto}//${window.location.host}/ws/events`);

      ws.onopen = () => {
        if (disposed) return;
        retryAttempt = 0;
        // The server replays the pending authorizations for this connection.
        workbenchStore.setState({ wsConnected: true, pendingDriveAuths: [] });
      };

      ws.onclose = () => {
        if (disposed) return;
        workbenchStore.setState({ wsConnected: false });
        const delay = Math.min(8000, 1200 * Math.pow(1.4, retryAttempt++));
        reconnectTimer = window.setTimeout(connect, delay);
      };

      ws.onmessage = (ev) => {
        if (disposed) return;
        try {
          const event = JSON.parse(String(ev.data)) as ServerEvent;
          handleServerEvent(event);
        } catch {
          // Ignore malformed WS message
        }
      };
    };

    connect();
    return () => {
      disposed = true;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      ws?.close();
    };
  }, []);

  return <>{children}</>;
};
