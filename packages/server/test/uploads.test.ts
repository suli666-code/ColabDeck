import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConnectRuntimeSchema, type TransferTask } from '@colab-deck/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildServerApp, type ColabDeckApp } from '../src/app.js';

let app: ColabDeckApp;
let dir: string;
let url: string;
let runtimeId: string;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'colabdeck-uploads-'));
  app = await buildServerApp({
    configOverrides: { dataDir: dir, initialMockMode: true },
    startBackground: false,
  });
  url = await app.fastify.listen({ host: '127.0.0.1', port: 0 });
  const runtime = await app.runtimeService.connectRuntime(ConnectRuntimeSchema.parse({}));
  runtimeId = runtime.id;
});

afterAll(async () => {
  await app?.close();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

function upload(manifest: string, files: string[], transferId?: string) {
  const form = new FormData();
  if (transferId) form.set('transferId', transferId);
  form.set('runtimeId', runtimeId);
  form.set('dirPath', '/content');
  form.set('manifest', manifest);
  files.forEach((data, i) => form.append('files', new Blob([data]), `file${i}.txt`));
  return fetch(`${url}/api/drive/upload-bundle`, { method: 'POST', body: form });
}

describe('upload integrity', () => {
  it.each([
    ['invalid JSON', '{', ['one']],
    ['missing file', '["one", "two"]', ['one']],
    ['extra file', '["one"]', ['one', 'two']],
    ['duplicate destination', '["folder/one", "./folder//one"]', ['one', 'two']],
    ['file as parent directory', '["folder", "folder/one"]', ['one', 'two']],
  ] as const)('rejects a bundle with %s before remote writes', async (_, manifest, files) => {
    const response = await upload(manifest, [...files]);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('keeps the original bytes when filenames collide with staging names or differ only in case', async () => {
    const names = ['.bundle.tar.gz', 'data/A.txt', 'data/a.txt'];
    const contents = ['user archive', 'upper', 'lower'];
    const response = await upload(JSON.stringify(names), contents);
    expect(response.status).toBe(200);
    for (const [i, name] of names.entries()) {
      const { buffer } = await app.driveSync.readFile({
        channel: 'runtime_ssd', runtimeId, filePath: `/content/${name}`,
      });
      expect(buffer.toString()).toBe(contents[i]);
    }
  });

  it('accepts more than 1,000 multipart fields and files within the bundle limit', async () => {
    const names = Array.from({ length: 1001 }, (_, i) => `batch/file-${i}.txt`);
    const response = await upload(JSON.stringify(names), names);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ fileCount: names.length });
  });

  it.each(['0', '9'])('rejects a 3-byte file declared as %s bytes without reporting success', async (total) => {
    const form = new FormData();
    const id = `mismatch-${total}`;
    form.set('runtimeId', runtimeId);
    form.set('transferId', id);
    form.set('totalBytes', total);
    form.set('file', new Blob(['abc']), 'mismatch.txt');
    const response = await fetch(`${url}/api/drive/upload`, { method: 'POST', body: form });
    expect(response.status).toBe(400);
    expect(app.driveSync.listTransfers().find((task) => task.id === id)?.status).toBe('failed');
  });

  it('keeps cancellation terminal even if the extractor finishes after cancellation', async () => {
    const id = 'cancel-extract';
    const statuses: TransferTask['status'][] = [];
    const unsubscribe = app.eventBus.subscribe((event) => {
      if (event.type === 'transfer.updated' && event.task.id === id) statuses.push(event.task.status);
    });
    const extract = vi.spyOn(app.mockAdapter, 'extractArchive').mockImplementationOnce(async () => {
      expect(app.driveSync.cancelTransfer(id)).toBe(true);
      return { extractedFiles: 1 };
    });
    try {
      const response = await upload('["cancel.txt"]', ['test'], id);
      expect(response.status).toBe(499);
      expect(statuses.filter((status) => status === 'cancelled')).toHaveLength(1);
      expect(statuses.at(-1)).toBe('cancelled');
      expect(app.driveSync.listTransfers().find((task) => task.id === id)?.status).toBe('cancelled');
    } finally {
      unsubscribe();
      extract.mockRestore();
    }
  });

  it('fails the transfer if the remote extractor reports a partial result', async () => {
    const extract = vi.spyOn(app.mockAdapter, 'extractArchive').mockResolvedValueOnce({ extractedFiles: 1 });
    try {
      const response = await upload('["a", "b"]', ['first', 'second'], 'incomplete');
      expect(response.status).toBe(500);
      expect(app.driveSync.listTransfers().find((task) => task.id === 'incomplete')?.status).toBe('failed');
    } finally {
      extract.mockRestore();
    }
  });
});
