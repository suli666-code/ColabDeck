// @vitest-environment happy-dom
import type { RuntimeInstance, TelemetrySnapshot } from '@colab-deck/shared';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../src/api/client';
import { MonitorSidebar } from '../src/components/MonitorSidebar';
import {
  dismissToast, handleServerEvent, refreshAll, setSelectedRuntimeId,
  usePendingDriveAuth, useRuntimeTelemetry, workbenchStore,
} from '../src/store/workbenchStore';

const initial = workbenchStore.getState();
const runtimes = ['first', 'second'].map((id) => ({
  id, status: 'connected', ownership: 'managed', accelerator: 'T4', driveMounted: false,
} as RuntimeInstance));

function sample(runtimeId: string, second: number): TelemetrySnapshot {
  return {
    runtimeId, timestamp: new Date(second * 1000).toISOString(), source: 'deep',
    gpus: [],
    processes: [{
      pid: 42, processName: `worker-${runtimeId}-${second}`,
      command: 'python train.py', usedMemoryMb: 512, protected: false,
    }],
    ramUsedMb: 1, ramTotalMb: 2, diskUsedGb: 1, diskTotalGb: 2,
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  root = createRoot(container);
  handleServerEvent({ type: 'runtimes.updated', runtimes });
});

afterEach(() => {
  act(() => root.unmount());
  for (const toast of workbenchStore.getState().toasts) dismissToast(toast.id);
  workbenchStore.setState(initial);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('runtime isolation', () => {
  it('changes the selected history immediately when a hook argument changes', () => {
    const Probe = ({ id }: { id: string }) => useRuntimeTelemetry(id).at(-1)?.runtimeId ?? 'empty';
    handleServerEvent({ type: 'telemetry.tick', snapshot: sample('first', 1) });
    act(() => root.render(createElement(Probe, { id: 'first' })));
    expect(container.textContent).toBe('first');
    act(() => root.render(createElement(Probe, { id: 'second' })));
    expect(container.textContent).toBe('empty');
  });

  it('never shows another runtime’s process buttons, including after a delayed kill response', async () => {
    const first = sample('first', 1);
    const kill = Promise.withResolvers<{ ok: boolean; telemetry: TelemetrySnapshot }>();
    vi.spyOn(api, 'getTelemetry').mockResolvedValueOnce({ latest: first, history: [first] })
      .mockRejectedValue(new Error('unavailable'));
    vi.spyOn(api, 'killProcess').mockReturnValueOnce(kill.promise);
    await act(async () => root.render(createElement(MonitorSidebar)));
    expect(container.textContent).toContain('worker-first-1');
    act(() => container.querySelector('button')!.click());
    expect(api.killProcess).toHaveBeenCalledWith('first', 42, 'SIGTERM');
    await act(async () => setSelectedRuntimeId('second'));
    expect(container.querySelector('button')).toBeNull();
    act(() => handleServerEvent({ type: 'telemetry.tick', snapshot: sample('second', 2) }));
    await act(async () => kill.resolve({ ok: true, telemetry: sample('first', 3) }));
    expect(container.textContent).toContain('worker-second-2');
    expect(container.textContent).not.toContain('worker-first');
  });

  it('merges late HTTP history with newer events and drops released runtimes', async () => {
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof api.getTelemetry>>>();
    vi.spyOn(api, 'getTelemetry').mockReturnValue(pending.promise);
    act(() => root.render(createElement(MonitorSidebar)));
    act(() => handleServerEvent({ type: 'telemetry.tick', snapshot: sample('first', 2) }));
    const earlier = sample('first', 1);
    await act(async () => pending.resolve({ latest: earlier, history: [earlier] }));
    expect(container.textContent).toContain('worker-first-2');
    expect(workbenchStore.getState().telemetryByRuntime.first).toHaveLength(2);
    act(() => {
      handleServerEvent({ type: 'runtimes.updated', runtimes: [] });
      handleServerEvent({ type: 'telemetry.tick', snapshot: sample('first', 3) });
    });
    expect(workbenchStore.getState().telemetryByRuntime).toEqual({});
  });

  it('keeps live updates received while the workbench is loading', async () => {
    const listing = Promise.withResolvers<{ runtimes: RuntimeInstance[] }>();
    vi.spyOn(api, 'listRuntimes').mockReturnValue(listing.promise);
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ accounts: [], transfers: [] })));
    const refresh = refreshAll();
    handleServerEvent({ type: 'runtimes.updated', runtimes: [runtimes[1]] });
    listing.resolve({ runtimes });
    await refresh;
    expect(workbenchStore.getState().runtimes).toEqual([runtimes[1]]);
  });

  it('queues simultaneous Drive authorizations and dismisses only the matching runtime', () => {
    const Probe = () => usePendingDriveAuth()?.runtimeId ?? 'empty';
    act(() => root.render(createElement(Probe)));
    act(() => {
      for (const { id } of runtimes) {
        handleServerEvent({ type: 'drive.auth_required', runtimeId: id, consentUrl: `https://example.com/${id}` });
      }
    });
    expect(container.textContent).toBe('first');
    act(() => handleServerEvent({ type: 'drive.mount_status', runtimeId: 'first', mounted: true, status: 'mounted' }));
    expect(container.textContent).toBe('second');
    act(() => handleServerEvent({ type: 'drive.mount_status', runtimeId: 'first', mounted: false, status: 'cancelled' }));
    expect(container.textContent).toBe('second');
    act(() => handleServerEvent({ type: 'runtimes.updated', runtimes: [runtimes[0]] }));
    expect(container.textContent).toBe('empty');
  });
});
