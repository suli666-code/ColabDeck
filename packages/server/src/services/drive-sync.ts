import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  DriveChannel,
  DriveEntry,
  DriveMountMethod,
  DriveMountTimings,
  TransferTask,
} from '@colab-deck/shared';
import type { ColabBackendAdapter } from '../colab/adapter.js';
import { ColabApiError } from '../colab/errors.js';
import { assertDeletablePath, assertMutablePath, assertSafeRemotePath, assertValidEntryName } from '../colab/path-guard.js';
import { DEFAULT_UPLOAD_CHUNK_BYTES } from '../colab/runtime-proxy.js';
import type { EventBus } from './event-bus.js';
import type { RuntimeService } from './runtimes.js';
import { type TarEntryInput, writeTarGzFile } from './tar-archive.js';

export { assertDeletablePath };

function isAbortError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { name?: string }).name === 'AbortError');
}

function isTerminalStatus(status: TransferTask['status']): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

async function* checkedUpload(
  stream: AsyncIterable<Buffer> & { truncated?: boolean },
  expectedBytes?: number,
): AsyncGenerator<Buffer> {
  let received = 0;
  for await (const chunk of stream) {
    if (stream.truncated) break;
    received += chunk.length;
    if (expectedBytes !== undefined && received > expectedBytes) break;
    yield chunk;
  }
  if (stream.truncated) {
    throw new ColabApiError('VALIDATION_ERROR', 'File exceeds upload size limit', 413);
  }
  if (expectedBytes !== undefined && received !== expectedBytes) {
    throw new ColabApiError('VALIDATION_ERROR', 'Uploaded file size does not match totalBytes', 400);
  }
}

const TRANSFER_THROTTLE_MS = 80;

export class DriveSyncService {
  private readonly getAdapter: () => ColabBackendAdapter;
  private readonly runtimeService: RuntimeService;
  private readonly eventBus: EventBus;
  private readonly onWorkspaceReady?: (runtimeId: string) => void;
  private readonly onOpenExternal?: (url: string) => void;
  private readonly transfers = new Map<
    string,
    { task: TransferTask; abortController: AbortController }
  >();
  private readonly transferEmitTimers = new Map<string, NodeJS.Timeout>();
  private readonly pendingTransferEmits = new Map<string, TransferTask>();
  private readonly lastEmittedTransferStatus = new Map<string, TransferTask['status']>();
  private readonly inFlightMounts = new Map<
    string,
    Promise<{
      status: 'mounted' | 'auth_required';
      method?: DriveMountMethod;
      durationMs?: number;
      timings?: DriveMountTimings;
      consentUrl?: string;
      fallbackFromRclone?: boolean;
      fallbackReason?: string;
    }>
  >();
  private readonly pendingConsentMeta = new Map<
    string,
    { consentUrl: string; fallbackFromRclone?: boolean; fallbackReason?: string }
  >();
  private readonly authPollTimers = new Map<string, NodeJS.Timeout>();
  private readonly continueInFlight = new Map<string, Promise<void>>();
  private readonly autoOpenedConsentUrls = new Set<string>();

  constructor(deps: {
    getAdapter: () => ColabBackendAdapter;
    runtimeService: RuntimeService;
    eventBus: EventBus;
    onWorkspaceReady?: (runtimeId: string) => void;
    onOpenExternal?: (url: string) => void;
  }) {
    this.getAdapter = deps.getAdapter;
    this.runtimeService = deps.runtimeService;
    this.eventBus = deps.eventBus;
    this.onWorkspaceReady = deps.onWorkspaceReady;
    this.onOpenExternal = deps.onOpenExternal;
  }

  private flushTransferEmit(taskId: string): void {
    const timer = this.transferEmitTimers.get(taskId);
    if (timer) {
      clearTimeout(timer);
      this.transferEmitTimers.delete(taskId);
    }
    const pending = this.pendingTransferEmits.get(taskId);
    if (!pending) return;
    this.pendingTransferEmits.delete(taskId);
    this.lastEmittedTransferStatus.set(taskId, pending.status);
    this.eventBus.emit({
      type: 'transfer.updated',
      task: pending,
    });
  }

