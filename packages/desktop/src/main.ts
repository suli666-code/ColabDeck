import fs from 'node:fs';
import path from 'node:path';
import { app, BrowserWindow, Menu, Notification, shell, Tray, nativeImage } from 'electron';
import { DESKTOP_THEME_CHROME, type ThemeId } from '@colab-deck/shared';
import { buildServerApp, type ColabDeckApp } from '@colab-deck/server/app';
import { loadConfig } from '@colab-deck/server/config';
import {
  clearDaemonDiscoveryFile,
  writeDaemonDiscoveryFile,
} from '@colab-deck/server/daemon-discovery';

if (process.env.COLAB_DECK_DATA_DIR) {
  app.setPath('userData', path.join(process.env.COLAB_DECK_DATA_DIR, 'electron-userdata'));
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
  process.exit(0);
}

process.on('uncaughtException', (err) => {
  console.error('[ColabDeck] Uncaught main process exception:', err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[ColabDeck] Unhandled main process rejection:', reason);
});

app.setAppUserModelId('com.colabdeck.desktop');

const startHidden = process.argv.includes('--hidden');
let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let serverApp: ColabDeckApp | null = null;
let baseUrl = '';
let isQuitting = false;
let currentTheme: ThemeId = 'dark';

function resolveDesktopAssets() {
  const isPackaged = app.isPackaged;
  const resourcesDir = isPackaged
    ? process.resourcesPath
    : path.resolve(__dirname, '..');

  const webDistDir = isPackaged
    ? path.join(resourcesDir, 'web-dist')
    : path.resolve(__dirname, '..', '..', 'web', 'dist');

  const bridgePath = isPackaged
    ? path.join(resourcesDir, 'mcp-bridge.cjs')
    : path.resolve(__dirname, 'mcp-bridge.cjs');

  const trayIconPath = path.join(resourcesDir, 'assets', 'tray.png');
  const windowIconPath = path.join(resourcesDir, 'assets', 'icon.ico');

  return { isPackaged, webDistDir, bridgePath, trayIconPath, windowIconPath };
}

function focusMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow(true);
    return;
  }
  if (!mainWindow.isVisible()) {
    mainWindow.show();
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.focus();
}

function showDesktopNotification(title: string, body: string, iconPath?: string) {
  if (!Notification.isSupported()) return;
  try {
    const notice = new Notification({
      title,
      body,
      icon: iconPath && fs.existsSync(iconPath) ? iconPath : undefined,
    });
    notice.on('click', () => {
      focusMainWindow();
    });
    notice.show();
  } catch {
    // Ignore notification errors in headless/restricted sessions
  }
}

function createMainWindow(showImmediately: boolean) {
  const { windowIconPath } = resolveDesktopAssets();
  const isWin = process.platform === 'win32';
  const chrome = DESKTOP_THEME_CHROME[currentTheme] ?? DESKTOP_THEME_CHROME.dark;
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1080,
    minHeight: 700,
    show: showImmediately,
    title: 'ColabDeck 工作台',
    autoHideMenuBar: true,
    backgroundColor: chrome.backgroundColor,
    ...(isWin
      ? {
          titleBarStyle: 'hidden' as const,
          titleBarOverlay: {
            color: '#00000000',
            symbolColor: chrome.symbolColor,
            height: 52,
          },
        }
      : {}),
    icon: fs.existsSync(windowIconPath) ? windowIconPath : undefined,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault();
      mainWindow?.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (e, url) => {
    if (baseUrl && url.startsWith(baseUrl)) {
      return;
    }
    e.preventDefault();
    if (url.startsWith('http://') || url.startsWith('https://')) {
      void shell.openExternal(url);
    }
  });

  if (baseUrl) {
    void mainWindow.loadURL(baseUrl);
  }
}

function createTray(trayIconPath: string, windowIconPath: string) {
  try {
    const preferredPath =
      process.platform === 'win32' && fs.existsSync(windowIconPath)
        ? windowIconPath
        : trayIconPath;
    const iconImg = fs.existsSync(preferredPath)
      ? nativeImage.createFromPath(preferredPath)
      : nativeImage.createEmpty();
    tray = new Tray(iconImg);
    tray.setToolTip('ColabDeck · Colab GPU 算力与 Codex 训练工作台');

    const rebuildMenu = () => {
      const menu = Menu.buildFromTemplate([
        {
          label: '打开 ColabDeck 工作台',
          click: () => focusMainWindow(),
        },
        {
          label: '重新校准本机 Codex MCP 与 Skill',
          click: () => {
            if (!serverApp) return;
            try {
              const { bridgePath } = resolveDesktopAssets();
              const status = serverApp.codexIntegration.syncConfig({
                exePath: process.execPath,
                bridgePath,
                nodeCommand: process.execPath,
              });
              showDesktopNotification(
                'ColabDeck · Codex 已校准',
                status.pathValid
                  ? '已更新 ~/.codex/config.toml 与 colab-deck Skill'
                  : '已写入配置，请确认路径是否有效',
                windowIconPath,
              );
            } catch (err) {
              showDesktopNotification(
                'ColabDeck · Codex 校准失败',
                err instanceof Error ? err.message : String(err),
                windowIconPath,
              );
            }
          },
        },
        { type: 'separator' },
        {
          label: '重新生成 Capy MCP 导入配置',
          click: () => {
            if (!serverApp) return;
            try {
              const { bridgePath } = resolveDesktopAssets();
              const status = serverApp.capyIntegration.syncConfig({
                exePath: process.execPath,
                bridgePath,
                nodeCommand: process.execPath,
              });
              showDesktopNotification(
                'ColabDeck · Capy 配置已生成',
                status.pathValid
                  ? `已写入 ${status.configPath}，可在 Capy 设置 → MCP 与插件 中导入`
                  : '已写入配置，请确认路径是否有效',
                windowIconPath,
              );
            } catch (err) {
              showDesktopNotification(
                'ColabDeck · Capy 配置生成失败',
                err instanceof Error ? err.message : String(err),
                windowIconPath,
              );
            }
          },
        },
        { type: 'separator' },
        {
          label: '彻底退出（停止后台守护服务）',
          click: () => {
            void quitCompletely();
          },
        },
      ]);
      tray?.setContextMenu(menu);
    };

    rebuildMenu();
    tray.on('click', () => focusMainWindow());
    tray.on('double-click', () => focusMainWindow());
  } catch (err) {
    console.warn('[ColabDeck] Tray initialization skipped:', err);
  }
}

