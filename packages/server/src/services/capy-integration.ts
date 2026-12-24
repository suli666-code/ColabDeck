import fs from 'node:fs';
import path from 'node:path';
import type { CapyIntegrationStatus, CapyMcpConfig, CapyMcpServerEntry } from '@colab-deck/shared';
import type { ServerConfig } from '../config.js';
import type { EventBus } from './event-bus.js';

export const CAPY_SERVER_KEY = 'colab-deck';
const CAPY_CONFIG_FILENAME = 'colab-deck-mcp.json';

export interface CapyIntegrationOptions {
  config: ServerConfig;
  eventBus?: EventBus;
  capyDir?: string;
  defaultExePath?: string;
  defaultBridgePath?: string;
  defaultNodeCommand?: string;
}

function parseServerEntry(raw: unknown): CapyMcpServerEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as { command?: unknown; args?: unknown; env?: unknown };
  if (typeof candidate.command !== 'string' || !Array.isArray(candidate.args)) return null;
  const args = candidate.args.filter((arg): arg is string => typeof arg === 'string');
  const env: Record<string, string> = {};
  if (candidate.env && typeof candidate.env === 'object') {
    for (const [key, value] of Object.entries(candidate.env)) {
      if (typeof value === 'string') {
        env[key] = value;
      }
    }
  }
  return { command: candidate.command, args, env };
}

export class CapyIntegrationService {
  private readonly config: ServerConfig;
  private readonly eventBus?: EventBus;
  private readonly capyDir: string;
  private readonly configPath: string;
  private defaultExePath: string;
  private defaultBridgePath: string;
  private defaultNodeCommand: string;
  private lastMcpCallAt: string | null = null;
  private lastMcpTool: string | null = null;

  constructor(options: CapyIntegrationOptions) {
    this.config = options.config;
    this.eventBus = options.eventBus;
    this.capyDir = options.capyDir ?? path.join(options.config.dataDir, 'capy');
    this.configPath = path.join(this.capyDir, CAPY_CONFIG_FILENAME);
    this.defaultExePath = options.defaultExePath ?? process.execPath;
    this.defaultBridgePath = options.defaultBridgePath ?? '';
    this.defaultNodeCommand = options.defaultNodeCommand ?? process.execPath;
  }

  setDefaults(defaults: {
    exePath?: string;
    bridgePath?: string;
    nodeCommand?: string;
  }): void {
    if (defaults.exePath) this.defaultExePath = defaults.exePath;
    if (defaults.bridgePath) this.defaultBridgePath = defaults.bridgePath;
    if (defaults.nodeCommand) this.defaultNodeCommand = defaults.nodeCommand;
  }

  recordMcpActivity(toolName: string): void {
    const timestamp = new Date().toISOString();
    this.lastMcpCallAt = timestamp;
    this.lastMcpTool = toolName;
    this.eventBus?.emit({
      type: 'capy.activity',
      timestamp,
      toolName,
    });
  }

  private buildMcpConfig(
    exePath: string,
    bridgePath: string,
    nodeCommand: string,
  ): CapyMcpConfig {
    return {
      mcpServers: {
        [CAPY_SERVER_KEY]: {
          command: nodeCommand,
          args: [bridgePath],
          env: {
            ELECTRON_RUN_AS_NODE: '1',
            COLAB_DECK_EXE_PATH: exePath,
            COLAB_DECK_DATA_DIR: this.config.dataDir,
          },
        },
      },
    };
  }

  getStatus(): CapyIntegrationStatus {
    let configured = false;
    let nodeCommand = this.defaultNodeCommand || this.defaultExePath;
    let bridgePath = this.defaultBridgePath;
    let exePath = this.defaultExePath;
    let dataDir = this.config.dataDir;
    let mcpConfig = this.buildMcpConfig(exePath, bridgePath, nodeCommand);

    if (fs.existsSync(this.configPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.configPath, 'utf8')) as {
          mcpServers?: Record<string, unknown>;
        };
        const entry = parseServerEntry(parsed?.mcpServers?.[CAPY_SERVER_KEY]);
        if (entry) {
          configured = true;
          nodeCommand = entry.command;
          bridgePath = entry.args[0] ?? bridgePath;
          exePath = entry.env.COLAB_DECK_EXE_PATH ?? exePath;
          dataDir = entry.env.COLAB_DECK_DATA_DIR ?? dataDir;
          mcpConfig = {
            mcpServers: {
              [CAPY_SERVER_KEY]: entry,
            },
          };
        }
      } catch {
        // Ignore malformed config; status reports it as not configured
      }
    }

    const commandExists = Boolean(nodeCommand) && fs.existsSync(nodeCommand);
    const bridgeExists = Boolean(bridgePath) && fs.existsSync(bridgePath);
    const exeExists = Boolean(exePath) && fs.existsSync(exePath);
    const pathValid = configured && commandExists && bridgeExists && exeExists;

    return {
      configured,
      configPath: this.configPath,
      serverKey: CAPY_SERVER_KEY,
      exePath,
      bridgePath,
      nodeCommand,
      dataDir,
      pathValid,
      mcpConfig,
      lastMcpCallAt: this.lastMcpCallAt,
      lastMcpTool: this.lastMcpTool,
    };
  }

  syncConfig(overrides?: {
    exePath?: string;
    bridgePath?: string;
    nodeCommand?: string;
  }): CapyIntegrationStatus {
    const exePath = overrides?.exePath || this.defaultExePath;
    const bridgePath = overrides?.bridgePath || this.defaultBridgePath;
    const nodeCommand = overrides?.nodeCommand || this.defaultNodeCommand || exePath;

    if (!bridgePath) {
      throw new Error('Cannot sync Capy MCP config without a valid mcp-bridge path');
    }

    fs.mkdirSync(this.capyDir, { recursive: true });
    const mcpConfig = this.buildMcpConfig(exePath, bridgePath, nodeCommand);
    const tmpPath = `${this.configPath}.tmp`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(mcpConfig, null, 2)}\n`, 'utf8');
    fs.renameSync(tmpPath, this.configPath);

    this.setDefaults({ exePath, bridgePath, nodeCommand });
    return this.getStatus();
  }
}