  private emitTransfer(task: TransferTask): void {
    const snapshot = { ...task };
    const prevStatus = this.lastEmittedTransferStatus.get(snapshot.id);
    const isProgressStatus = snapshot.status === 'uploading' || snapshot.status === 'packing';
    const isPhaseTransition = prevStatus !== snapshot.status;

    if (!isProgressStatus || isPhaseTransition) {
      const existingTimer = this.transferEmitTimers.get(snapshot.id);
      if (existingTimer) {
        clearTimeout(existingTimer);
        this.transferEmitTimers.delete(snapshot.id);
      }
      this.pendingTransferEmits.delete(snapshot.id);
      if (isTerminalStatus(snapshot.status)) {
        this.lastEmittedTransferStatus.delete(snapshot.id);
      } else {
        this.lastEmittedTransferStatus.set(snapshot.id, snapshot.status);
      }
      this.eventBus.emit({
        type: 'transfer.updated',
        task: snapshot,
      });
      return;
    }

    this.pendingTransferEmits.set(snapshot.id, snapshot);
    if (!this.transferEmitTimers.has(snapshot.id)) {
      const timer = setTimeout(() => {
        this.flushTransferEmit(snapshot.id);
      }, TRANSFER_THROTTLE_MS);
      timer.unref?.();
      this.transferEmitTimers.set(snapshot.id, timer);
    }
  }

  private pruneTransfers(): void {
    if (this.transfers.size <= 30) return;
    for (const [id, entry] of this.transfers.entries()) {
      if (this.transfers.size <= 30) break;
      if (isTerminalStatus(entry.task.status)) {
        this.transfers.delete(id);
      }
    }
  }

  listTransfers(runtimeId?: string): TransferTask[] {
    const items = Array.from(this.transfers.values())
      .map((entry) => ({ ...entry.task }))
      .reverse();
    return runtimeId ? items.filter((t) => t.runtimeId === runtimeId) : items;
  }

  cancelTransfer(transferId: string): boolean {
    const entry = this.transfers.get(transferId);
    if (!entry || isTerminalStatus(entry.task.status)) {
      return false;
    }
    entry.abortController.abort();
    this.finishTransferError(entry.task, entry.abortController.signal.reason);
    return true;
  }

  private finishTransferError(task: TransferTask, err: unknown): void {
    if (isTerminalStatus(task.status)) return;
    const cancelled = isAbortError(err);
    if (cancelled) {
      task.message = task.status === 'extracting' ? '已取消，远端可能仍在解压' : '已取消';
    } else {
      task.message = err instanceof Error ? err.message : String(err);
    }
    task.status = cancelled ? 'cancelled' : 'failed';
    task.speedBytesPerSec = 0;
    task.updatedAt = new Date().toISOString();
    this.emitTransfer(task);
  }

  private stopAuthPolling(runtimeId: string): void {
    const timer = this.authPollTimers.get(runtimeId);
    if (timer) {
      clearInterval(timer);
      this.authPollTimers.delete(runtimeId);
    }
  }

  private startAuthPolling(runtimeId: string): void {
    this.stopAuthPolling(runtimeId);
    const adapter = this.getAdapter();
    if (typeof adapter.probeDriveAuthReady !== 'function') {
      return;
    }

    const startedMs = Date.now();
    let probing = false;
    const timer = setInterval(() => {
      if (!this.pendingConsentMeta.has(runtimeId) || Date.now() - startedMs > 180_000) {
        this.stopAuthPolling(runtimeId);
        return;
      }
      if (probing || this.continueInFlight.has(runtimeId)) {
        return;
      }
      probing = true;
      void (async () => {
        try {
          const ready = await this.getAdapter().probeDriveAuthReady?.(runtimeId);
          if (ready && this.pendingConsentMeta.has(runtimeId)) {
            this.stopAuthPolling(runtimeId);
            await this.continueDriveAuth(runtimeId).catch(() => undefined);
          }
        } catch {
          // Ignore transient polling error
        } finally {
          probing = false;
        }
      })();
    }, 2500);
    timer.unref?.();
    this.authPollTimers.set(runtimeId, timer);
  }

  clearRuntime(runtimeId: string): void {
    this.stopAuthPolling(runtimeId);
    this.pendingConsentMeta.delete(runtimeId);
    for (const key of Array.from(this.autoOpenedConsentUrls)) {
      if (key.startsWith(`${runtimeId}:`)) {
        this.autoOpenedConsentUrls.delete(key);
      }
    }
    for (const [id, entry] of this.transfers.entries()) {
      if (entry.task.runtimeId === runtimeId && !isTerminalStatus(entry.task.status)) {
        this.cancelTransfer(id);
      }
    }
  }

