import type { DriveChannel, DriveEntry, TransferTask } from '@colab-deck/shared';

export interface UploadItem {
  file: File;
  relativePath: string;
}

export type RootMode = 'workspace' | 'ssd' | 'drive';

export const ROOT_PATHS: Record<RootMode, string> = {
  workspace: '/content/workspace',
  ssd: '/content',
  drive: '/content/drive/MyDrive',
};

export const DELETE_TOMBSTONE_TTL_MS = 10_000;
export const DIR_CACHE_MAX_ENTRIES = 80;
export const PRELOAD_FRESH_MS = 5_000;

export interface DirCacheEntry {
  entries: DriveEntry[];
  updatedAt: number;
}

export interface DeleteTombstone {
  runtimeId: string;
  dirPath: string;
  path: string;
  expiresAt: number;
}

export interface ConfirmDeleteState {
  entries: DriveEntry[];
  top: number;
  left: number;
  placement: 'top' | 'bottom';
}

export interface ContextMenuState {
  kind: 'item' | 'blank';
  x: number;
  y: number;
  targetEntry?: DriveEntry;
}

export function channelForRoot(mode: RootMode): DriveChannel {
  return mode === 'drive' ? 'runtime_drive' : 'runtime_ssd';
}

export function normalizeEntryPath(p: string): string {
  const trimmed = p.trim();
  if (trimmed.length > 1) {
    return trimmed.replace(/\/+$/, '');
  }
  return trimmed || '/';
}

export function makeDirCacheKey(runtimeId: string, channel: DriveChannel, dirPath: string): string {
  return `${runtimeId}:${channel}:${normalizeEntryPath(dirPath)}`;
}

export function isAbortError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { name?: string }).name === 'AbortError');
}

export function triggerDownload(url: string): void {
  const link = document.createElement('a');
  link.href = url;
  link.download = '';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below
    }
  }
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', 'true');
    textarea.style.position = 'fixed';
    textarea.style.left = '-9999px';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

export function getUniqueNewFolderName(entries: DriveEntry[]): string {
  const existing = new Set(entries.map((entry) => entry.name));
  if (!existing.has('新建文件夹')) {
    return '新建文件夹';
  }
  let idx = 2;
  while (existing.has(`新建文件夹 (${idx})`)) {
    idx += 1;
  }
  return `新建文件夹 (${idx})`;
}

interface WebkitFileEntryLike {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  file?: (success: (file: File) => void, error?: (err: DOMException) => void) => void;
  createReader?: () => {
    readEntries: (
      success: (entries: WebkitFileEntryLike[]) => void,
      error?: (err: DOMException) => void,
    ) => void;
  };
}

export function formatBytes(bytes: number, zeroLabel = '--'): string {
  if (bytes === 0) return zeroLabel;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatSpeed(bytesPerSec: number): string {
  if (!bytesPerSec || bytesPerSec <= 0) return '';
  return `${formatBytes(bytesPerSec, '0 B')}/s`;
}

export function isTransferActive(status: TransferTask['status']): boolean {
  return (
    status === 'queued' ||
    status === 'packing' ||
    status === 'uploading' ||
    status === 'extracting'
  );
}

async function readAllDirectoryEntries(
  reader: NonNullable<WebkitFileEntryLike['createReader']> extends () => infer R ? R : never,
): Promise<WebkitFileEntryLike[]> {
  const all: WebkitFileEntryLike[] = [];
  while (true) {
    const batch = await new Promise<WebkitFileEntryLike[]>((resolve, reject) => {
      reader.readEntries(resolve, reject);
    });
    if (batch.length === 0) break;
    all.push(...batch);
  }
  return all;
}

async function collectEntryFiles(
  entry: WebkitFileEntryLike,
  prefix: string,
  out: UploadItem[],
): Promise<void> {
  const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
  if (entry.isFile && entry.file) {
    const file = await new Promise<File>((resolve, reject) => {
      entry.file!(resolve, reject);
    });
    out.push({ file, relativePath: relPath });
    return;
  }
  if (entry.isDirectory && entry.createReader) {
    const children = await readAllDirectoryEntries(entry.createReader());
    for (const child of children) {
      await collectEntryFiles(child, relPath, out);
    }
  }
}

export async function extractDroppedItems(
  dataTransfer: DataTransfer,
): Promise<{ items: UploadItem[]; bundleName?: string }> {
  const fallbackFiles = Array.from(dataTransfer.files ?? []);
  const rawItems = Array.from(dataTransfer.items ?? []);
  const entries: WebkitFileEntryLike[] = [];

  for (const item of rawItems) {
    const maybeGetEntry = (
      item as DataTransferItem & { webkitGetAsEntry?: () => WebkitFileEntryLike | null }
    ).webkitGetAsEntry;
    if (typeof maybeGetEntry === 'function') {
      const entry = maybeGetEntry.call(item);
      if (entry) entries.push(entry);
    }
  }

  if (entries.length === 0) {
    return { items: fallbackFiles.map((file) => ({ file, relativePath: file.name })) };
  }

  const collected: UploadItem[] = [];
  for (const entry of entries) {
    await collectEntryFiles(entry, '', collected);
  }

  const singleTopDir = entries.length === 1 && entries[0].isDirectory ? entries[0].name : undefined;
  const bundleName = singleTopDir
    ? `${singleTopDir} (${collected.length} 个文件)`
    : undefined;

  return { items: collected, bundleName };
}

export function phaseLabel(task: TransferTask): string {
  switch (task.status) {
    case 'queued':
      return '排队中';
    case 'packing':
      return '打包中';
    case 'uploading':
      return `上传中 ${task.chunksCompleted}/${Math.max(1, task.chunksTotal)}`;
    case 'extracting':
      return '解压中';
    case 'completed':
      return '已完成';
    case 'cancelled':
      return '已取消';
    case 'failed':
      return '失败';
  }
}
