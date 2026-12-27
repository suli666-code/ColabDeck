// @vitest-environment happy-dom
import type { RuntimeInstance } from '@colab-deck/shared';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TerminalWorkspace } from '../src/components/TerminalWorkspace';
import { handleServerEvent, setSelectedRuntimeId, workbenchStore } from '../src/store/workbenchStore';

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    options = {};
    loadAddon() {}
    open() {}
    onData() { return { dispose() {} }; }
    focus() {}
    dispose() {}
  },
}));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class {} }));
vi.mock('@xterm/addon-web-links', () => ({ WebLinksAddon: class {} }));

const initial = workbenchStore.getState();
const runtimes = ['T4', 'L4'].map((accelerator) => ({
  id: accelerator, status: 'connected', ownership: 'managed', accelerator,
} as RuntimeInstance));
let root: Root;
let container: HTMLDivElement;
const sockets: Array<{ onclose?: () => void }> = [];

function refreshRuntimes() {
  handleServerEvent({ type: 'runtimes.updated', runtimes: runtimes.map((rt) => ({ ...rt })) });
}

function selectTab(label: string) {
  const tab = Array.from(container.querySelectorAll('span')).find((s) => s.textContent === label);
  expect(tab).toBeDefined();
  act(() => tab!.click());
}

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  sockets.length = 0;
  vi.stubGlobal('WebSocket', class {
    onclose?: () => void;
    constructor() { sockets.push(this); }
    close() { this.onclose?.(); }
  });
  container = document.createElement('div');
  root = createRoot(container);
  refreshRuntimes();
  await act(async () => root.render(createElement(TerminalWorkspace)));
  await act(async () => vi.dynamicImportSettled());
});

afterEach(() => {
  act(() => root.unmount());
  workbenchStore.setState(initial);
  vi.unstubAllGlobals();
});

describe('terminal tabs and the selected runtime', () => {
  it('reconnects a closed socket when a failed release restores a runtime', async () => {
    expect(sockets).toHaveLength(1);
    act(() => handleServerEvent({
      type: 'runtimes.updated', runtimes: [{ ...runtimes[0], status: 'releasing' }],
    }));
    sockets[0].onclose!();
    await act(async () => refreshRuntimes());
    expect(sockets).toHaveLength(2);
  });

  it('keeps a secondary tab active across runtime metadata updates', async () => {
    await act(async () => container.querySelector<HTMLButtonElement>('[title="新建终端标签"]')!.click());
    act(refreshRuntimes);
    const active = container.querySelector('[aria-current="true"]');
    expect(active?.textContent).toContain('T4 #2');
  });

  it('updates the file manager and monitor runtime when switching and closing live tabs', async () => {
    await act(async () => setSelectedRuntimeId('L4'));
    selectTab('T4 #1');
    expect(workbenchStore.getState().selectedRuntimeId).toBe('T4');
    act(() => container.querySelector('button')!.click());
    expect(workbenchStore.getState().selectedRuntimeId).toBe('L4');
  });
});
