import { UploadCloud } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import React, { useEffect, useRef, useState } from 'react';
import { pushToast, useSelectedRuntime } from '../store/workbenchStore';
import { FileOverlays } from './files/FileOverlays';
import { FileTable } from './files/FileTable';
import { FileToolbar } from './files/FileToolbar';
import { SeasonalDockSnow } from './files/SeasonalDockSnow';
import { TransferQueueDrawer } from './files/TransferQueueDrawer';
import { extractDroppedItems, type UploadItem } from './files/file-utils';
import { useDirectoryBrowser } from './files/useDirectoryBrowser';

export const FileManagerDock: React.FC<{
  onOpenDriveSetup?: (accountId?: string | null) => void;
}> = ({ onOpenDriveSetup }) => {
  const selectedRuntime = useSelectedRuntime();
  const browser = useDirectoryBrowser(selectedRuntime);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);
  const [isDragging, setIsDragging] = useState(false);

  useEffect(() => {
    if (folderInputRef.current) {
      folderInputRef.current.setAttribute('webkitdirectory', '');
      folderInputRef.current.setAttribute('directory', '');
    }
  }, [browser.selectedRuntimeId, browser.driveUnmounted]);

  const handleFileInput = (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const items: UploadItem[] = Array.from(fileList).map((file) => ({
      file,
      relativePath: file.name,
    }));
    void browser.startUpload(items);
  };

  const handleFolderInput = (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const items: UploadItem[] = Array.from(fileList).map((file) => {
      const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath;
      return { file, relativePath: rel && rel.trim() ? rel : file.name };
    });
    void browser.startUpload(items);
  };

  const handleDragEnter = (e: React.DragEvent<HTMLElement>) => {
    if (!selectedRuntime || browser.driveUnmounted) return;
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setIsDragging(true);
  };

  const handleDragOver = (e: React.DragEvent<HTMLElement>) => {
    if (!selectedRuntime || browser.driveUnmounted) return;
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  };

  const handleDragLeave = (e: React.DragEvent<HTMLElement>) => {
    if (!selectedRuntime || browser.driveUnmounted) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setIsDragging(false);
  };

  const handleDrop = async (e: React.DragEvent<HTMLElement>) => {
    if (!selectedRuntime || browser.driveUnmounted) return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setIsDragging(false);
    try {
      const { items, bundleName } = await extractDroppedItems(e.dataTransfer);
      if (items.length > 0) void browser.startUpload(items, bundleName);
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '读取拖拽文件失败');
    }
  };

  return (
    <div className="relative h-full w-full">
      <SeasonalDockSnow />
      <section
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={(e) => void handleDrop(e)}
        className="glass-island relative flex h-full w-full flex-col overflow-hidden rounded-[24px]"
      >
      {/* Hidden File & Folder Pickers */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          handleFileInput(e.target.files);
          e.target.value = '';
        }}
      />
      <input
        ref={folderInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          handleFolderInput(e.target.files);
          e.target.value = '';
        }}
      />

      <FileToolbar
        rootMode={browser.rootMode}
        onSwitchRoot={browser.switchRootMode}
        currentPath={browser.currentPath}
        onNavigatePath={browser.navigateToPath}
        onNavigateUp={browser.navigateUp}
        query={browser.query}
        onQueryChange={browser.setQuery}
        refreshing={browser.refreshing}
        disabled={!selectedRuntime}
        driveUnmounted={browser.driveUnmounted}
        onRefresh={() => void browser.loadFiles()}
        onCreateFolder={browser.startCreateFolder}
        onPickFiles={() => fileInputRef.current?.click()}
        onPickFolder={() => folderInputRef.current?.click()}
      />

      <FileTable
        scrollRef={browser.tableScrollRef}
        hasRuntime={Boolean(selectedRuntime)}
        driveUnmounted={browser.driveUnmounted}
        loadingInitial={browser.loadingInitial}
        busy={browser.busy}
        query={browser.query}
        entries={browser.entries}
        visibleEntries={browser.visibleEntries}
        selectedPaths={browser.selectedPaths}
        fileSort={browser.fileSort}
        onToggleSort={browser.toggleSort}
        renamingEntry={browser.renamingEntry}
        renameDraft={browser.renameDraft}
        onRenameDraftChange={browser.setRenameDraft}
        renameInputRef={browser.renameInputRef}
        onCommitRename={() => void browser.commitRename()}
        onCancelRename={browser.cancelRename}
        creatingFolder={browser.creatingFolder}
        newFolderDraft={browser.newFolderDraft}
        onNewFolderDraftChange={browser.setNewFolderDraft}
        newFolderInputRef={browser.newFolderInputRef}
        onCommitCreateFolder={() => void browser.commitCreateFolder()}
        onCancelCreateFolder={browser.cancelCreateFolder}
        onRowClick={browser.handleRowClick}
        onRowDoubleClick={(e, entry) => {
          if (browser.renamingEntry?.path === entry.path) return;
          if ((e.target as HTMLElement).closest('input')) return;
          browser.openEntry(entry);
        }}
        onRowContextMenu={(e, entry) => {
          if ((e.target as HTMLElement).closest('input')) return;
          e.preventDefault();
          e.stopPropagation();
          browser.setConfirmDelete(null);
          if (!browser.selectedPaths.has(entry.path)) {
            browser.setSelectedPaths(new Set([entry.path]));
            browser.setSelectionAnchorPath(entry.path);
          }
          browser.setContextMenu({
            kind: 'item',
            x: e.clientX,
            y: e.clientY,
            targetEntry: entry,
          });
        }}
        onBlankClick={(e) => {
          if ((e.target as HTMLElement).closest('tbody tr, thead, input, button')) return;
          browser.setSelectedPaths(new Set());
          browser.setSelectionAnchorPath(null);
          browser.setContextMenu(null);
        }}
        onBlankContextMenu={(e) => {
          if (!selectedRuntime || browser.driveUnmounted) return;
          if ((e.target as HTMLElement).closest('tbody tr, thead, input, button')) return;
          e.preventDefault();
          browser.setConfirmDelete(null);
          browser.setContextMenu({ kind: 'blank', x: e.clientX, y: e.clientY });
        }}
        onMountDrive={() => void browser.handleMountDrive()}
        onOpenDriveSetup={
          onOpenDriveSetup
            ? () => onOpenDriveSetup(selectedRuntime?.accountId ?? null)
            : undefined
        }
      />

      <TransferQueueDrawer
        runtimeId={browser.selectedRuntimeId}
        onCancelTransfer={(id) => void browser.handleCancelTransfer(id)}
      />

      {/* Drag & Drop Frosted Overlay */}
      <AnimatePresence>
        {isDragging && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.14 }}
            className="pointer-events-none absolute inset-0 z-30 flex flex-col items-center justify-center gap-2 rounded-2xl border-2 border-dashed border-[var(--accent-primary)] bg-[var(--accent-primary-soft)] backdrop-blur-md"
          >
            <UploadCloud className="h-8 w-8 text-[var(--accent-primary)]" />
            <div className="text-[13.5px] font-semibold text-[var(--text-primary)]">
              松开以上传到 {browser.currentPath}
            </div>
            <div className="text-[11.5px] text-[var(--text-secondary)]">
              支持多文件与文件夹自动打包解压
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      <FileOverlays
        contextMenu={browser.contextMenu}
        menuPos={browser.menuPos}
        contextMenuRef={browser.contextMenuRef}
        selectedPaths={browser.selectedPaths}
        selectedEntries={browser.selectedEntries}
        onCloseMenu={() => browser.setContextMenu(null)}
        onStartCreateFolder={browser.startCreateFolder}
        onPickFiles={() => fileInputRef.current?.click()}
        onPickFolder={() => folderInputRef.current?.click()}
        onRefresh={() => void browser.loadFiles()}
        onOpenEntry={browser.openEntry}
        onDownloadEntry={browser.handleDownloadEntry}
        onStartRename={browser.startRename}
        onCopyPaths={(entries) => void browser.handleCopyPaths(entries)}
        onRequestDelete={browser.openDeleteConfirmAtPoint}
        confirmDelete={browser.confirmDelete}
        confirmPopoverRef={browser.confirmPopoverRef}
        deleting={browser.deleting}
        onCancelDelete={() => browser.setConfirmDelete(null)}
        onConfirmDelete={() => void browser.handleConfirmDelete()}
        preview={browser.preview}
        onClosePreview={() => browser.setPreview(null)}
      />
      </section>
    </div>
  );
};
