import type { AcceleratorModel, RuntimeShape, RuntimeVariant } from '@colab-deck/shared';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { Terminal } from '@xterm/xterm';
import React, { useEffect, useRef } from 'react';
import type { ThemeMode } from '../store/workbenchStore';
import { getTerminalTheme } from '../themes/terminalThemes';

export interface TermTab {
  id: string;
  title: string;
  sessionId: string;
  isPrimary: boolean;
  runtimeId: string;
  accountId: string;
  accountEmail: string;
  label: string;
  variant: RuntimeVariant;
  accelerator: AcceleratorModel;
  shape: RuntimeShape;
}

const DA1_RESPONSE_RE = /\x1b\[\?[\d;]*c/g;
const DA2_RESPONSE_RE = /\x1b\[>[\d;]*c/g;
const DA3_RESPONSE_RE = /\x1bP!\|[0-9a-fA-F]*\x1b\\/g;
const XTVERSION_RESPONSE_RE = /\x1bP>\|[^\x1b]*\x1b\\/g;
const DECRPM_RESPONSE_RE = /\x1b\[\??\d+;\d+\$y/g;
const OSC_COLOR_RESPONSE_RE = /\x1b\](?:4;\d+|1[012]);rgb:[^\x07\x1b]*(?:\x07|\x1b\\)/g;
const DSR_CPR_RESPONSE_RE = /\x1b\[(?:0n|\d+;\d+R)/g;

function stripTerminalAutoResponses(
  raw: string,
  opts?: { includeCursorReports?: boolean },
): string {
  if (!raw) return raw;
  let out = raw
    .replace(DA1_RESPONSE_RE, '')
    .replace(DA2_RESPONSE_RE, '')
    .replace(DA3_RESPONSE_RE, '')
    .replace(XTVERSION_RESPONSE_RE, '')
    .replace(DECRPM_RESPONSE_RE, '')
    .replace(OSC_COLOR_RESPONSE_RE, '');
  if (opts?.includeCursorReports) {
    out = out.replace(DSR_CPR_RESPONSE_RE, '');
  }
  return out;
}

const RESIZE_DEBOUNCE_MS = 80;

const TerminalPane: React.FC<{
  tab: TermTab;
  active: boolean;
  theme: ThemeMode;
  darkTerminalOnLight: boolean;
  runtimeLive: boolean;
  closingTabIdsRef: React.MutableRefObject<Set<string>>;
}> = ({ tab, active, theme, darkTerminalOnLight, runtimeLive, closingTabIdsRef }) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const replayPendingRef = useRef(0);
  const connectRef = useRef<(() => void) | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const lastSentSizeRef = useRef<{ cols: number; rows: number } | null>(null);
  const runtimeLiveRef = useRef(runtimeLive);
  const themeRef = useRef(theme);
  const darkTerminalRef = useRef(darkTerminalOnLight);
  runtimeLiveRef.current = runtimeLive;
  themeRef.current = theme;
  darkTerminalRef.current = darkTerminalOnLight;

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const term = new Terminal({
      cursorBlink: true,
      scrollback: 10000,
      fontSize: 15.5,
      lineHeight: 1.38,
      fontFamily: '"JetBrains Mono Variable", "JetBrains Mono", "Cascadia Code", Consolas, monospace',
      theme: getTerminalTheme(themeRef.current, darkTerminalRef.current),
    });
    const fitAddon = new FitAddon();
    const linksAddon = new WebLinksAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(linksAddon);
    term.open(el);
    if (el.clientWidth > 0 && el.clientHeight > 0) {
      fitAddon.fit();
    }
    termRef.current = term;
    fitRef.current = fitAddon;
    replayPendingRef.current = 0;

    let disposed = false;
    let resizeTimer: number | null = null;
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const qs = tab.isPrimary ? '' : `?sessionId=${encodeURIComponent(tab.sessionId)}`;
    const wsUrl = `${proto}//${window.location.host}/ws/terminal/${encodeURIComponent(tab.runtimeId)}${qs}`;

    const sendResizeIfChanged = (ws: WebSocket | null) => {
      if (el.clientWidth > 0 && el.clientHeight > 0) {
        fitAddon.fit();
      }
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      if (term.cols <= 0 || term.rows <= 0) return;
      const last = lastSentSizeRef.current;
      if (!last || last.cols !== term.cols || last.rows !== term.rows) {
        lastSentSizeRef.current = { cols: term.cols, rows: term.rows };
        ws.send(JSON.stringify({ cols: term.cols, rows: term.rows }));
      }
    };

    const scheduleResize = () => {
      if (resizeTimer !== null) {
        window.clearTimeout(resizeTimer);
      }
      resizeTimer = window.setTimeout(() => {
        resizeTimer = null;
        try {
          if (el.clientWidth <= 0 || el.clientHeight <= 0) return;
          sendResizeIfChanged(wsRef.current);
        } catch {
          // Ignore when hidden
        }
      }, RESIZE_DEBOUNCE_MS);
    };

    const connectSocket = (attempt = 0) => {
      if (disposed || !runtimeLiveRef.current || wsRef.current) return;
      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      ws.onopen = () => {
        if (disposed || wsRef.current !== ws) return;
        lastSentSizeRef.current = null;
        sendResizeIfChanged(ws);
      };

      ws.onmessage = (ev) => {
        if (disposed || wsRef.current !== ws) return;
        try {
          const parsed = JSON.parse(String(ev.data)) as { data?: string; replay?: boolean };
          if (typeof parsed.data === 'string') {
            if (parsed.replay) {
              replayPendingRef.current += 1;
              term.write(parsed.data, () => {
                replayPendingRef.current = Math.max(0, replayPendingRef.current - 1);
              });
            } else {
              attempt = 0;
              term.write(parsed.data);
            }
            return;
          }
        } catch {
          // Fallback to raw text
        }
        term.write(String(ev.data));
      };

      ws.onclose = () => {
        if (disposed || wsRef.current !== ws) return;
        wsRef.current = null;
        if (runtimeLiveRef.current && attempt < 6) {
          reconnectTimerRef.current = window.setTimeout(() => {
            reconnectTimerRef.current = null;
            connectSocket(attempt + 1);
          }, 1200);
        }
      };
    };

    connectRef.current = connectSocket;
    connectSocket();

    const dataDisp = term.onData((data) => {
      const filtered = stripTerminalAutoResponses(data, {
        includeCursorReports: replayPendingRef.current > 0,
      });
      if (filtered.length > 0 && wsRef.current?.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify({ data: filtered }));
      }
    });

    const resizeObserver = new ResizeObserver(() => {
      scheduleResize();
    });
    resizeObserver.observe(el);

    return () => {
      disposed = true;
      connectRef.current = null;
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      if (resizeTimer !== null) window.clearTimeout(resizeTimer);
      resizeObserver.disconnect();
      dataDisp.dispose();
      const ws = wsRef.current;
      wsRef.current = null;
      const closedByUser = closingTabIdsRef.current.delete(tab.id);
      if (ws) {
        if (closedByUser) {
          try {
            ws.close(4000, 'tab_closed');
          } catch {
            ws.close();
          }
        } else {
          ws.close();
        }
      }
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      lastSentSizeRef.current = null;
    };
  }, [tab.runtimeId, tab.sessionId]);

  useEffect(() => {
    if (runtimeLive && !wsRef.current && reconnectTimerRef.current === null) {
      // Release can fail after the server has already closed the terminal.
      connectRef.current?.();
    } else if (!runtimeLive && reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }, [runtimeLive]);

  useEffect(() => {
    if (termRef.current) {
      termRef.current.options.theme = getTerminalTheme(theme, darkTerminalOnLight);
    }
  }, [theme, darkTerminalOnLight]);

  useEffect(() => {
    if (active) {
      const timer = window.setTimeout(() => {
        const el = containerRef.current;
        if (el && el.clientWidth > 0 && el.clientHeight > 0) {
          fitRef.current?.fit();
          const term = termRef.current;
          const ws = wsRef.current;
          if (
            term &&
            ws?.readyState === WebSocket.OPEN &&
            term.cols > 0 &&
            term.rows > 0 &&
            (!lastSentSizeRef.current ||
              lastSentSizeRef.current.cols !== term.cols ||
              lastSentSizeRef.current.rows !== term.rows)
          ) {
            lastSentSizeRef.current = { cols: term.cols, rows: term.rows };
            ws.send(JSON.stringify({ cols: term.cols, rows: term.rows }));
          }
        }
        termRef.current?.focus();
      }, 60);
      return () => window.clearTimeout(timer);
    }
  }, [active]);

  return (
    <div
      className={`h-full w-full bg-[var(--terminal-bg)] px-3.5 py-2.5 transition-colors duration-200 ${
        active ? 'block' : 'hidden'
      }`}
    >
      <div ref={containerRef} className="h-full w-full overflow-hidden" />
    </div>
  );
};

export default TerminalPane;
