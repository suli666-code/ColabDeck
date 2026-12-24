import {
  ArrowUp,
  FolderPlus,
  FolderUp,
  HardDrive,
  RefreshCw,
  Search,
  Upload,
} from 'lucide-react';
import React from 'react';
import { GlassSegmented } from '../../ui/GlassSegmented';
import { ROOT_PATHS, type RootMode } from './file-utils';

export const FileToolbar: React.FC<{
  rootMode: RootMode;
  onSwitchRoot: (mode: RootMode) => void;
  currentPath: string;
  onNavigatePath: (path: string) => void;
  onNavigateUp: () => void;
  query: string;
  onQueryChange: (q: string) => void;
  refreshing: boolean;
  disabled: boolean;
  driveUnmounted: boolean;
  onRefresh: () => void;
  onCreateFolder: () => void;
  onPickFiles: () => void;
  onPickFolder: () => void;
}> = ({
  rootMode,
  onSwitchRoot,
  currentPath,
  onNavigatePath,
  onNavigateUp,
  query,
  onQueryChange,
  refreshing,
  disabled,
  driveUnmounted,
  onRefresh,
  onCreateFolder,
  onPickFiles,
  onPickFolder,
}) => {
  const minRoot = ROOT_PATHS[rootMode];
  const rel = currentPath.startsWith(minRoot) ? currentPath.slice(minRoot.length) : '';
  const segments = rel.split('/').filter(Boolean);

  return (
    <div className="glass-header flex h-[46px] shrink-0 items-center justify-between gap-2.5 px-3.5">
      <div className="flex min-w-0 items-center gap-2 overflow-x-auto">
        <GlassSegmented<RootMode>
          layoutId="file-root-tab"
          size="xs"
          value={rootMode}
          onChange={onSwitchRoot}
          options={[
            { value: 'workspace', label: '工作区', icon: <HardDrive className="h-3.5 w-3.5" /> },
            { value: 'ssd', label: 'SSD' },
            { value: 'drive', label: '云盘' },
          ]}
        />

        <button
          type="button"
          disabled={disabled || driveUnmounted || currentPath === minRoot}
          onClick={onNavigateUp}
          title="返回上级目录"
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[var(--text-muted)] transition hover:bg-[var(--row-hover)] hover:text-[var(--text-primary)] disabled:opacity-35"
        >
          <ArrowUp className="h-[17px] w-[17px]" />
        </button>

        {/* Glass Breadcrumb */}
        <div className="flex min-w-0 items-center gap-0.5 rounded-full border border-[var(--border-subtle)] bg-[var(--input-bg)] px-3 py-1 font-mono text-[13px] text-[var(--text-secondary)]">
          <button
            type="button"
            onClick={() => onNavigatePath(minRoot)}
            className="shrink-0 truncate transition hover:text-[var(--accent-primary)]"
          >
            {minRoot}
          </button>
          {segments.map((seg, idx) => {
            const target = `${minRoot}/${segments.slice(0, idx + 1).join('/')}`;
            return (
              <React.Fragment key={target}>
                <span className="text-[var(--text-muted)]">/</span>
                <button
                  type="button"
                  onClick={() => onNavigatePath(target)}
                  className="max-w-[160px] shrink-0 truncate transition hover:text-[var(--accent-primary)]"
                >
                  {seg}
                </button>
              </React.Fragment>
            );
          })}
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <div className="relative hidden sm:block">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--text-muted)]" />
          <input
            type="text"
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            placeholder="过滤文件..."
            className="glass-input h-9 w-36 rounded-full pl-9 pr-3 text-[13px] lg:w-44"
          />
        </div>

        <button
          type="button"
          disabled={disabled || driveUnmounted}
          onClick={onCreateFolder}
          title="新建文件夹"
          className="glass-btn flex h-9 w-9 items-center justify-center rounded-full text-[var(--text-secondary)] disabled:opacity-35"
        >
          <FolderPlus className="h-[17px] w-[17px]" />
        </button>

        <button
          type="button"
          disabled={disabled || driveUnmounted}
          onClick={onPickFiles}
          title="上传文件"
          className="glass-btn flex h-9 w-9 items-center justify-center rounded-full text-[var(--text-secondary)] disabled:opacity-35"
        >
          <Upload className="h-[17px] w-[17px]" />
        </button>

        <button
          type="button"
          disabled={disabled || driveUnmounted}
          onClick={onPickFolder}
          title="上传文件夹"
          className="glass-btn flex h-9 w-9 items-center justify-center rounded-full text-[var(--text-secondary)] disabled:opacity-35"
        >
          <FolderUp className="h-[17px] w-[17px]" />
        </button>

        <button
          type="button"
          disabled={disabled || refreshing}
          onClick={onRefresh}
          title="刷新目录"
          className="glass-btn flex h-9 w-9 items-center justify-center rounded-full text-[var(--text-secondary)] disabled:opacity-35"
        >
          <RefreshCw className={`h-[17px] w-[17px] ${refreshing ? 'animate-spin' : ''}`} />
        </button>
      </div>
    </div>
  );
};