async function listenWithFallback(appInstance: ColabDeckApp, host: string, preferredPort: number) {
  try {
    await appInstance.fastify.listen({ host, port: preferredPort });
  } catch {
    await appInstance.fastify.listen({ host, port: 0 });
  }
  const addr = appInstance.fastify.server.address();
  const actualPort = addr && typeof addr === 'object' ? addr.port : preferredPort;
  return `http://${host}:${actualPort}`;
}

async function quitCompletely() {
  if (isQuitting) return;
  isQuitting = true;
  if (serverApp) {
    clearDaemonDiscoveryFile(serverApp.config.dataDir, process.pid);
    await serverApp.close().catch(() => undefined);
    serverApp = null;
  }
  if (tray) {
    tray.destroy();
    tray = null;
  }
  app.quit();
}

app.on('second-instance', () => {
  focusMainWindow();
});

app.on('window-all-closed', () => {
  // Keep background daemon and tray alive on Windows when window is hidden/closed
});

app.on('before-quit', () => {
  isQuitting = true;
});

app.whenReady().then(async () => {
  const { isPackaged, webDistDir, bridgePath, trayIconPath, windowIconPath } =
    resolveDesktopAssets();
  const config = loadConfig();

  serverApp = await buildServerApp({
    configOverrides: {
      dataDir: config.dataDir,
      dbPath: config.dbPath,
      masterKeyPath: config.masterKeyPath,
    },
    webDistDir,
    codexDefaults: {
      exePath: process.execPath,
      bridgePath,
      nodeCommand: process.execPath,
    },
    capyDefaults: {
      exePath: process.execPath,
      bridgePath,
      nodeCommand: process.execPath,
    },
    desktopHooks: {
      isFramelessWindow: process.platform === 'win32',
      onOpenExternal: (url) => {
        void shell.openExternal(url);
      },
      onFocusWindow: () => {
        focusMainWindow();
      },
      onThemeChanged: (theme) => {
        currentTheme = theme;
        const chrome = DESKTOP_THEME_CHROME[theme] ?? DESKTOP_THEME_CHROME.dark;
        if (mainWindow && !mainWindow.isDestroyed() && process.platform === 'win32') {
          mainWindow.setBackgroundColor(chrome.backgroundColor);
          mainWindow.setTitleBarOverlay({
            color: '#00000000',
            symbolColor: chrome.symbolColor,
            height: 52,
          });
        }
      },
    },
  });

  baseUrl = await listenWithFallback(serverApp, serverApp.config.host, serverApp.config.port);
  const parsedUrl = new URL(baseUrl);

  writeDaemonDiscoveryFile(serverApp.config.dataDir, {
    app: 'colab-deck',
    pid: process.pid,
    host: serverApp.config.host,
    port: Number(parsedUrl.port),
    url: baseUrl,
    exePath: process.execPath,
    startedAt: new Date().toISOString(),
  });

  if (isPackaged && fs.existsSync(bridgePath)) {
    try {
      serverApp.codexIntegration.syncConfig({
        exePath: process.execPath,
        bridgePath,
        nodeCommand: process.execPath,
      });
    } catch (err) {
      console.error('[ColabDeck] Failed to auto-sync Codex integration:', err);
    }
    try {
      serverApp.capyIntegration.syncConfig({
        exePath: process.execPath,
        bridgePath,
        nodeCommand: process.execPath,
      });
    } catch (err) {
      console.error('[ColabDeck] Failed to auto-sync Capy integration:', err);
    }
  }

  serverApp.eventBus.subscribe((ev) => {
    if (ev.type === 'training.alert') {
      showDesktopNotification(ev.title, ev.message, windowIconPath);
    } else if (ev.type === 'runtime.preempted') {
      showDesktopNotification(
        `ColabDeck 算力实例中断 (${ev.notice.accelerator})`,
        ev.notice.reason,
        windowIconPath,
      );
    } else if (ev.type === 'drive.auth_required') {
      if (!mainWindow || !mainWindow.isVisible()) {
        const body = ev.fallbackFromRclone
          ? `自动挂载已降级（${ev.fallbackReason || '请查看工作台'}）。已自动打开授权页，点击“允许”后将自动完成挂载。`
          : '已尝试打开授权页面，点击“允许”后将自动完成挂载（也可在界面点击完成）。';
        showDesktopNotification('ColabDeck · 需要 Google Drive 挂载授权', body, windowIconPath);
      }
    }
  });

  createTray(trayIconPath, windowIconPath);
  createMainWindow(!startHidden);

  process.on('SIGINT', () => {
    void quitCompletely();
  });
  process.on('SIGTERM', () => {
    void quitCompletely();
  });
}).catch((err) => {
  console.error('[ColabDeck] Fatal desktop startup error:', err);
  if (serverApp) {
    clearDaemonDiscoveryFile(serverApp.config.dataDir, process.pid);
  }
  app.quit();
  process.exit(1);
});