  stop(): void {
    for (const id of this.transfers.keys()) this.cancelTransfer(id);
    for (const timer of this.authPollTimers.values()) {
      clearInterval(timer);
    }
    this.authPollTimers.clear();
    for (const timer of this.transferEmitTimers.values()) {
      clearTimeout(timer);
    }
    this.transferEmitTimers.clear();
    this.pendingTransferEmits.clear();
    this.lastEmittedTransferStatus.clear();
    this.pendingConsentMeta.clear();
    this.autoOpenedConsentUrls.clear();
  }

  isMounting(runtimeId: string): boolean {
    return this.inFlightMounts.has(runtimeId);
  }

  listPendingDriveAuthorizations() {
    return Array.from(this.pendingConsentMeta, ([runtimeId, meta]) => ({ runtimeId, ...meta }));
  }

  async mountDrive(runtimeId: string): Promise<{
    status: 'mounted' | 'auth_required';
    method?: DriveMountMethod;
    durationMs?: number;
    timings?: DriveMountTimings;
    consentUrl?: string;
    fallbackFromRclone?: boolean;
    fallbackReason?: string;
  }> {
    const rt = this.runtimeService.getRuntime(runtimeId);
    if (rt?.driveMounted) {
      return { status: 'mounted', method: rt.driveMountMethod ?? 'existing' };
    }

    const cachedConsent = this.pendingConsentMeta.get(runtimeId);
    if (cachedConsent) {
      this.eventBus.emit({
        type: 'drive.auth_required',
        runtimeId,
        consentUrl: cachedConsent.consentUrl,
        ...(cachedConsent.fallbackFromRclone
          ? {
              fallbackFromRclone: true,
              fallbackReason: cachedConsent.fallbackReason,
            }
          : {}),
      });
      return {
        status: 'auth_required',
        consentUrl: cachedConsent.consentUrl,
        fallbackFromRclone: cachedConsent.fallbackFromRclone,
        fallbackReason: cachedConsent.fallbackReason,
      };
    }

    const existing = this.inFlightMounts.get(runtimeId);
    if (existing) {
      return existing;
    }

    this.eventBus.emit({
      type: 'drive.mount_status',
      runtimeId,
      mounted: false,
      status: 'mounting',
    });

    const isDisconnected = () => rt && this.runtimeService.getRuntime(runtimeId)?.status !== 'connected';
    const flight = (async () => {
      let authMeta:
        | { consentUrl: string; fallbackFromRclone?: boolean; fallbackReason?: string }
        | undefined;
      let mountedMethod: DriveMountMethod | undefined;
      let mountedDurationMs: number | undefined;
      let mountedTimings: DriveMountTimings | undefined;
      const result = await this.getAdapter().mountDrive(runtimeId, {
        onAuthRequired: (url, meta) => {
          if (isDisconnected()) return;
          authMeta = {
            consentUrl: url,
            fallbackFromRclone: meta?.fallbackFromRclone,
            fallbackReason: meta?.fallbackReason,
          };
          this.pendingConsentMeta.set(runtimeId, authMeta);
          this.eventBus.emit({
            type: 'drive.auth_required',
            runtimeId,
            consentUrl: url,
            ...(meta?.fallbackFromRclone
              ? { fallbackFromRclone: true, fallbackReason: meta.fallbackReason }
              : {}),
          });
          const openKey = `${runtimeId}:${url}`;
          if (url && this.onOpenExternal && !this.autoOpenedConsentUrls.has(openKey)) {
            this.autoOpenedConsentUrls.add(openKey);
            this.onOpenExternal(url);
          }
          this.startAuthPolling(runtimeId);
        },
        onMounted: (method, durationMs, timings) => {
          if (isDisconnected()) return;
          mountedMethod = method;
          mountedDurationMs = durationMs;
          mountedTimings = timings;
          this.stopAuthPolling(runtimeId);
          this.pendingConsentMeta.delete(runtimeId);
          this.runtimeService.setDriveMounted(runtimeId, true, true, method);
          this.eventBus.emit({
            type: 'drive.mount_status',
            runtimeId,
            mounted: true,
            status: 'mounted',
            method,
            ...(durationMs !== undefined ? { durationMs } : {}),
            ...(timings ? { timings } : {}),
            ...(authMeta?.fallbackFromRclone
              ? { fallbackFromRclone: true, fallbackReason: authMeta.fallbackReason }
              : {}),
          });
          this.onWorkspaceReady?.(runtimeId);
        },
        onCancelled: () => {
          if (isDisconnected()) return;
          this.stopAuthPolling(runtimeId);
          this.pendingConsentMeta.delete(runtimeId);
          this.eventBus.emit({
            type: 'drive.mount_status',
            runtimeId,
            mounted: false,
            status: 'cancelled',
          });
        },
        onError: (msg) => {
          if (isDisconnected()) return;
          this.stopAuthPolling(runtimeId);
          this.pendingConsentMeta.delete(runtimeId);
          this.eventBus.emit({
            type: 'drive.mount_status',
            runtimeId,
            mounted: false,
            status: 'error',
            message: msg,
          });
        },
      });

      return {
        status: result,
        ...(mountedMethod ? { method: mountedMethod } : {}),
        ...(mountedDurationMs !== undefined ? { durationMs: mountedDurationMs } : {}),
        ...(mountedTimings ? { timings: mountedTimings } : {}),
        ...(authMeta ?? {}),
      };
    })().finally(() => {
      if (this.inFlightMounts.get(runtimeId) === flight) {
        this.inFlightMounts.delete(runtimeId);
      }
    });

    this.inFlightMounts.set(runtimeId, flight);
    return flight;
  }

