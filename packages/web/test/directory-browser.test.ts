// @vitest-environment happy-dom
import type { DriveEntry, RuntimeInstance } from '@colab-deck/shared';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, type FilePreviewResponse } from '../src/api/client';
import { useDirectoryBrowser } from '../src/components/files/useDirectoryBrowser';
import { dismissToast, workbenchStore } from '../src/store/workbenchStore';

let root: Root;
let browser: ReturnType<typeof useDirectoryBrowser>;
function Probe({ id, driveMounted = false }: { id: string; driveMounted?: boolean }) {
  browser = useDirectoryBrowser({ id, driveMounted } as RuntimeInstance);
  return null;
}

function file(path: string, size = 1): DriveEntry {
  return { path, name: path.split('/').at(-1)!, type: 'file', size, modifiedAt: '' };
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  root = createRoot(document.createElement('div'));
  vi.spyOn(api, 'listFiles').mockImplementation(async ({ path }) => ({
    entries: [file(`${path}/file.txt`)],
  }));
});

afterEach(() => {
  act(() => root.unmount());
  for (const toast of workbenchStore.getState().toasts) dismissToast(toast.id);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('directory navigation during file operations', () => {
  it('keeps the current directory when an upload finishes in a previous directory', async () => {
    const upload = Promise.withResolvers<Awaited<ReturnType<typeof api.uploadFile>>>();
    vi.spyOn(api, 'uploadFile').mockReturnValue(upload.promise);
    await act(async () => root.render(createElement(Probe, { id: 'a' })));
    const task = browser.startUpload([{ file: new File(['ok'], 'x.txt'), relativePath: 'x.txt' }]);
    await act(async () => browser.navigateToPath('/content/new'));
    await act(async () => {
      upload.resolve({ ok: true, path: '/content/x.txt', transferId: 'upload' });
      await task;
    });
    expect(browser.currentPath).toBe('/content/new');
    expect(browser.entries).toEqual([file('/content/new/file.txt')]);
  });

  it('does not remove the same path in another runtime when deletion finishes', async () => {
    const deletion = Promise.withResolvers<{ ok: boolean }>();
    vi.spyOn(api, 'deleteFile').mockReturnValue(deletion.promise);
    await act(async () => root.render(createElement(Probe, { id: 'a' })));
    act(() => browser.openDeleteConfirmAtPoint(browser.entries, 10, 10));
    let task!: Promise<void>;
    act(() => { task = browser.handleConfirmDelete(); });
    await act(async () => root.render(createElement(Probe, { id: 'b' })));
    expect(browser.confirmDelete).toBeNull();
    await act(async () => {
      deletion.resolve({ ok: true });
      await task;
    });
    expect(browser.entries).toEqual([file('/content/file.txt')]);
  });

  it('ignores previews that finish out of order or after switching runtimes', async () => {
    const older = Promise.withResolvers<FilePreviewResponse>();
    const later = Promise.withResolvers<FilePreviewResponse>();
    const preview = (path: string) => ({ path, isText: true } as FilePreviewResponse);
    vi.spyOn(api, 'previewFile').mockReturnValueOnce(older.promise)
      .mockResolvedValueOnce(preview('/content/second')).mockReturnValueOnce(later.promise);
    await act(async () => root.render(createElement(Probe, { id: 'a' })));
    browser.openEntry(file('/content/first'));
    await act(async () => browser.openEntry(file('/content/second')));
    await act(async () => older.resolve(preview('/content/first')));
    expect(browser.preview?.path).toBe('/content/second');
    browser.openEntry(file('/content/third'));
    await act(async () => root.render(createElement(Probe, { id: 'b' })));
    await act(async () => later.resolve(preview('/content/third')));
    expect(browser.preview).toBeNull();
  });

  it('prevents a background preload from replacing newer foreground results', async () => {
    const pending = Promise.withResolvers<{ entries: DriveEntry[] }>();
    let first = true;
    vi.mocked(api.listFiles).mockImplementation(async ({ path }) => {
      if (path === '/content/drive/MyDrive' && first) {
        first = false;
        return pending.promise;
      }
      return { entries: [file(`${path}/new`)] };
    });
    await act(async () => root.render(createElement(Probe, { id: 'a', driveMounted: true })));
    await act(async () => browser.switchRootMode('drive'));
    await act(async () => pending.resolve({ entries: [file('/content/drive/MyDrive/old')] }));
    expect(browser.entries).toEqual([file('/content/drive/MyDrive/new')]);
  });
});
