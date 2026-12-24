import type { DriveEntry } from '@colab-deck/shared';
import {
  ArrowDown,
  ArrowUp,
  FileText,
  Folder,
  HardDrive,
  Loader2,
  Settings2,
} from 'lucide-react';
import React from 'react';
import type { FileSort } from '../file-order';
import { formatBytes } from './file-utils';

export const FileTable: React.FC<{
  scrollRef: React.RefObject<HTMLDivElement | null>;
  hasRuntime: boolean;
  driveUnmounted: boolean;
  loadingInitial: boolean;
  busy: boolean;
  query: string;
  entries: DriveEntry[];
  visibleEntries: DriveEntry[];
  selectedPaths: Set<string>;
  fileSort: FileSort;
  onToggleSort: (field: FileSort['field']) => void;
  renamingEntry: DriveEntry | null;
  renameDraft: string;
  onRenameDraftChange: (val: string) => void;
  renameInputRef: React.RefObject<HTMLInputElement | null>;
  onCommitRename: () => void;
  onCancelRename: () => void;
  creatingFolder: boolean;
  newFolderDraft: string;
  onNewFolderDraftChange: (val: string) => void;
  newFolderInputRef: React.RefObject<HTMLInputElement | null>;
  onCommitCreateFolder: () => void;
  onCancelCreateFolder: () => void;
  onRowClick: (e: React.MouseEvent<HTMLTableRowElement>, entry: DriveEntry) => void;
  onRowDoubleClick: (e: React.MouseEvent<HTMLTableRowElement>, entry: DriveEntry) => void;
  onRowContextMenu: (e: React.MouseEvent<HTMLTableRowElement>, entry: DriveEntry) => void;
  onBlankClick: (e: React.MouseEvent<HTMLDivElement>) => void;
  onBlankContextMenu: (e: React.MouseEvent<HTMLDivElement>) => void;
  onMountDrive: () => void;
  onOpenDriveSetup?: () => void;
}> = ({
  scrollRef,
  hasRuntime,
  driveUnmounted,
  loadingInitial,
  busy,
  query,
  entries,
  visibleEntries,
  selectedPaths,
  fileSort,
  onToggleSort,
  renamingEntry,
  renameDraft,
  onRenameDraftChange,
  renameInputRef,
  onCommitRename,
  onCancelRename,
  creatingFolder,
  newFolderDraft,
  onNewFolderDraftChange,
  newFolderInputRef,
  onCommitCreateFolder,
  onCancelCreateFolder,
  onRowClick,
  onRowDoubleClick,
  onRowContextMenu,
  onBlankClick,
  onBlankContextMenu,
  onMountDrive,
  onOpenDriveSetup,
}) => {
  const renderSortIcon = (field: FileSort['field']) => {
    if (fileSort.field !== field) return null;
    return fileSort.direction === 'asc' ? (
      <ArrowUp className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
    ) : (
      <ArrowDown className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
    );
  };

  return (
    <div
      ref={scrollRef}
      onClick={onBlankClick}
      onContextMenu={onBlankContextMenu}
      className="min-h-0 flex-1 overflow-auto"
    >
      {!hasRuntime ? (
        <div className="flex h-full items-center justify-center p-4 text-[14.5px] text-[var(--text-muted)]">
          请先连接实例以浏览文件
        </div>
      ) : driveUnmounted ? (
        <div className="flex h-full flex-col items-center justify-center gap-3.5 p-5 text-center">
          <div className="flex items-center gap-2 text-[14.5px] text-[var(--text-secondary)]">
            <HardDrive className="h-[18px] w-[18px] text-[var(--accent-emerald)]" />
            <span>Google Drive 尚未挂载</span>
          </div>
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              disabled={busy}
              onClick={onMountDrive}
              className="glass-btn-emerald inline-flex h-[38px] items-center gap-2 rounded-full px-4 text-[14px] font-medium disabled:opacity-60"
            >
              {busy && <Loader2 className="h-4 w-4 animate-spin" />}
              立即挂载云盘
            </button>
            {onOpenDriveSetup && (
              <button
                type="button"
                onClick={onOpenDriveSetup}
                className="glass-btn inline-flex h-[38px] items-center gap-2 rounded-full px-4 text-[14px]"
              >
                <Settings2 className="h-4 w-4" />
                配置自动挂载
              </button>
            )}
          </div>
        </div>
      ) : (
        <table className="w-full table-fixed text-left text-[14px]">
          <thead className="sticky top-0 z-10 border-b border-[var(--divider)] bg-[var(--glass-elevated)] text-[13px] text-[var(--text-muted)] backdrop-blur-xl">
            <tr>
              <th className="w-[56%] py-2.5 pl-4 pr-2 font-medium">
                <button
                  type="button"
                  onClick={() => onToggleSort('name')}
                  className="inline-flex items-center gap-1.5 transition hover:text-[var(--text-primary)]"
                >
                  <span>名称</span>
                  {renderSortIcon('name')}
                </button>
              </th>
              <th className="w-[16%] px-2 py-2.5 font-medium">大小</th>
              <th className="hidden w-[28%] px-2 py-2.5 pr-4 font-medium md:table-cell">
                <button
                  type="button"
                  onClick={() => onToggleSort('modifiedAt')}
                  className="inline-flex items-center gap-1.5 transition hover:text-[var(--text-primary)]"
                >
                  <span>修改时间</span>
                  {renderSortIcon('modifiedAt')}
                </button>
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--divider)]">
            {loadingInitial ? (
              <tr>
                <td colSpan={3} className="py-12 text-center text-[14px] text-[var(--text-muted)]">
                  <Loader2 className="mx-auto mb-2 h-5 w-5 animate-spin text-[var(--accent-primary)]" />
                  正在读取目录...
                </td>
              </tr>
            ) : (
              <>
                {creatingFolder && (
                  <tr className="bg-[var(--row-selected)]">
                    <td colSpan={3} className="py-2 pl-4 pr-3">
                      <div className="flex items-center gap-2.5">
                        <Folder className="h-[18px] w-[18px] shrink-0 text-[var(--accent-amber)]" />
                        <input
                          ref={newFolderInputRef}
                          type="text"
                          value={newFolderDraft}
                          onChange={(e) => onNewFolderDraftChange(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              onCommitCreateFolder();
                            } else if (e.key === 'Escape') {
                              e.preventDefault();
                              onCancelCreateFolder();
                            }
                          }}
                          onBlur={onCommitCreateFolder}
                          className="glass-input w-full max-w-xs select-text rounded-xl px-2.5 py-1 font-mono text-[13.5px]"
                        />
                      </div>
                    </td>
                  </tr>
                )}
                {visibleEntries.map((entry) => {
                  const isSelected = selectedPaths.has(entry.path);
                  const isRenaming = renamingEntry?.path === entry.path;
                  return (
                    <tr
                      key={entry.path}
                      onClick={(e) => onRowClick(e, entry)}
                      onDoubleClick={(e) => onRowDoubleClick(e, entry)}
                      onContextMenu={(e) => onRowContextMenu(e, entry)}
                      className={`cursor-pointer select-none transition-colors ${
                        isSelected
                          ? 'bg-[var(--row-selected)] text-[var(--text-primary)]'
                          : 'hover:bg-[var(--row-hover)]'
                      }`}
                    >
                      <td className="truncate py-2.5 pl-4 pr-2">
                        {isRenaming ? (
                          <div className="flex items-center gap-2.5">
                            {entry.type === 'directory' ? (
                              <Folder className="h-[18px] w-[18px] shrink-0 text-[var(--accent-amber)]" />
                            ) : (
                              <FileText className="h-[18px] w-[18px] shrink-0 text-[var(--accent-primary)]" />
                            )}
                            <input
                              ref={renameInputRef}
                              type="text"
                              value={renameDraft}
                              onChange={(e) => onRenameDraftChange(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  onCommitRename();
                                } else if (e.key === 'Escape') {
                                  e.preventDefault();
                                  onCancelRename();
                                }
                              }}
                              onBlur={onCommitRename}
                              className="glass-input w-full max-w-sm select-text rounded-xl px-2.5 py-1 font-mono text-[13.5px]"
                            />
                          </div>
                        ) : (
                          <div className="flex items-center gap-2.5 font-medium text-[var(--text-primary)]">
                            {entry.type === 'directory' ? (
                              <Folder className="h-[18px] w-[18px] shrink-0 text-[var(--accent-amber)]" />
                            ) : (
                              <FileText className="h-[18px] w-[18px] shrink-0 text-[var(--accent-primary)]" />
                            )}
                            <span className="truncate font-mono text-[13.5px]">{entry.name}</span>
                          </div>
                        )}
                      </td>
                      <td className="px-2 py-2.5 font-mono text-[13px] text-[var(--text-secondary)]">
                        {entry.type === 'file' ? formatBytes(entry.size) : '--'}
                      </td>
                      <td className="hidden px-2 py-2.5 pr-4 font-mono text-[13px] text-[var(--text-muted)] md:table-cell">
                        {new Date(entry.modifiedAt).toLocaleString('zh-CN')}
                      </td>
                    </tr>
                  );
                })}
                {visibleEntries.length === 0 && !creatingFolder && (
                  <tr>
                    <td colSpan={3} className="py-12 text-center text-[14px] text-[var(--text-muted)]">
                      {entries.length > 0 && query.trim()
                        ? `没有匹配“${query.trim()}”的文件或目录`
                        : '当前目录为空（右键新建文件夹，或拖拽文件/文件夹到此处上传）'}
                    </td>
                  </tr>
                )}
              </>
            )}
          </tbody>
        </table>
      )}
    </div>
  );
};