  async waitForAutoMount(
    runtimeId: string,
    timeoutMs = 45_000,
  ): Promise<{ status: 'mounted' | 'auth_required' | 'timeout'; method?: DriveMountMethod }> {
    const rt = this.runtimeService.getRuntime(runtimeId);
    if (rt?.driveMounted) {
      return { status: 'mounted', method: rt.driveMountMethod ?? 'existing' };
    }
    const flight = this.inFlightMounts.get(runtimeId) ?? this.mountDrive(runtimeId);
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        flight.then((res) => ({ status: res.status, method: res.method })),
        new Promise<{ status: 'timeout' }>((resolve) => {
          timer = setTimeout(() => resolve({ status: 'timeout' }), timeoutMs);
          timer.unref?.();
        }),
      ]);
    } catch {
      return { status: 'timeout' };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async autoMountWorkspace(runtimeId: string): Promise<void> {
    await this.mountDrive(runtimeId).catch(() => undefined);
  }

  async continueDriveAuth(runtimeId: string): Promise<void> {
    const existing = this.continueInFlight.get(runtimeId);
    if (existing) {
      return existing;
    }

    const flight = (async () => {
      this.stopAuthPolling(runtimeId);
      try {
        await this.getAdapter().continueDriveAuth(runtimeId);
      } catch (err) {
        if (this.pendingConsentMeta.has(runtimeId)) {
          this.startAuthPolling(runtimeId);
        }
        throw err;
      }
    })().finally(() => {
      if (this.continueInFlight.get(runtimeId) === flight) {
        this.continueInFlight.delete(runtimeId);
      }
    });

    this.continueInFlight.set(runtimeId, flight);
    return flight;
  }

  async cancelDriveAuth(runtimeId: string): Promise<void> {
    this.stopAuthPolling(runtimeId);
    this.pendingConsentMeta.delete(runtimeId);
    await this.getAdapter().cancelDriveAuth(runtimeId);
  }

  async listFiles(params: {
    channel: DriveChannel;
    runtimeId: string;
    dirPath: string;
    query?: string;
  }): Promise<DriveEntry[]> {
    return this.getAdapter().listFiles(params);
  }

  async readFile(params: {
    channel: DriveChannel;
    runtimeId: string;
    filePath: string;
  }): Promise<{ buffer: Buffer; mimeType: string }> {
    return this.getAdapter().readFile(params);
  }

  async writeFile(params: {
    channel: DriveChannel;
    runtimeId: string;
    filePath: string;
    content: Buffer;
  }): Promise<void> {
    await this.getAdapter().writeFile(params);
  }

  async uploadFileStream(params: {
    transferId?: string;
    channel: DriveChannel;
    runtimeId: string;
    filePath: string;
    stream: AsyncIterable<Buffer>;
    totalBytes?: number;
  }): Promise<{ path: string; transferId: string }> {
    const id = params.transferId || crypto.randomUUID();
    const now = new Date().toISOString();
    const totalBytes = Math.max(0, params.totalBytes ?? 0);
    const initialChunks =
      totalBytes > 0 ? Math.max(1, Math.ceil(totalBytes / DEFAULT_UPLOAD_CHUNK_BYTES)) : 1;

    const abortController = new AbortController();
    const task: TransferTask = {
      id,
      runtimeId: params.runtimeId,
      channel: params.channel,
      name: path.posix.basename(params.filePath) || params.filePath,
      targetPath: params.filePath,
      mode: 'single_chunked',
      fileCount: 1,
      bytesTotal: totalBytes,
      bytesTransferred: 0,
      chunksTotal: initialChunks,
      chunksCompleted: 0,
      speedBytesPerSec: 0,
      status: 'uploading',
      startedAt: now,
      updatedAt: now,
    };

    this.transfers.set(id, { task, abortController });
    this.emitTransfer(task);

    const startedMs = Date.now();
    let lastEmitMs = 0;
    let lastChunkEmitted = 0;

    try {
      await this.getAdapter().writeFileStream({
        channel: params.channel,
        runtimeId: params.runtimeId,
        filePath: params.filePath,
        stream: checkedUpload(params.stream, params.totalBytes),
        totalBytes: params.totalBytes,
        signal: abortController.signal,
        onProgress: ({ bytesTransferred, chunksCompleted, chunksTotal }) => {
          if (abortController.signal.aborted || task.status === 'cancelled') return;
          const elapsedSec = Math.max(0.05, (Date.now() - startedMs) / 1000);
          task.bytesTransferred = bytesTransferred;
          task.chunksCompleted = chunksCompleted;
          task.chunksTotal = Math.max(task.chunksTotal, chunksTotal);
          task.speedBytesPerSec = Math.round(bytesTransferred / elapsedSec);
          task.updatedAt = new Date().toISOString();

          const nowMs = Date.now();
          if (chunksCompleted > lastChunkEmitted || nowMs - lastEmitMs >= 200) {
            lastChunkEmitted = chunksCompleted;
            lastEmitMs = nowMs;
            this.emitTransfer(task);
          }
        },
      });

      abortController.signal.throwIfAborted();

      task.status = 'completed';
      task.bytesTotal = task.bytesTotal || task.bytesTransferred;
      task.bytesTransferred = task.bytesTotal;
      task.chunksCompleted = Math.max(1, task.chunksTotal);
      task.speedBytesPerSec = 0;
      task.updatedAt = new Date().toISOString();
      this.emitTransfer(task);
      return { path: params.filePath, transferId: id };
    } catch (err) {
      this.finishTransferError(task, err);
      abortController.signal.throwIfAborted();
      throw err;
    } finally {
      this.pruneTransfers();
    }
  }

  async uploadBundle(params: {
    transferId?: string;
    channel: DriveChannel;
    runtimeId: string;
    dirPath: string;
    bundleName: string;
    entries: TarEntryInput[];
    stagingDir: string;
  }): Promise<{ targetDir: string; fileCount: number; transferId: string; archiveBytes: number }> {
    const id = params.transferId || crypto.randomUUID();
    const now = new Date().toISOString();
    const rawTotal = params.entries.reduce((sum, item) => sum + item.size, 0);

    const abortController = new AbortController();
    const task: TransferTask = {
      id,
      runtimeId: params.runtimeId,
      channel: params.channel,
      name: params.bundleName,
      targetPath: params.dirPath,
      mode: 'archive_bundle',
      fileCount: params.entries.length,
      bytesTotal: rawTotal,
      bytesTransferred: 0,
      chunksTotal: 1,
      chunksCompleted: 0,
      speedBytesPerSec: 0,
      status: 'packing',
      startedAt: now,
      updatedAt: now,
    };

    this.transfers.set(id, { task, abortController });
    this.emitTransfer(task);

    const localArchivePath = path.join(params.stagingDir, '.bundle.tar.gz');
    const adapter = this.getAdapter();
    let archiveRemotePath: string | undefined;

    try {
      const targetDir = assertSafeRemotePath(params.dirPath);
      let lastPackEmitMs = 0;
      const { archiveBytes } = await writeTarGzFile(params.entries, localArchivePath, {
        signal: abortController.signal,
        onFilePacked: (bytesPacked) => {
          if (abortController.signal.aborted || task.status === 'cancelled') return;
          task.bytesTransferred = bytesPacked;
          const nowMs = Date.now();
          if (nowMs - lastPackEmitMs >= 200) {
            lastPackEmitMs = nowMs;
            task.updatedAt = new Date().toISOString();
            this.emitTransfer(task);
          }
        },
      });

      abortController.signal.throwIfAborted();

      const chunksTotal = Math.max(1, Math.ceil(archiveBytes / DEFAULT_UPLOAD_CHUNK_BYTES));
      task.status = 'uploading';
      task.bytesTotal = archiveBytes;
      task.bytesTransferred = 0;
      task.chunksTotal = chunksTotal;
      task.chunksCompleted = 0;
      task.speedBytesPerSec = 0;
      task.updatedAt = new Date().toISOString();
      this.emitTransfer(task);

      archiveRemotePath = path.posix.join(targetDir, `.colabdeck_upload_${crypto.randomUUID()}.tar.gz`);
      const uploadStartMs = Date.now();
      let lastUploadEmitMs = 0;
      let lastChunkEmitted = 0;

      const rs = fs.createReadStream(localArchivePath);
      try {
        await adapter.writeFileStream({
          channel: params.channel,
          runtimeId: params.runtimeId,
          filePath: archiveRemotePath,
          stream: rs,
          totalBytes: archiveBytes,
          signal: abortController.signal,
          onProgress: ({ bytesTransferred, chunksCompleted, chunksTotal: reportedChunks }) => {
            if (abortController.signal.aborted || task.status === 'cancelled') return;
            const elapsedSec = Math.max(0.05, (Date.now() - uploadStartMs) / 1000);
            task.bytesTransferred = bytesTransferred;
            task.chunksCompleted = chunksCompleted;
            task.chunksTotal = Math.max(task.chunksTotal, reportedChunks);
            task.speedBytesPerSec = Math.round(bytesTransferred / elapsedSec);
            task.updatedAt = new Date().toISOString();

            const nowMs = Date.now();
            if (chunksCompleted > lastChunkEmitted || nowMs - lastUploadEmitMs >= 200) {
              lastChunkEmitted = chunksCompleted;
              lastUploadEmitMs = nowMs;
              this.emitTransfer(task);
            }
          },
        });
      } finally {
        rs.destroy();
      }

      abortController.signal.throwIfAborted();

      task.status = 'extracting';
      task.bytesTransferred = archiveBytes;
      task.chunksCompleted = task.chunksTotal;
      task.speedBytesPerSec = 0;
      task.updatedAt = new Date().toISOString();
      this.emitTransfer(task);

      const { extractedFiles } = await adapter.extractArchive({
        channel: params.channel,
        runtimeId: params.runtimeId,
        archivePath: archiveRemotePath,
        targetDir,
        signal: abortController.signal,
      });
      abortController.signal.throwIfAborted();
      if (extractedFiles !== params.entries.length) {
        throw new Error(`Expected ${params.entries.length} files, extracted ${extractedFiles}`);
      }

      task.status = 'completed';
      task.message = `已解压 ${extractedFiles} 个文件`;
      task.updatedAt = new Date().toISOString();
      this.emitTransfer(task);

      return {
        targetDir,
        fileCount: extractedFiles,
        transferId: id,
        archiveBytes,
      };
    } catch (err) {
      if (archiveRemotePath) {
        await adapter
          .deletePath({
            channel: params.channel,
            runtimeId: params.runtimeId,
            targetPath: archiveRemotePath,
          })
          .catch(() => undefined);
      }
      this.finishTransferError(task, err);
      abortController.signal.throwIfAborted();
      throw err;
    } finally {
      this.pruneTransfers();
      await fs.promises.rm(params.stagingDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async deletePath(params: {
    channel: DriveChannel;
    runtimeId: string;
    targetPath: string;
  }): Promise<void> {
    const targetPath = assertDeletablePath(params.targetPath);
    await this.getAdapter().deletePath({ ...params, targetPath });
  }

  async renamePath(params: {
    channel: DriveChannel;
    runtimeId: string;
    oldPath: string;
    newPath: string;
  }): Promise<void> {
    const oldPath = assertMutablePath(params.oldPath, '不允许重命名系统根目录或工作区根目录');
    const newPath = assertSafeRemotePath(params.newPath, '非法的目标路径');
    assertValidEntryName(path.posix.basename(newPath));
    await this.getAdapter().renamePath({ ...params, oldPath, newPath });
  }

  async createDirectory(params: {
    channel: DriveChannel;
    runtimeId: string;
    dirPath: string;
  }): Promise<void> {
    const dirPath = assertMutablePath(params.dirPath, '无效的目录路径');
    assertValidEntryName(path.posix.basename(dirPath));
    await this.getAdapter().createDirectory({ ...params, dirPath });
  }

  async archiveRemoteDir(params: {
    channel: DriveChannel;
    runtimeId: string;
    dirPath: string;
  }): Promise<Buffer> {
    const dirPath = assertSafeRemotePath(params.dirPath, '非法的目录路径');
    return this.getAdapter().archiveRemoteDir({ ...params, dirPath });
  }
}
