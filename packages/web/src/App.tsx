import React, { useCallback, useEffect, useState } from 'react';
import { ColabDeckProvider } from './api/ColabDeckContext';
import { AccountsModal } from './components/AccountsModal';
import { DriveConsentModal } from './components/DriveConsentModal';
import { FileManagerDock } from './components/FileManagerDock';
import { LaunchModal } from './components/LaunchModal';
import { LedgerModal } from './components/LedgerModal';
import { MonitorSidebar } from './components/MonitorSidebar';
import { TerminalWorkspace } from './components/TerminalWorkspace';
import { TopToolbar } from './components/TopToolbar';
import { CommandPalette } from './ui/CommandPalette';
import { GlassToastStack } from './ui/GlassToastStack';

const Workbench: React.FC = () => {
  const [showSidebar, setShowSidebar] = useState(true);
  const [showFiles, setShowFiles] = useState(true);
  const [sidebarWidth, setSidebarWidth] = useState(348);
  const [filesHeight, setFilesHeight] = useState(285);
  const [dragging, setDragging] = useState<'col' | 'row' | null>(null);

  const [accountsOpen, setAccountsOpen] = useState(false);
  const [driveSetupTargetAccountId, setDriveSetupTargetAccountId] = useState<
    string | null | undefined
  >(undefined);
  const [ledgerOpen, setLedgerOpen] = useState(false);
  const [launchOpen, setLaunchOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);

  const openDriveSetup = useCallback((accountId: string | null = null) => {
    setDriveSetupTargetAccountId(accountId);
    setAccountsOpen(true);
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  useEffect(() => {
    if (!dragging) return;

    const onMouseMove = (e: MouseEvent) => {
      if (dragging === 'col') {
        const next = Math.max(280, Math.min(520, e.clientX - 12));
        setSidebarWidth(next);
      } else if (dragging === 'row') {
        const next = Math.max(
          180,
          Math.min(window.innerHeight - 200, window.innerHeight - e.clientY - 12),
        );
        setFilesHeight(next);
      }
    };

    const onMouseUp = () => {
      setDragging(null);
    };

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    return () => {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    };
  }, [dragging]);

  return (
    <div
      className={`glass-aurora-bg relative flex h-screen w-screen flex-col overflow-hidden text-[var(--text-primary)] ${
        dragging ? 'select-none' : ''
      }`}
    >
      <TopToolbar
        showSidebar={showSidebar}
        onToggleSidebar={() => setShowSidebar((v) => !v)}
        showFiles={showFiles}
        onToggleFiles={() => setShowFiles((v) => !v)}
        onOpenAccounts={() => setAccountsOpen(true)}
        onOpenLedger={() => setLedgerOpen(true)}
        onOpenLaunch={() => setLaunchOpen(true)}
        onOpenCommandPalette={() => setPaletteOpen(true)}
      />

      {/* Floating Bento Liquid Glass Islands */}
      <main className="flex min-h-0 flex-1 overflow-hidden px-3 pb-3 pt-1">
        {showSidebar && (
          <>
            <div style={{ width: sidebarWidth }} className="h-full shrink-0 overflow-hidden">
              <MonitorSidebar />
            </div>
            <div
              onMouseDown={() => setDragging('col')}
              title="拖动调整监控栏宽度"
              className="group flex w-2.5 shrink-0 cursor-col-resize items-center justify-center"
            >
              <span
                className={`h-14 w-1 rounded-full transition-all duration-150 ${
                  dragging === 'col'
                    ? 'h-24 bg-[var(--accent-primary)] shadow-[0_0_12px_var(--accent-primary)]'
                    : 'bg-transparent group-hover:bg-[var(--border-hover)]'
                }`}
              />
            </div>
          </>
        )}

        <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
          <div className="min-h-0 flex-1 overflow-hidden">
            <TerminalWorkspace />
          </div>

          {showFiles && (
            <>
              <div
                onMouseDown={() => setDragging('row')}
                title="拖动调整文件坞高度"
                className="group flex h-2.5 shrink-0 cursor-row-resize items-center justify-center"
              >
                <span
                  className={`h-1 w-20 rounded-full transition-all duration-150 ${
                    dragging === 'row'
                      ? 'w-32 bg-[var(--accent-primary)] shadow-[0_0_12px_var(--accent-primary)]'
                      : 'bg-transparent group-hover:bg-[var(--border-hover)]'
                  }`}
                />
              </div>
              <div style={{ height: filesHeight }} className="w-full shrink-0 overflow-hidden">
                <FileManagerDock onOpenDriveSetup={openDriveSetup} />
              </div>
            </>
          )}
        </div>
      </main>

      {dragging && (
        <div
          className={`fixed inset-0 z-40 ${
            dragging === 'col' ? 'cursor-col-resize' : 'cursor-row-resize'
          }`}
        />
      )}

      <AccountsModal
        open={accountsOpen}
        onClose={() => setAccountsOpen(false)}
        initialDriveTargetAccountId={driveSetupTargetAccountId}
        onConsumeDriveTarget={() => setDriveSetupTargetAccountId(undefined)}
      />
      <LedgerModal open={ledgerOpen} onClose={() => setLedgerOpen(false)} />
      <LaunchModal open={launchOpen} onClose={() => setLaunchOpen(false)} />
      <DriveConsentModal onOpenDriveSetup={openDriveSetup} />
      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        showSidebar={showSidebar}
        showFiles={showFiles}
        onToggleSidebar={() => setShowSidebar((v) => !v)}
        onToggleFiles={() => setShowFiles((v) => !v)}
        onOpenAccounts={() => setAccountsOpen(true)}
        onOpenLedger={() => setLedgerOpen(true)}
        onOpenLaunch={() => setLaunchOpen(true)}
        onOpenDriveSetup={() => openDriveSetup(null)}
      />

      <GlassToastStack />
    </div>
  );
};

export const App: React.FC = () => (
  <ColabDeckProvider>
    <Workbench />
  </ColabDeckProvider>
);

export default App;
