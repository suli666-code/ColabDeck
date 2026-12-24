import type { DriveEntry } from '@colab-deck/shared';
import {
  Copy,
  Download,
  Edit3,
  Eye,
  FolderOpen,
  FolderPlus,
  FolderUp,
  RefreshCw,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import React, { useLayoutEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { FilePreviewResponse } from '../../api/client';
import { GlassModal } from '../../ui/GlassModal';
import { placeFileOverlay } from './overlay-position';
import {
  formatBytes,
  type ConfirmDeleteState,
  type ContextMenuState,
} from './file-utils';

export const FileOverlays: React.FC<{
  contextMenu: ContextMenuState | null;
  menuPos: { top: number; left: number };
  contextMenuRef: React.RefObject<HTMLDivElement | null>;
  selectedPaths: Set<string>;
  selectedEntries: DriveEntry[];
  onCloseMenu: () => void;
  onStartCreateFolder: () => void;
  onPickFiles: () => void;
  onPickFolder: () => void;
  onRefresh: () => void;
  onOpenEntry: (entry: DriveEntry) => void;
  onDownloadEntry: (entry: DriveEntry) => void;
  onStartRename: (entry: DriveEntry) => void;
  onCopyPaths: (entries: DriveEntry[]) => void;
  onRequestDelete: (entries: DriveEntry[], x: number, y: number) => void;
  confirmDelete: ConfirmDeleteState | null;
  confirmPopoverRef: React.RefObject<HTMLDivElement | null>;
  deleting: boolean;
  onCancelDelete: () => void;
  onConfirmDelete: () => void;
  preview: FilePreviewResponse | null;
  onClosePreview: () => void;
}> = ({
  contextMenu,
  menuPos,
  contextMenuRef,
  selectedPaths,
  selectedEntries,
  onCloseMenu,
  onStartCreateFolder,
  onPickFiles,
  onPickFolder,
  onRefresh,
  onOpenEntry,
  onDownloadEntry,
  onStartRename,
  onCopyPaths,
  onRequestDelete,
  confirmDelete,
  confirmPopoverRef,
  deleting,
  onCancelDelete,
  onConfirmDelete,
  preview,
  onClosePreview,
}) => {
  const [confirmPosition, setConfirmPosition] = useState({ top: 0, left: 0 });
  useLayoutEffect(() => {
    const panel = confirmPopoverRef.current;
    if (!confirmDelete || !panel) return;
    const position = () => {
      setConfirmPosition(placeFileOverlay(
        confirmDelete,
        { width: panel.offsetWidth, height: panel.offsetHeight },
        { width: window.innerWidth, height: window.innerHeight },
        true,
      ));
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(panel);
    return () => observer.disconnect();
  }, [confirmDelete, confirmPopoverRef]);

  const menuItemClass =
    'flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-[13.5px] text-[var(--text-secondary)] transition hover:bg-[var(--row-hover)] hover:text-[var(--text-primary)]';

  // Escape the file island's overflow clipping and backdrop-filter containing block.
  return createPortal(
    <>
      <AnimatePresence>
        {contextMenu && (
          <div
            key="file-context-menu"
            ref={contextMenuRef}
            style={{ top: menuPos.top, left: menuPos.left }}
            className="app-no-drag fixed z-50 max-w-[calc(100vw-16px)]"
          >
          <motion.div
            role="menu"
            initial={{ opacity: 0, scale: 0.94 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.95 }}
            transition={{ type: 'spring', stiffness: 520, damping: 34 }}
            className="glass-elevated max-h-[calc(100dvh-16px)] min-w-[200px] overflow-y-auto rounded-[20px] p-1.5"
          >
            {contextMenu.kind === 'blank' ? (
              <>
                <button type="button" role="menuitem" onClick={onStartCreateFolder} className={menuItemClass}>
                  <FolderPlus className="h-4 w-4 text-[var(--accent-amber)]" />
                  <span>新建文件夹</span>
                </button>
                <div className="my-1 border-t border-[var(--divider)]" />
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    onCloseMenu();
                    onPickFiles();
                  }}
                  className={menuItemClass}
                >
                  <Upload className="h-4 w-4" />
                  <span>上传文件</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    onCloseMenu();
                    onPickFolder();
                  }}
                  className={menuItemClass}
                >
                  <FolderUp className="h-4 w-4" />
                  <span>上传文件夹</span>
                </button>
                <div className="my-1 border-t border-[var(--divider)]" />
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    onCloseMenu();
                    onRefresh();
                  }}
                  className={menuItemClass}
                >
                  <RefreshCw className="h-4 w-4" />
                  <span>刷新</span>
                </button>
              </>
            ) : selectedPaths.size > 1 &&
              contextMenu.targetEntry &&
              selectedPaths.has(contextMenu.targetEntry.path) ? (
              <>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => onCopyPaths(selectedEntries)}
                  className={menuItemClass}
                >
                  <Copy className="h-4 w-4" />
                  <span>复制路径 ({selectedEntries.length} 项)</span>
                </button>
                <div className="my-1 border-t border-[var(--divider)]" />
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => onRequestDelete(selectedEntries, contextMenu.x, contextMenu.y)}
                  className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-[13.5px] text-[var(--accent-rose)] transition hover:bg-[var(--accent-rose-soft)]"
                >
                  <Trash2 className="h-4 w-4" />
                  <span>删除所选 ({selectedEntries.length} 项)</span>
                </button>
              </>
            ) : contextMenu.targetEntry ? (
              (() => {
                const target = contextMenu.targetEntry;
                const isDir = target.type === 'directory';
                return (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        onCloseMenu();
                        onOpenEntry(target);
                      }}
                      className={menuItemClass}
                    >
                      {isDir ? (
                        <FolderOpen className="h-4 w-4 text-[var(--accent-amber)]" />
                      ) : (
                        <Eye className="h-4 w-4 text-[var(--accent-primary)]" />
                      )}
                      <span>{isDir ? '打开' : '预览'}</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => onDownloadEntry(target)}
                      className={menuItemClass}
                    >
                      <Download className="h-4 w-4" />
                      <span>{isDir ? '打包下载 (.tar.gz)' : '下载'}</span>
                    </button>
                    <div className="my-1 border-t border-[var(--divider)]" />
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => onStartRename(target)}
                      className={menuItemClass}
                    >
                      <Edit3 className="h-4 w-4" />
                      <span>重命名</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => onCopyPaths([target])}
                      className={menuItemClass}
                    >
                      <Copy className="h-4 w-4" />
                      <span>复制路径</span>
                    </button>
                    <div className="my-1 border-t border-[var(--divider)]" />
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => onRequestDelete([target], contextMenu.x, contextMenu.y)}
                      className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-[13.5px] text-[var(--accent-rose)] transition hover:bg-[var(--accent-rose-soft)]"
                    >
                      <Trash2 className="h-4 w-4" />
                      <span>删除</span>
                    </button>
                  </>
                );
              })()
            ) : null}
          </motion.div>
          </div>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {confirmDelete && (
          <div
            key="delete-confirm-popover"
            ref={confirmPopoverRef}
            style={confirmPosition}
            className="app-no-drag fixed z-50 w-[260px] max-w-[calc(100vw-16px)]"
          >
          <motion.div
            role="dialog"
            aria-label="确认删除"
            initial={{ opacity: 0, scale: 0.94 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.95 }}
            transition={{ type: 'spring', stiffness: 480, damping: 32 }}
            className="glass-elevated max-h-[calc(100dvh-16px)] overflow-y-auto rounded-[20px] p-4"
          >
            <p className="truncate text-[14px] font-semibold text-[var(--text-primary)]">
              {confirmDelete.entries.length === 1
                ? `确认删除“${confirmDelete.entries[0].name}”？`
                : `确认删除所选 ${confirmDelete.entries.length} 项？`}
            </p>
            {confirmDelete.entries.some((item) => item.type === 'directory') && (
              <p className="mt-1 text-[12.5px] text-[var(--text-muted)]">
                文件夹将递归删除其全部内容
              </p>
            )}
            <div className="mt-3 flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={deleting}
                onClick={onCancelDelete}
                className="glass-btn rounded-full px-3.5 py-1.5 text-[13px] disabled:opacity-50"
              >
                取消
              </button>
              <button
                type="button"
                disabled={deleting}
                onClick={onConfirmDelete}
                className="rounded-full bg-[var(--accent-rose)] px-3.5 py-1.5 text-[13px] font-semibold text-white transition hover:brightness-110 disabled:opacity-60"
              >
                {deleting ? '删除中...' : '确认删除'}
              </button>
            </div>
          </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* Read-only File Preview GlassModal */}
      <GlassModal open={Boolean(preview)} onClose={onClosePreview} maxWidthClass="max-w-3xl">
        {preview && (
          <>
            <div className="glass-header flex items-center justify-between px-6 py-4 text-[14.5px]">
              <span className="truncate font-mono font-semibold text-[var(--text-primary)]">
                {preview.path}{' '}
                <span className="font-normal text-[var(--text-muted)]">
                  ({formatBytes(preview.size)})
                </span>
              </span>
              <button
                type="button"
                onClick={onClosePreview}
                className="flex h-9 w-9 items-center justify-center rounded-full text-[var(--text-muted)] transition hover:bg-[var(--row-hover)] hover:text-[var(--text-primary)]"
              >
                <X className="h-[18px] w-[18px]" />
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-auto bg-[var(--input-bg)] p-6">
              {preview.isImage && preview.base64 ? (
                <img
                  src={`data:${preview.mimeType};base64,${preview.base64}`}
                  alt={preview.path}
                  className="mx-auto max-h-[68vh] rounded-2xl border border-[var(--border-subtle)]"
                />
              ) : preview.isText ? (
                <pre className="whitespace-pre-wrap font-mono text-[13.5px] leading-relaxed text-[var(--text-primary)]">
                  {preview.textContent}
                </pre>
              ) : (
                <div className="py-12 text-center text-[14.5px] text-[var(--text-muted)]">
                  二进制文件 ({preview.mimeType}) 不支持文本预览，请直接下载查看。
                </div>
              )}
            </div>
          </>
        )}
      </GlassModal>
    </>,
    document.body,
  );
};
