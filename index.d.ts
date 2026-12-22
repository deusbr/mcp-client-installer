export type ClientFormat = 'json' | 'toml';

export type KnownClientId =
  | 'claude-desktop'
  | 'claude-code'
  | 'cursor'
  | 'codex'
  | 'gemini-cli'
  | 'antigravity'
  | 'vscode'
  | 'custom';

export interface McpServerDefinition {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  [key: string]: unknown;
}

export interface McpClientDescriptor {
  id: KnownClientId | string;
  name: string;
  format: ClientFormat;
  rootKey?: string;
  path?: string;
  requiresFile?: boolean;
}

export interface StateRecord {
  clientId?: string;
  serverName: string;
  path: string;
  format: ClientFormat;
  rootKey?: string;
  installedHash: string;
  previous?: unknown;
  installedAt: string;
}

export interface StateStore {
  get: () => Record<string, StateRecord>;
  set: (next: Record<string, StateRecord>) => void;
}

export interface ClientInstallerOptions {
  serverName: string;
  definition: McpServerDefinition;
  stateStore?: StateStore;
  clients?: McpClientDescriptor[];
}

export interface ClientStatus {
  id: string;
  name: string;
  format: ClientFormat;
  rootKey?: string;
  path: string;
  requiresFile: boolean;
  exists: boolean;
  installed: boolean;
  installedPath: string;
  installedServers?: Array<{ serverName: string; path: string }>;
}

export interface InstallInput {
  clientId: KnownClientId | string;
  configFile?: string;
  rootKey?: string;
  serverName?: string;
  definition?: McpServerDefinition;
}

export interface InstallResult {
  installed: true;
  clientId: string;
  path: string;
  serverName: string;
  restartRequired: true;
}

export interface VerifyInput {
  clientId: KnownClientId | string;
  configFile?: string;
  serverName?: string;
}

export interface VerifyResult {
  clientId: string;
  tracked: boolean;
  installed: boolean;
  drifted: boolean;
  exists: boolean;
  path: string;
  serverName: string;
  error?: string;
}

export interface RemoveInput {
  clientId: KnownClientId | string;
  configFile?: string;
  serverName?: string;
}

export interface RemoveResult {
  removed: true;
  clientId: string;
  path: string;
  serverName: string;
  restartRequired: true;
}

export class ClientInstaller {
  serverName: string;
  definition: McpServerDefinition;
  stateStore: StateStore;
  clients: McpClientDescriptor[];

  constructor(options: ClientInstallerOptions);
  status(target?: { clientId: KnownClientId | string; configFile: string }): ClientStatus[];
  locate(input: { clientId: string; configFile?: string; rootKey?: string }): McpClientDescriptor & { path: string };
  install(input: InstallInput): Promise<InstallResult>;
  verify(input: VerifyInput): VerifyResult;
  remove(input: RemoveInput): Promise<RemoveResult>;
}

export function knownClients(
  home?: string,
  appdata?: string | null,
  platform?: NodeJS.Platform
): McpClientDescriptor[];

export function createFileStateStore(filePath: string): StateStore;
export function hashValue(value: unknown): string;
export function atomicWrite(filename: string, content: string): void;
export function readConfigSafe(filename: string): string;
export function tomlSections(text: string, serverName: string): Array<[number, number]>;
export function getTomlSection(text: string, serverName: string): string;
export function replaceTomlSection(text: string, serverName: string, entry?: string): string;
export function normalizeTomlSection(section: string): string;
export function assertSafeKey(key: unknown, label?: string): string;
