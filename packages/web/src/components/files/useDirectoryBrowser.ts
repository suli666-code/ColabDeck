import type { DriveChannel, DriveEntry, RuntimeInstance } from '@colab-deck/shared';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api, ApiClientError, type FilePreviewResponse } from '../../api/client';
import {
  pushToast,
  setPendingDriveAuth,
  useTransfers,
} from '../../store/workbenchStore';
import { nextFileSort, sortFileEntries, type FileSort } from '../file-order';
import {
  channelForRoot,
  copyTextToClipboard,
  DELETE_TOMBSTONE_TTL_MS,
  DIR_CACHE_MAX_ENTRIES,
  getUniqueNewFolderName,
  isAbortError,
  makeDirCacheKey,
  normalizeEntryPath,
  PRELOAD_FRESH_MS,
  ROOT_PATHS,
  triggerDownload,
  type ConfirmDeleteState,
  type ContextMenuState,
  type DeleteTombstone,
  type DirCacheEntry,
  type RootMode,
  type UploadItem,
} from './file-utils';

export function useDirectoryBrowser(selectedRuntime: RuntimeInstance | null) {
  const transfers = useTransfers();

  const [rootMode, setRootMode] = useState<RootMode>(selectedRuntime?.driveMounted ? 'workspace' : 'ssd');
  const [currentPath, setCurrentPath] = useState(ROOT_PATHS[rootMode]);
  const [query, setQuery] = useState('');
  const [fileSort, setFileSort] = useState<FileSort>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem('colabdeck.fileSort') ?? 'null');
      if (
        (saved?.field === 'name' || saved?.field === 'modifiedAt') &&
        (saved.direction === 'asc' || saved.direction === 'desc')
      ) {
        return saved;
      }
    } catch {
      // Optional preference
    }
    return { field: 'name', direction: 'asc' };
  });
  useEffect(() => {
    try {
      localStorage.setItem('colabdeck.fileSort', JSON.stringify(fileSort));
    } catch {
      // Optional preference
    }
  }, [fileSort]);

  const [entries, setEntries] = useState<DriveEntry[]>([]);
  const [preview, setPreview] = useState<FilePreviewResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingInitial, setLoadingInitial] = useState(false);
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(() => new Set());
  const [selectionAnchorPath, setSelectionAnchorPath] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number }>({ top: 0, left: 0 });
  const [renamingEntry, setRenamingEntry] = useState<DriveEntry | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [renamingSubmitting, setRenamingSubmitting] = useState(false);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderDraft, setNewFolderDraft] = useState('');
  const [creatingFolderSubmitting, setCreatingFolderSubmitting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<ConfirmDeleteState | null>(null);
  const [deleting, setDeleting] = useState(false);

  const selectedRuntimeId = selectedRuntime?.id ?? null;
  const driveMounted = Boolean(selectedRuntime?.driveMounted);
  const channel: DriveChannel = channelForRoot(rootMode);
  const driveUnmounted =
    (rootMode === 'drive' || rootMode === 'workspace') && (!selectedRuntimeId || !driveMounted);

  const abortControllersRef = useRef<Map<string, AbortController>>(new Map());
  const seenCompletedRef = useRef<Set<string>>(new Set());
  const manualNavRef = useRef(false);
  const prevRuntimeIdRef = useRef<string | null>(null);
  const prevMountedRef = useRef(false);
  const loadSeqRef = useRef(0);
  const foregroundLoadSeqRef = useRef(0);
  const recentlyDeletedRef = useRef<Map<string, DeleteTombstone>>(new Map());
  const dirCacheRef = useRef<Map<string, DirCacheEntry>>(new Map());
  const tabPathsRef = useRef<Record<RootMode, string>>({ ...ROOT_PATHS });
  const listAbortRef = useRef<AbortController | null>(null);
  const previewAbortRef = useRef<AbortController | null>(null);
  const viewKey = selectedRuntimeId && !driveUnmounted
    ? makeDirCacheKey(selectedRuntimeId, channel, currentPath)
    : '';
  const activeViewRef = useRef<string | null>(null);
  const reconcileTimersRef = useRef<Set<number>>(new Set());
  const confirmPopoverRef = useRef<HTMLDivElement | null>(null);
  const contextMenuRef = useRef<HTMLDivElement | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const renameHandledRef = useRef(false);
  const newFolderInputRef = useRef<HTMLInputElement | null>(null);
  const newFolderHandledRef = useRef(false);
  const tableScrollRef = useRef<HTMLDivElement | null>(null);

  const clearReconcileTimers = useCallback(() => {
    for (const timerId of reconcileTimersRef.current) {
      window.clearTimeout(timerId);
    }
    reconcileTimersRef.current.clear();
  }, []);

  useLayoutEffect(() => {
    activeViewRef.current = viewKey;
    setPreview(null);
    return () => {
      activeViewRef.current = null;
      clearReconcileTimers();
      listAbortRef.current?.abort();
      previewAbortRef.current?.abort();
    };
  }, [viewKey, clearReconcileTimers]);

  const reconcileTombstones = useCallback(
    (runtimeId: string, dirPath: string, fetchedEntries: DriveEntry[], now = Date.now()) => {
      const normalizedDir = normalizeEntryPath(dirPath);
      const returnedPaths = new Set(fetchedEntries.map((item) => normalizeEntryPath(item.path)));
      for (const [key, tomb] of recentlyDeletedRef.current.entries()) {
        if (tomb.expiresAt <= now) {
          recentlyDeletedRef.current.delete(key);
          continue;
        }
        if (
          tomb.runtimeId === runtimeId &&
          tomb.dirPath === normalizedDir &&
          !returnedPaths.has(tomb.path)
        ) {
          recentlyDeletedRef.current.delete(key);
        }
      }
    },
    [],
  );

  const filterTombstonedEntries = useCallback(
    (runtimeId: string, list: DriveEntry[], now = Date.now()): DriveEntry[] => {
      const activeTombs: DeleteTombstone[] = [];
      for (const [key, tomb] of recentlyDeletedRef.current.entries()) {
        if (tomb.expiresAt <= now) {
          recentlyDeletedRef.current.delete(key);
        } else if (tomb.runtimeId === runtimeId) {
          activeTombs.push(tomb);
        }
      }
      if (activeTombs.length === 0) return list;
      return list.filter((item) => {
        const itemPath = normalizeEntryPath(item.path);
        return !activeTombs.some(
          (tomb) => itemPath === tomb.path || itemPath.startsWith(`${tomb.path}/`),
        );
      });
    },
    [],
  );

  const writeDirCache = useCallback((key: string, nextEntries: DriveEntry[]) => {
    const cache = dirCacheRef.current;
    if (cache.has(key)) cache.delete(key);
    cache.set(key, { entries: nextEntries, updatedAt: Date.now() });
    while (cache.size > DIR_CACHE_MAX_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      cache.delete(oldestKey);
    }
  }, []);

  const invalidateSubtreeCache = useCallback((runtimeId: string, targetPath: string) => {
    const normalizedTarget = normalizeEntryPath(targetPath);
    const runtimePrefix = `${runtimeId}:`;
    for (const key of Array.from(dirCacheRef.current.keys())) {
      if (!key.startsWith(runtimePrefix)) continue;
      const rest = key.slice(runtimePrefix.length);
      const sepIdx = rest.indexOf(':');
      if (sepIdx === -1) continue;
      const cachedPath = rest.slice(sepIdx + 1);
      if (cachedPath === normalizedTarget || cachedPath.startsWith(`${normalizedTarget}/`)) {
        dirCacheRef.current.delete(key);
      }
    }
  }, []);

  useLayoutEffect(() => {
    if (selectedRuntimeId !== prevRuntimeIdRef.current) {
      prevRuntimeIdRef.current = selectedRuntimeId;
      prevMountedRef.current = driveMounted;
      manualNavRef.current = false;
      dirCacheRef.current.clear();
      tabPathsRef.current = { ...ROOT_PATHS };
      setLoadingInitial(false);
      setQuery('');
      if (driveMounted) {
        setRootMode('workspace');
        setCurrentPath(ROOT_PATHS.workspace);
      } else {
        setRootMode('ssd');
        setCurrentPath(ROOT_PATHS.ssd);
      }
      return;
    }

    if (!prevMountedRef.current && driveMounted) {
      prevMountedRef.current = true;
      if (!manualNavRef.current || rootMode === 'workspace') {
        setRootMode('workspace');
        setCurrentPath(tabPathsRef.current.workspace || ROOT_PATHS.workspace);
        setQuery('');
      }
    } else if (!driveMounted) {
      prevMountedRef.current = false;
    }
  }, [selectedRuntimeId, driveMounted, rootMode]);

  const switchRootMode = (next: RootMode) => {
    manualNavRef.current = true;
    setQuery('');
    if (next === rootMode) {
      const resetPath = ROOT_PATHS[next];
      tabPathsRef.current[next] = resetPath;
      setCurrentPath(resetPath);
      return;
    }
    tabPathsRef.current[rootMode] = currentPath;
    const restoredPath = tabPathsRef.current[next] || ROOT_PATHS[next];
    setRootMode(next);
    setCurrentPath(restoredPath);
  };

  const navigateToPath = (nextPath: string) => {
    manualNavRef.current = true;
    const minRoot = ROOT_PATHS[rootMode];
    const resolved = nextPath.length < minRoot.length ? minRoot : nextPath;
    tabPathsRef.current[rootMode] = resolved;
    setCurrentPath(resolved);
  };

  const loadFiles = useCallback(
    async (options?: { silent?: boolean; forceLoading?: boolean }) => {
      // Older upload and mutation callbacks may still hold this function after navigation.
      if (viewKey !== activeViewRef.current) return;
      const seq = ++loadSeqRef.current;
      const isForeground = !options?.silent;
      const fgSeq = isForeground ? ++foregroundLoadSeqRef.current : 0;

      let signal: AbortSignal | undefined;
      if (isForeground) {
        listAbortRef.current?.abort();
        const controller = new AbortController();
        listAbortRef.current = controller;
        signal = controller.signal;
      }

      if (
        !selectedRuntimeId ||
        ((rootMode === 'drive' || rootMode === 'workspace') && !driveMounted)
      ) {
        setEntries([]);
        setLoadingInitial(false);
        if (isForeground) setRefreshing(false);
        return;
      }

      const cacheKey = makeDirCacheKey(selectedRuntimeId, channel, currentPath);
      const cached = dirCacheRef.current.get(cacheKey);

      if (isForeground) {
        setRefreshing(true);
        if (cached && !options?.forceLoading) {
          setEntries(filterTombstonedEntries(selectedRuntimeId, cached.entries));
          setLoadingInitial(false);
        } else {
          setEntries([]);
          setLoadingInitial(true);
        }
      }

      try {
        const res = await api.listFiles({
          channel,
          runtimeId: selectedRuntimeId,
          path: currentPath,
          signal,
        });

        if (signal?.aborted || seq !== loadSeqRef.current || viewKey !== activeViewRef.current) return;
        reconcileTombstones(selectedRuntimeId, currentPath, res.entries);
        const filtered = filterTombstonedEntries(selectedRuntimeId, res.entries);
        writeDirCache(cacheKey, filtered);

        setEntries(filtered);
        setLoadingInitial(false);
      } catch (err) {
        if (isAbortError(err) || seq !== loadSeqRef.current || viewKey !== activeViewRef.current) return;
        if (isForeground) {
          if (!cached) setEntries([]);
          setLoadingInitial(false);
        }
      } finally {
        if (isForeground && fgSeq === foregroundLoadSeqRef.current) {
          setRefreshing(false);
          setLoadingInitial(false);
        }
      }
    },
    [
      viewKey,
      selectedRuntimeId,
      driveMounted,
      rootMode,
      channel,
      currentPath,
      filterTombstonedEntries,
      reconcileTombstones,
      writeDirCache,
    ],
  );

  useLayoutEffect(() => {
    void loadFiles();
  }, [loadFiles]);

  useEffect(() => {
    tableScrollRef.current?.scrollTo({ top: 0 });
  }, [rootMode, currentPath]);

  // Background preload sibling roots
  useEffect(() => {
    if (!selectedRuntimeId) return;
    const targets: Array<{ mode: RootMode; channel: DriveChannel; path: string }> = [
      { mode: 'ssd', channel: 'runtime_ssd', path: ROOT_PATHS.ssd },
    ];
    if (driveMounted) {
      targets.push(
        { mode: 'workspace', channel: 'runtime_ssd', path: ROOT_PATHS.workspace },
        { mode: 'drive', channel: 'runtime_drive', path: ROOT_PATHS.drive },
      );
    }
    const controller = new AbortController();
    const now = Date.now();
    const toFetch = targets.filter((target) => {
      const key = makeDirCacheKey(selectedRuntimeId, target.channel, target.path);
      if (activeViewRef.current === key) return false;
      const cached = dirCacheRef.current.get(key);
      return !cached || now - cached.updatedAt > PRELOAD_FRESH_MS;
    });
    if (toFetch.length === 0) return () => controller.abort();

    void Promise.allSettled(
      toFetch.map(async (target) => {
        const key = makeDirCacheKey(selectedRuntimeId, target.channel, target.path);
        const cached = dirCacheRef.current.get(key);
        const res = await api.listFiles({
          channel: target.channel,
          runtimeId: selectedRuntimeId,
          path: target.path,
          signal: controller.signal,
        });
        // Preloads only warm an unchanged, inactive directory cache.
        if (
          controller.signal.aborted ||
          key === activeViewRef.current ||
          dirCacheRef.current.get(key) !== cached
        ) return;
        reconcileTombstones(selectedRuntimeId, target.path, res.entries);
        const filtered = filterTombstonedEntries(selectedRuntimeId, res.entries);
        writeDirCache(key, filtered);
      }),
    );
    return () => controller.abort();
  }, [
    selectedRuntimeId,
    driveMounted,
    filterTombstonedEntries,
    reconcileTombstones,
    writeDirCache,
  ]);

  useLayoutEffect(() => {
    setSelectedPaths(new Set());
    setSelectionAnchorPath(null);
    setContextMenu(null);
    setRenamingEntry(null);
    setRenameDraft('');
    setCreatingFolder(false);
    setNewFolderDraft('');
    setConfirmDelete(null);
  }, [selectedRuntimeId, rootMode, currentPath, driveUnmounted]);

  useEffect(() => {
    setSelectedPaths((prev) => {
      if (prev.size === 0) return prev;
      const present = new Set(entries.map((entry) => entry.path));
      let changed = false;
      const next = new Set<string>();
      for (const p of prev) {
        if (present.has(p)) next.add(p);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [entries]);

  useLayoutEffect(() => {
    if (!contextMenu) return;
    const rect = contextMenuRef.current?.getBoundingClientRect();
    const width = rect?.width || 192;
    const height = rect?.height || 220;
    const left = Math.max(8, Math.min(contextMenu.x, window.innerWidth - width - 8));
    const top = Math.max(8, Math.min(contextMenu.y, window.innerHeight - height - 8));
    setMenuPos({ top, left });
  }, [contextMenu]);

  useEffect(() => {
    if (!contextMenu) return;
    const onMouseDown = (e: MouseEvent) => {
      if (contextMenuRef.current?.contains(e.target as Node)) return;
      setContextMenu(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setContextMenu(null);
    };
    const onDismiss = () => setContextMenu(null);
    const scrollEl = tableScrollRef.current;
    document.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', onDismiss);
    scrollEl?.addEventListener('scroll', onDismiss, { passive: true });
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', onDismiss);
      scrollEl?.removeEventListener('scroll', onDismiss);
    };
  }, [contextMenu]);

  useEffect(() => {
    if (!confirmDelete) return;
    const onMouseDown = (e: MouseEvent) => {
      if (deleting || confirmPopoverRef.current?.contains(e.target as Node)) return;
      setConfirmDelete(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !deleting) setConfirmDelete(null);
    };
    const onDismiss = () => {
      if (!deleting) setConfirmDelete(null);
    };
    const scrollEl = tableScrollRef.current;
    document.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', onDismiss);
    scrollEl?.addEventListener('scroll', onDismiss, { passive: true });
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', onDismiss);
      scrollEl?.removeEventListener('scroll', onDismiss);
    };
  }, [confirmDelete, deleting]);

  useEffect(() => {
    if (!renamingEntry) return;
    const rafId = window.requestAnimationFrame(() => {
      const input = renameInputRef.current;
      if (!input) return;
      input.focus();
      if (renamingEntry.type === 'directory') {
        input.select();
        return;
      }
      const lastDot = renamingEntry.name.lastIndexOf('.');
      if (lastDot > 0) input.setSelectionRange(0, lastDot);
      else input.select();
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [renamingEntry]);

  useEffect(() => {
    if (!creatingFolder) return;
    tableScrollRef.current?.scrollTo({ top: 0 });
    const rafId = window.requestAnimationFrame(() => {
      const input = newFolderInputRef.current;
      if (!input) return;
      input.focus();
      input.select();
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [creatingFolder]);

  // A local upload refreshes its own directory after the HTTP response.
  // Only refresh here for transfers initiated by other clients.
  useEffect(() => {
    if (!selectedRuntimeId) return;
    const completed = new Set<string>();
    let refresh = false;
    for (const task of transfers) {
      if (task.status !== 'completed') continue;
      completed.add(task.id);
      if (
        task.runtimeId !== selectedRuntimeId ||
        seenCompletedRef.current.has(task.id) ||
        abortControllersRef.current.has(task.id)
      ) continue;
      const dir = task.mode === 'archive_bundle'
        ? task.targetPath
        : task.targetPath.slice(0, task.targetPath.lastIndexOf('/')) || '/';
      const key = makeDirCacheKey(task.runtimeId, task.channel, dir);
      dirCacheRef.current.delete(key);
      if (key === viewKey) refresh = true;
    }
    seenCompletedRef.current = completed;
    if (refresh) void loadFiles({ silent: true });
  }, [transfers, selectedRuntimeId, viewKey, loadFiles]);

  const handleMountDrive = async () => {
    if (!selectedRuntimeId) return;
    setBusy(true);
    try {
      const res = await api.mountDrive(selectedRuntimeId);
      if (res.status === 'mounted') {
        pushToast(
          'success',
          res.method === 'rclone' || res.method === 'ocamlfuse'
            ? `Google Drive 已通过 ${res.method} 自动挂载到 /content/drive/MyDrive`
            : 'Google Drive 已挂载到 /content/drive',
        );
        await loadFiles();
      } else if (res.status === 'auth_required' && res.consentUrl) {
        setPendingDriveAuth({
          runtimeId: selectedRuntimeId,
          consentUrl: res.consentUrl,
          fallbackFromRclone: res.fallbackFromRclone,
          fallbackReason: res.fallbackReason,
        });
      }
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '挂载请求失败');
    } finally {
      setBusy(false);
    }
  };

  const startUpload = useCallback(
    async (items: UploadItem[], explicitBundleName?: string) => {
      if (!selectedRuntimeId || driveUnmounted || items.length === 0) return;

      const transferId =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
      const controller = new AbortController();
      abortControllersRef.current.set(transferId, controller);

      const targetChannel = channel;
      const targetRuntimeId = selectedRuntimeId;
      const targetDir = currentPath;

      try {
        if (items.length === 1 && !items[0].relativePath.includes('/')) {
          await api.uploadFile({
            transferId,
            channel: targetChannel,
            runtimeId: targetRuntimeId,
            dirPath: targetDir,
            file: items[0].file,
            signal: controller.signal,
          });
          seenCompletedRef.current.add(transferId);
          pushToast('success', `已上传 ${items[0].file.name}`);
        } else {
          const firstRoots = new Set(
            items.map((item) => item.relativePath.split('/')[0]).filter(Boolean),
          );
          const inferredRoot =
            firstRoots.size === 1 && items.every((item) => item.relativePath.includes('/'))
              ? Array.from(firstRoots)[0]
              : null;
          const bundleName =
            explicitBundleName ??
            (inferredRoot
              ? `${inferredRoot} (${items.length} 个文件)`
              : `${items.length} 个文件`);

          const res = await api.uploadBundle({
            transferId,
            channel: targetChannel,
            runtimeId: targetRuntimeId,
            dirPath: targetDir,
            bundleName,
            items,
            signal: controller.signal,
          });
          seenCompletedRef.current.add(transferId);
          pushToast('success', `已上传并解压 ${res.fileCount} 个文件`);
        }
        const normalizedTargetDir = normalizeEntryPath(targetDir);
        for (const [key, tomb] of recentlyDeletedRef.current.entries()) {
          if (tomb.runtimeId === targetRuntimeId && tomb.dirPath === normalizedTargetDir) {
            recentlyDeletedRef.current.delete(key);
          }
        }
        dirCacheRef.current.delete(makeDirCacheKey(targetRuntimeId, targetChannel, targetDir));
        await loadFiles();
      } catch (err) {
        const aborted =
          controller.signal.aborted ||
          (err instanceof DOMException && err.name === 'AbortError') ||
          (err instanceof ApiClientError && err.status === 499);
        if (aborted) pushToast('info', '已取消上传');
        else pushToast('error', err instanceof Error ? err.message : '上传失败');
      } finally {
        abortControllersRef.current.delete(transferId);
      }
    },
    [selectedRuntimeId, driveUnmounted, channel, currentPath, loadFiles],
  );

  const handleCancelTransfer = async (transferId: string) => {
    abortControllersRef.current.get(transferId)?.abort();
    await api.cancelTransfer(transferId).catch(() => undefined);
  };

  const handlePreview = async (filePath: string) => {
    if (!selectedRuntimeId) return;
    previewAbortRef.current?.abort();
    const controller = new AbortController();
    previewAbortRef.current = controller;
    try {
      const res = await api.previewFile({
        channel,
        runtimeId: selectedRuntimeId,
        path: filePath,
        signal: controller.signal,
      });
      if (!controller.signal.aborted) setPreview(res);
    } catch (err) {
      if (controller.signal.aborted) return;
      pushToast('error', err instanceof Error ? err.message : '无法预览文件');
    }
  };

  const openEntry = (entry: DriveEntry) => {
    if (entry.type === 'directory') {
      manualNavRef.current = true;
      tabPathsRef.current[rootMode] = entry.path;
      setCurrentPath(entry.path);
    } else {
      void handlePreview(entry.path);
    }
  };

  const handleDownloadEntry = (entry: DriveEntry) => {
    if (!selectedRuntimeId) return;
    setContextMenu(null);
    if (entry.type === 'file') {
      triggerDownload(
        api.getDownloadUrl({ channel, runtimeId: selectedRuntimeId, path: entry.path }),
      );
      return;
    }
    pushToast('info', `正在打包下载 ${entry.name}.tar.gz...`);
    triggerDownload(
      api.getDownloadDirUrl({ channel, runtimeId: selectedRuntimeId, path: entry.path }),
    );
  };

  const handleCopyPaths = async (targets: DriveEntry[]) => {
    setContextMenu(null);
    if (targets.length === 0) return;
    const text = targets.map((item) => item.path).join('\n');
    const copied = await copyTextToClipboard(text);
    if (copied) {
      pushToast(
        'success',
        targets.length === 1 ? `已复制路径 ${targets[0].path}` : `已复制 ${targets.length} 条路径`,
      );
    } else {
      pushToast('error', '复制路径失败，请检查剪贴板权限');
    }
  };

  const startRename = (entry: DriveEntry) => {
    setContextMenu(null);
    setConfirmDelete(null);
    setCreatingFolder(false);
    setNewFolderDraft('');
    renameHandledRef.current = false;
    setRenamingEntry(entry);
    setRenameDraft(entry.name);
  };

  const cancelRename = () => {
    renameHandledRef.current = true;
    setRenamingEntry(null);
    setRenameDraft('');
  };

  const commitRename = async () => {
    if (!selectedRuntimeId || !renamingEntry || renameHandledRef.current || renamingSubmitting) {
      return;
    }
    renameHandledRef.current = true;
    const entry = renamingEntry;
    const trimmed = renameDraft.trim();
    if (!trimmed || trimmed === entry.name) {
      setRenamingEntry(null);
      setRenameDraft('');
      return;
    }
    if (trimmed === '.' || trimmed === '..' || /[/\\]/.test(trimmed)) {
      pushToast('error', '名称不能为空且不能包含斜杠或 ..');
      setRenamingEntry(null);
      setRenameDraft('');
      return;
    }

    const slashIdx = entry.path.lastIndexOf('/');
    const dir = slashIdx > 0 ? entry.path.slice(0, slashIdx) : '';
    const newPath = `${dir}/${trimmed}`;

    setRenamingSubmitting(true);
    try {
      await api.renameFile({ channel, runtimeId: selectedRuntimeId, path: entry.path, newPath });
      recentlyDeletedRef.current.delete(`${selectedRuntimeId}:${normalizeEntryPath(newPath)}`);
      dirCacheRef.current.delete(makeDirCacheKey(selectedRuntimeId, channel, currentPath));
      invalidateSubtreeCache(selectedRuntimeId, entry.path);
      if (viewKey !== activeViewRef.current) return;
      setEntries((prev) =>
        prev.map((item) =>
          item.path === entry.path
            ? { ...item, name: trimmed, path: newPath, modifiedAt: new Date().toISOString() }
            : item,
        ),
      );
      setSelectedPaths((prev) => {
        if (!prev.has(entry.path)) return prev;
        const next = new Set(prev);
        next.delete(entry.path);
        next.add(newPath);
        return next;
      });
      setSelectionAnchorPath((prev) => (prev === entry.path ? newPath : prev));
      setRenamingEntry(null);
      setRenameDraft('');
      void loadFiles({ silent: true });
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '重命名失败');
      if (viewKey !== activeViewRef.current) return;
      setRenamingEntry(null);
      setRenameDraft('');
    } finally {
      setRenamingSubmitting(false);
    }
  };

  const startCreateFolder = () => {
    setContextMenu(null);
    setConfirmDelete(null);
    setRenamingEntry(null);
    setRenameDraft('');
    newFolderHandledRef.current = false;
    setNewFolderDraft(getUniqueNewFolderName(entries));
    setCreatingFolder(true);
  };

  const cancelCreateFolder = () => {
    newFolderHandledRef.current = true;
    setCreatingFolder(false);
    setNewFolderDraft('');
  };

  const commitCreateFolder = async () => {
    if (
      !selectedRuntimeId ||
      !creatingFolder ||
      newFolderHandledRef.current ||
      creatingFolderSubmitting
    ) {
      return;
    }
    newFolderHandledRef.current = true;
    const trimmed = newFolderDraft.trim();
    if (!trimmed) {
      setCreatingFolder(false);
      setNewFolderDraft('');
      return;
    }
    if (trimmed === '.' || trimmed === '..' || /[/\\]/.test(trimmed)) {
      pushToast('error', '文件夹名称不能为空且不能包含斜杠或 ..');
      setCreatingFolder(false);
      setNewFolderDraft('');
      return;
    }
    const baseDir = normalizeEntryPath(currentPath);
    const targetPath = baseDir === '/' ? `/${trimmed}` : `${baseDir}/${trimmed}`;
    setCreatingFolderSubmitting(true);
    try {
      await api.createDirectory({ channel, runtimeId: selectedRuntimeId, path: targetPath });
      recentlyDeletedRef.current.delete(`${selectedRuntimeId}:${normalizeEntryPath(targetPath)}`);
      dirCacheRef.current.delete(makeDirCacheKey(selectedRuntimeId, channel, currentPath));
      pushToast('success', `已创建文件夹 ${trimmed}`);
      if (viewKey !== activeViewRef.current) return;
      setCreatingFolder(false);
      setNewFolderDraft('');
      await loadFiles({ silent: true });
      if (viewKey !== activeViewRef.current) return;
      setSelectedPaths(new Set([targetPath]));
      setSelectionAnchorPath(targetPath);
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '新建文件夹失败');
      if (viewKey !== activeViewRef.current) return;
      setCreatingFolder(false);
      setNewFolderDraft('');
    } finally {
      setCreatingFolderSubmitting(false);
    }
  };

  const openDeleteConfirmAtPoint = (targetEntries: DriveEntry[], x: number, y: number) => {
    if (deleting || targetEntries.length === 0) return;
    setContextMenu(null);
    setConfirmDelete({
      entries: targetEntries,
      x,
      y,
    });
  };

  const handleConfirmDelete = async () => {
    if (!selectedRuntimeId || !confirmDelete || deleting) return;
    const targets = confirmDelete.entries;
    const targetRuntimeId = selectedRuntimeId;
    const targetChannel = channel;
    const targetDir = normalizeEntryPath(currentPath);

    setDeleting(true);
    const succeeded: DriveEntry[] = [];
    const errors: string[] = [];

    try {
      for (const entry of targets) {
        try {
          await api.deleteFile({ channel: targetChannel, runtimeId: targetRuntimeId, path: entry.path });
          succeeded.push(entry);
        } catch (err) {
          errors.push(`${entry.name}: ${err instanceof Error ? err.message : '删除失败'}`);
        }
      }

      if (errors.length > 0) pushToast('error', errors.join('；'));
      if (succeeded.length > 0) {
        const deletedSet = new Set(succeeded.map((item) => normalizeEntryPath(item.path)));
        const expiresAt = Date.now() + DELETE_TOMBSTONE_TTL_MS;
        const tombstoneKeys: string[] = [];

        for (const entry of succeeded) {
          const targetPath = normalizeEntryPath(entry.path);
          const key = `${targetRuntimeId}:${targetPath}`;
          tombstoneKeys.push(key);
          recentlyDeletedRef.current.set(key, {
            runtimeId: targetRuntimeId,
            dirPath: targetDir,
            path: targetPath,
            expiresAt,
          });
          invalidateSubtreeCache(targetRuntimeId, targetPath);
        }

        const dirCacheKey = makeDirCacheKey(targetRuntimeId, targetChannel, targetDir);
        const existingCache = dirCacheRef.current.get(dirCacheKey);
        if (existingCache) {
          writeDirCache(
            dirCacheKey,
            existingCache.entries.filter((item) => !deletedSet.has(normalizeEntryPath(item.path))),
          );
        }

        if (errors.length === 0) {
          pushToast(
            'info',
            succeeded.length === 1 ? `已删除 ${succeeded[0].name}` : `已删除 ${succeeded.length} 项`,
          );
        }
        if (viewKey !== activeViewRef.current) return;
        setEntries((prev) => prev.filter((item) => !deletedSet.has(normalizeEntryPath(item.path))));
        setSelectedPaths((prev) => {
          const next = new Set(prev);
          for (const entry of succeeded) next.delete(entry.path);
          return next;
        });

        const scheduleReconcile = (delayMs: number) => {
          const timerId = window.setTimeout(() => {
            reconcileTimersRef.current.delete(timerId);
            if (!tombstoneKeys.some((key) => recentlyDeletedRef.current.has(key))) return;
            void loadFiles({ silent: true });
          }, delayMs);
          reconcileTimersRef.current.add(timerId);
        };
        scheduleReconcile(1500);
        scheduleReconcile(4500);

        const finalTimerId = window.setTimeout(() => {
          reconcileTimersRef.current.delete(finalTimerId);
          let hadAny = false;
          for (const key of tombstoneKeys) {
            if (recentlyDeletedRef.current.delete(key)) hadAny = true;
          }
          if (hadAny) void loadFiles({ silent: true });
        }, DELETE_TOMBSTONE_TTL_MS + 300);
        reconcileTimersRef.current.add(finalTimerId);
      }

      if (viewKey === activeViewRef.current) setConfirmDelete(null);
    } finally {
      setDeleting(false);
    }
  };

  const navigateUp = () => {
    manualNavRef.current = true;
    const minRoot = ROOT_PATHS[rootMode];
    if (currentPath === minRoot || currentPath === '/') return;
    const parts = currentPath.split('/').filter(Boolean);
    parts.pop();
    const next = `/${parts.join('/')}`;
    const resolved = next.length < minRoot.length ? minRoot : next;
    tabPathsRef.current[rootMode] = resolved;
    setCurrentPath(resolved);
  };

  const toggleSort = (field: FileSort['field']) => {
    setFileSort((prev) => nextFileSort(prev, field));
  };

  const visibleEntries = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = q ? entries.filter((entry) => entry.name.toLowerCase().includes(q)) : entries;
    return sortFileEntries(filtered, fileSort);
  }, [entries, query, fileSort]);

  const selectedEntries = useMemo(
    () => entries.filter((entry) => selectedPaths.has(entry.path)),
    [entries, selectedPaths],
  );

  const handleRowClick = (e: React.MouseEvent<HTMLTableRowElement>, entry: DriveEntry) => {
    if (renamingEntry?.path === entry.path) return;
    if ((e.target as HTMLElement).closest('input')) return;

    if (e.shiftKey && selectionAnchorPath) {
      const anchorIdx = visibleEntries.findIndex((item) => item.path === selectionAnchorPath);
      const targetIdx = visibleEntries.findIndex((item) => item.path === entry.path);
      if (anchorIdx >= 0 && targetIdx >= 0) {
        const [start, end] = anchorIdx <= targetIdx ? [anchorIdx, targetIdx] : [targetIdx, anchorIdx];
        const rangePaths = visibleEntries.slice(start, end + 1).map((item) => item.path);
        if (e.ctrlKey || e.metaKey) {
          setSelectedPaths((prev) => {
            const next = new Set(prev);
            for (const p of rangePaths) next.add(p);
            return next;
          });
        } else {
          setSelectedPaths(new Set(rangePaths));
        }
        return;
      }
    }

    if (e.ctrlKey || e.metaKey) {
      setSelectedPaths((prev) => {
        const next = new Set(prev);
        if (next.has(entry.path)) next.delete(entry.path);
        else next.add(entry.path);
        return next;
      });
      setSelectionAnchorPath(entry.path);
      return;
    }

    setSelectedPaths(new Set([entry.path]));
    setSelectionAnchorPath(entry.path);
  };

  return {
    rootMode,
    switchRootMode,
    currentPath,
    navigateToPath,
    navigateUp,
    query,
    setQuery,
    fileSort,
    toggleSort,
    entries,
    visibleEntries,
    selectedPaths,
    setSelectedPaths,
    selectedEntries,
    setSelectionAnchorPath,
    preview,
    setPreview,
    busy,
    refreshing,
    loadingInitial,
    driveMounted,
    driveUnmounted,
    selectedRuntimeId,
    loadFiles,
    handleMountDrive,
    startUpload,
    handleCancelTransfer,
    openEntry,
    handleDownloadEntry,
    handleCopyPaths,
    contextMenu,
    setContextMenu,
    menuPos,
    contextMenuRef,
    confirmDelete,
    setConfirmDelete,
    confirmPopoverRef,
    deleting,
    openDeleteConfirmAtPoint,
    handleConfirmDelete,
    renamingEntry,
    renameDraft,
    setRenameDraft,
    renameInputRef,
    startRename,
    cancelRename,
    commitRename,
    creatingFolder,
    newFolderDraft,
    setNewFolderDraft,
    newFolderInputRef,
    startCreateFolder,
    cancelCreateFolder,
    commitCreateFolder,
    tableScrollRef,
    handleRowClick,
  };
}
