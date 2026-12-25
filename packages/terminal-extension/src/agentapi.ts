// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { URLExt } from '@jupyterlab/coreutils';
import { ServerConnection } from '@jupyterlab/services';
import type { ITerminal } from '@jupyterlab/terminal';

export interface IGitInfo {
  isRepo: boolean;
  repoRoot?: string;
  branch?: string;
  added?: number;
  deleted?: number;
  changedFiles?: number;
  isWorktree?: boolean;
}

export interface ITerminalHookStatus {
  terminal: string;
  state: ITerminal.AgentState;
  summary: string;
  source: string;
  updatedAt: number;
}

export interface IServerTerminalTelemetry {
  name: string;
  cwd: string | null;
  foregroundProcess: string | null;
  hasActiveChild: boolean;
  agentKind?: 'agy' | 'claude' | 'codex' | 'gemini' | null;
  hook: ITerminalHookStatus | null;
  git: IGitInfo;
  nodeId?: string;
  nodeName?: string;
  remoteName?: string;
}

export interface IGitDiffFile {
  path: string;
  status: string;
  added: number;
  deleted: number;
  diff: string;
}

export interface IGitDiffResponse {
  isRepo: boolean;
  repoRoot?: string;
  branch?: string;
  isWorktree?: boolean;
  totalAdded?: number;
  totalDeleted?: number;
  files: IGitDiffFile[];
}

export interface IUiAction {
  id: number;
  type: 'open' | 'diff' | 'focus' | 'notify' | 'open_terminal';
  mode?: 'split-right' | 'split-bottom' | 'tab-after';
  splitMode?: 'split-right' | 'split-bottom' | 'tab';
  title?: string;
  path?: string;
  cwd?: string;
  terminal?: string | null;
  message?: string | null;
  timestamp: number;
}

export interface ICreateWorktreeResponse {
  path: string;
  branch: string;
  repoRoot: string;
}

async function requestJson<T>(
  settings: ServerConnection.ISettings,
  apiPath: string,
  init: RequestInit = {}
): Promise<T> {
  const url = URLExt.join(settings.baseUrl, apiPath);
  const response = await ServerConnection.makeRequest(url, init, settings);
  if (!response.ok) {
    let message = `Request failed (${response.status})`;
    try {
      const data = (await response.json()) as {
        error?: string;
        message?: string;
      };
      if (data.error || data.message) {
        message = data.error ?? data.message ?? message;
      }
    } catch {
      // Ignore parse errors
    }
    throw new Error(message);
  }
  return (await response.json()) as T;
}

export async function fetchTerminalTelemetry(
  settings: ServerConnection.ISettings
): Promise<Record<string, IServerTerminalTelemetry>> {
  const data = await requestJson<{
    terminals: Record<string, IServerTerminalTelemetry>;
  }>(settings, 'lab/api/terminal-status');
  return data.terminals ?? {};
}

export async function postTerminalStatus(
  settings: ServerConnection.ISettings,
  terminal: string,
  state: ITerminal.AgentState,
  summary?: string
): Promise<void> {
  await requestJson(settings, 'lab/api/terminal-status', {
    method: 'POST',
    body: JSON.stringify({ terminal, state, summary: summary ?? '' })
  });
}

export async function createGitWorktree(
  settings: ServerConnection.ISettings,
  branch: string,
  cwd?: string
): Promise<ICreateWorktreeResponse> {
  return requestJson<ICreateWorktreeResponse>(
    settings,
    'lab/api/git-worktree',
    {
      method: 'POST',
      body: JSON.stringify({ branch, cwd })
    }
  );
}

export async function removeGitWorktree(
  settings: ServerConnection.ISettings,
  wtPath: string,
  deleteBranch = false,
  force = false
): Promise<void> {
  await requestJson(settings, 'lab/api/git-worktree', {
    method: 'DELETE',
    body: JSON.stringify({ path: wtPath, deleteBranch, force })
  });
}

export async function fetchGitDiff(
  settings: ServerConnection.ISettings,
  cwd?: string
): Promise<IGitDiffResponse> {
  const query = cwd ? `?cwd=${encodeURIComponent(cwd)}` : '';
  return requestJson<IGitDiffResponse>(settings, `lab/api/git-diff${query}`);
}

export async function fetchUiActions(
  settings: ServerConnection.ISettings,
  since: number
): Promise<{ storeId?: string; latestId: number; actions: IUiAction[] }> {
  return requestJson<{
    storeId?: string;
    latestId: number;
    actions: IUiAction[];
  }>(settings, `lab/api/ui-action?since=${since}`);
}

export async function fetchSharedTerminalWorkspace(
  settings: ServerConnection.ISettings
): Promise<unknown> {
  const data = await requestJson<{ state?: unknown }>(
    settings,
    'lab/api/terminal-workspace'
  );
  return data.state ?? null;
}

export async function saveSharedTerminalWorkspace(
  settings: ServerConnection.ISettings,
  state: unknown
): Promise<void> {
  await requestJson(settings, 'lab/api/terminal-workspace', {
    method: 'PUT',
    body: JSON.stringify({ state })
  });
}

let latestSystemStats: unknown = null;
let agentEventsConnected = false;

export function getLatestSystemStats(): unknown {
  return latestSystemStats;
}

export function isAgentEventsConnected(): boolean {
  return agentEventsConnected;
}

function setAgentEventsConnected(connected: boolean): void {
  if (agentEventsConnected === connected) {
    return;
  }
  agentEventsConnected = connected;
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent('orbitterm:sse-status', { detail: { connected } })
    );
  }
}

export function publishSystemStats(stats: unknown): void {
  latestSystemStats = stats;
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent('orbitterm:system-stats', { detail: stats })
    );
  }
}

export interface IAgentEventsHandlers {
  onOpen?: (reconnected: boolean) => void;
  onTelemetry?: (terminals: Record<string, IServerTerminalTelemetry>) => void;
  onUiActionInit?: (payload: { storeId?: string; latestId: number }) => void;
  onUiAction?: (action: IUiAction) => void;
  onStats?: (stats: unknown) => void;
}

/**
 * Subscribe to `/lab/api/agent-events` using authenticated streaming `fetch`
 * (`ServerConnection.makeRequest`) so token auth works even when cookies are
 * unavailable or `appendToken` is false. Returns a cleanup function.
 */
export function connectAgentEventsStream(
  settings: ServerConnection.ISettings,
  handlers: IAgentEventsHandlers
): () => void {
  let disposed = false;
  let controller: AbortController | null = null;
  let retryTimer: number | null = null;
  let retryDelayMs = 1000;
  let everConnected = false;

  const dispatchFrame = (eventName: string, dataStr: string): void => {
    if (!dataStr) {
      return;
    }
    try {
      if (eventName === 'telemetry') {
        const parsed = JSON.parse(dataStr) as {
          terminals?: Record<string, IServerTerminalTelemetry>;
        };
        if (parsed.terminals) {
          handlers.onTelemetry?.(parsed.terminals);
        }
      } else if (eventName === 'ui_action_init') {
        const parsed = JSON.parse(dataStr) as {
          storeId?: string;
          latestId?: number;
        };
        if (typeof parsed.latestId === 'number') {
          handlers.onUiActionInit?.({
            storeId: parsed.storeId,
            latestId: parsed.latestId
          });
        }
      } else if (eventName === 'ui_action') {
        const parsed = JSON.parse(dataStr) as IUiAction;
        handlers.onUiAction?.(parsed);
      } else if (eventName === 'stats') {
        const parsed = JSON.parse(dataStr) as unknown;
        publishSystemStats(parsed);
        handlers.onStats?.(parsed);
      }
    } catch {
      // Ignore malformed SSE frames.
    }
  };

  const scheduleReconnect = (): void => {
    if (disposed || typeof window === 'undefined') {
      return;
    }
    const delay = retryDelayMs;
    retryDelayMs = Math.min(15000, retryDelayMs * 2);
    retryTimer = window.setTimeout(() => {
      retryTimer = null;
      void start();
    }, delay);
  };

  const start = async (): Promise<void> => {
    if (disposed) {
      return;
    }
    controller = new AbortController();
    const url = URLExt.join(settings.baseUrl, 'lab/api/agent-events');
    try {
      const response = await ServerConnection.makeRequest(
        url,
        {
          method: 'GET',
          headers: { Accept: 'text/event-stream' },
          signal: controller.signal
        },
        settings
      );
      if (
        response.status === 401 ||
        response.status === 403 ||
        response.status === 404
      ) {
        // Auth rejected or endpoint unavailable: stay cleanly on fallback polling.
        setAgentEventsConnected(false);
        return;
      }
      if (!response.ok || !response.body) {
        setAgentEventsConnected(false);
        scheduleReconnect();
        return;
      }

      const wasConnected = everConnected;
      everConnected = true;
      retryDelayMs = 1000;
      setAgentEventsConnected(true);
      handlers.onOpen?.(wasConnected);

      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      let currentEvent = 'message';
      let currentDataLines: string[] = [];

      while (!disposed) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        let newlineIdx = buffer.indexOf('\n');
        while (newlineIdx !== -1) {
          let line = buffer.slice(0, newlineIdx);
          buffer = buffer.slice(newlineIdx + 1);
          if (line.endsWith('\r')) {
            line = line.slice(0, -1);
          }
          if (line === '') {
            if (currentDataLines.length > 0) {
              dispatchFrame(currentEvent, currentDataLines.join('\n'));
            }
            currentEvent = 'message';
            currentDataLines = [];
          } else if (line.startsWith(':')) {
            // Comment keepalive line.
          } else if (line.startsWith('event:')) {
            currentEvent = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            const raw = line.slice(5);
            currentDataLines.push(raw.startsWith(' ') ? raw.slice(1) : raw);
          }
          newlineIdx = buffer.indexOf('\n');
        }
      }
    } catch {
      // Aborted or transient network disconnect.
    } finally {
      controller = null;
      setAgentEventsConnected(false);
    }
    if (!disposed) {
      scheduleReconnect();
    }
  };

  void start();

  return () => {
    disposed = true;
    if (retryTimer !== null && typeof window !== 'undefined') {
      window.clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (controller) {
      controller.abort();
      controller = null;
    }
    setAgentEventsConnected(false);
  };
}

export type AlertWebhookType =
  | 'auto'
  | 'feishu'
  | 'wecom'
  | 'slack'
  | 'generic';

export interface IAlertConfig {
  soundEnabled: boolean;
  tabFlashEnabled: boolean;
  notifyOnDone: boolean;
  browserNotifyEnabled: boolean;
  webhookEnabled: boolean;
  webhookUrl: string;
  webhookType: AlertWebhookType;
  webhookSecret: string;
}

export const DEFAULT_ALERT_CONFIG: IAlertConfig = {
  soundEnabled: true,
  tabFlashEnabled: true,
  notifyOnDone: true,
  browserNotifyEnabled: true,
  webhookEnabled: false,
  webhookUrl: '',
  webhookType: 'auto',
  webhookSecret: ''
};

export interface IAlertWebhookResult {
  ok: boolean;
  status?: number;
  provider?: string;
  skipped?: boolean;
  reason?: string;
  error?: string;
}

export async function fetchAlertConfig(
  settings: ServerConnection.ISettings
): Promise<IAlertConfig> {
  try {
    const data = await requestJson<Partial<IAlertConfig>>(
      settings,
      'lab/api/alert-config'
    );
    return { ...DEFAULT_ALERT_CONFIG, ...data };
  } catch {
    return { ...DEFAULT_ALERT_CONFIG };
  }
}

export async function saveAlertConfig(
  settings: ServerConnection.ISettings,
  config: IAlertConfig
): Promise<IAlertConfig> {
  const data = await requestJson<Partial<IAlertConfig>>(
    settings,
    'lab/api/alert-config',
    {
      method: 'PUT',
      body: JSON.stringify(config)
    }
  );
  return { ...DEFAULT_ALERT_CONFIG, ...data };
}

export async function sendAlertWebhook(
  settings: ServerConnection.ISettings,
  payload: {
    event: 'needs_attention' | 'done' | 'error' | 'watch' | 'notify' | 'test';
    terminal: string;
    title: string;
    summary: string;
    snippet?: string;
    overrideUrl?: string;
    overrideType?: AlertWebhookType;
    overrideSecret?: string;
  }
): Promise<IAlertWebhookResult> {
  try {
    return await requestJson<IAlertWebhookResult>(
      settings,
      'lab/api/alert-webhook',
      {
        method: 'POST',
        body: JSON.stringify(payload)
      }
    );
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

export interface IRemoteNodeInfo {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  color: string;
  hasToken: boolean;
  online: boolean;
  flavor?: string;
  transport?: 'ws-forward' | 'ws-tunnel' | 'http' | 'offline';
  latencyMs: number;
  terminalCount: number;
  stats: {
    cpuPercent?: number | null;
    memUsedGb?: number | null;
    memTotalGb?: number | null;
    gpu?: {
      name: string;
      utilPercent: number;
      vramUsedGb: number;
      vramTotalGb: number;
    } | null;
  } | null;
  error: string | null;
}

export interface IRayDiscoveredNode {
  id: string;
  name: string;
  ip: string;
  suggestedUrl: string;
  isHead: boolean;
  gpuCount: number;
}

export function parseRemoteTerminalName(
  name: string
): { nodeId: string; remoteName: string } | null {
  if (!name || !name.startsWith('n__')) {
    return null;
  }
  const rest = name.slice(3);
  const sep = rest.indexOf('__');
  if (sep <= 0 || sep + 2 >= rest.length) {
    return null;
  }
  return {
    nodeId: rest.slice(0, sep),
    remoteName: rest.slice(sep + 2)
  };
}

export async function fetchRemoteNodes(
  settings: ServerConnection.ISettings
): Promise<IRemoteNodeInfo[]> {
  const data = await requestJson<{ nodes?: IRemoteNodeInfo[] }>(
    settings,
    'lab/api/nodes'
  );
  return data.nodes ?? [];
}

export async function saveRemoteNode(
  settings: ServerConnection.ISettings,
  payload: {
    id: string;
    name: string;
    url: string;
    token: string;
    enabled?: boolean;
    color?: string;
  }
): Promise<{ ok: boolean; node?: IRemoteNodeInfo; error?: string }> {
  return requestJson(settings, 'lab/api/nodes', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}

export async function deleteRemoteNode(
  settings: ServerConnection.ISettings,
  nodeId: string
): Promise<void> {
  await requestJson(settings, `lab/api/nodes/${encodeURIComponent(nodeId)}`, {
    method: 'DELETE'
  });
}

export async function testRemoteNode(
  settings: ServerConnection.ISettings,
  payload: { id?: string; url: string; token: string }
): Promise<{
  online: boolean;
  latencyMs: number;
  terminalCount: number;
  stats: IRemoteNodeInfo['stats'];
  error: string | null;
}> {
  return requestJson(settings, 'lab/api/nodes/test', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}

export async function createRemoteNodeTerminal(
  settings: ServerConnection.ISettings,
  nodeId: string,
  cwd?: string
): Promise<{
  name: string;
  nodeId: string;
  nodeName: string;
  remoteName: string;
}> {
  return requestJson(
    settings,
    `lab/api/nodes/${encodeURIComponent(nodeId)}/terminals`,
    {
      method: 'POST',
      body: JSON.stringify(cwd ? { cwd } : {})
    }
  );
}

export interface INodeJoinInfo {
  ok: boolean;
  hostname: string;
  requestOrigin: string;
  lanOrigin: string;
  lanIp: string | null;
  bindIp?: string;
  loopbackOnly?: boolean;
  isLoopback: boolean;
  recommendedHub: string;
  token: string;
  hasToken: boolean;
  jlabCmd: string;
  bootstrapCmd: string;
}

export async function fetchNodeJoinInfo(
  settings: ServerConnection.ISettings
): Promise<INodeJoinInfo> {
  return requestJson<INodeJoinInfo>(settings, 'lab/api/nodes/join-info');
}

export async function discoverRayNodes(
  settings: ServerConnection.ISettings,
  dashboardUrl: string,
  defaultPort = 8888
): Promise<{ ok: boolean; nodes: IRayDiscoveredNode[]; error?: string }> {
  return requestJson(settings, 'lab/api/nodes/discover-ray', {
    method: 'POST',
    body: JSON.stringify({ dashboardUrl, defaultPort })
  });
}

export interface ITerminalShareInfo {
  id: string;
  token: string;
  path: string;
  terminal: string;
  mode: 'rw' | 'ro';
  label: string;
  createdAt: number;
  expiresAt: number;
  activeViewers: number;
}

export async function fetchTerminalShares(
  settings: ServerConnection.ISettings,
  terminal?: string
): Promise<ITerminalShareInfo[]> {
  const q = terminal ? `?terminal=${encodeURIComponent(terminal)}` : '';
  const data = await requestJson<{ shares?: ITerminalShareInfo[] }>(
    settings,
    `lab/api/terminal-shares${q}`
  );
  return data.shares ?? [];
}

export async function createTerminalShare(
  settings: ServerConnection.ISettings,
  payload: {
    terminal: string;
    mode: 'rw' | 'ro';
    ttlSeconds: number;
    label?: string;
  }
): Promise<{ ok: boolean; share?: ITerminalShareInfo; error?: string }> {
  return requestJson(settings, 'lab/api/terminal-shares', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}

export interface ITerminalContextResponse {
  ok: boolean;
  terminal: string;
  nodeId?: string;
  nodeName?: string;
  readOnly: boolean;
  cwd: string | null;
  foregroundProcess: string | null;
  hasActiveChild: boolean;
  agentKind: string | null;
  isInteractiveAgent: boolean;
  role?: string;
  alias?: string | null;
  parentTerminal?: string | null;
  git?: {
    branch?: string;
    dirty?: boolean;
    changedFiles?: string[];
    diffStat?: string;
  } | null;
  agentContext?: {
    agentKind?: string;
    sourcePath?: string | null;
    turns?: Array<{ role: string; text: string }>;
  } | null;
  tailLines?: string[];
  recentOutput?: string;
}

export async function fetchTerminalContext(
  settings: ServerConnection.ISettings,
  name: string,
  turns = 8,
  lines = 50
): Promise<ITerminalContextResponse> {
  return requestJson<ITerminalContextResponse>(
    settings,
    `lab/api/terminal-context/${encodeURIComponent(name)}?turns=${turns}&lines=${lines}`
  );
}

export async function createSiblingTerminal(
  settings: ServerConnection.ISettings,
  source: string,
  options?: { command?: string; alias?: string; enter?: boolean }
): Promise<{
  ok: boolean;
  terminal: string;
  source: string;
  nodeId: string;
  cwd: string | null;
}> {
  return requestJson(settings, 'lab/api/terminals/sibling', {
    method: 'POST',
    body: JSON.stringify({
      source,
      command: options?.command ?? '',
      alias: options?.alias ?? '',
      enter: options?.enter ?? true
    })
  });
}

export interface ISavedTerminalSession {
  name: string;
  cwd: string | null;
  agentKind: string | null;
  foregroundProcess: string | null;
  resumeCmd: string | null;
  trusted: boolean;
  savedAt: number;
}

export interface ISessionRestoreResponse {
  ok: boolean;
  savedAt: number;
  trustedPrefixes: string[];
  sessions: ISavedTerminalSession[];
  restorable: ISavedTerminalSession[];
}

export async function fetchSessionRestoreSnapshot(
  settings: ServerConnection.ISettings,
  capture = false
): Promise<ISessionRestoreResponse> {
  const q = capture ? '?capture=1' : '';
  return requestJson<ISessionRestoreResponse>(
    settings,
    `lab/api/session-restore${q}`
  );
}

export async function restoreSavedSessions(
  settings: ServerConnection.ISettings,
  options?: { runResume?: boolean; names?: string[] }
): Promise<{
  ok: boolean;
  restored: Array<{
    previousName: string;
    terminal: string;
    cwd: string | null;
    resumedCmd: string | null;
  }>;
}> {
  return requestJson(settings, 'lab/api/session-restore', {
    method: 'POST',
    body: JSON.stringify({
      runResume: options?.runResume ?? false,
      names: options?.names
    })
  });
}

export async function revokeTerminalShare(
  settings: ServerConnection.ISettings,
  shareId: string
): Promise<void> {
  await requestJson(
    settings,
    `lab/api/terminal-shares/${encodeURIComponent(shareId)}`,
    { method: 'DELETE' }
  );
}

export interface IHarnessStatusItem {
  id: string;
  name: string;
  description: string;
  detected: boolean;
  cliFound: boolean;
  configPath: string;
  skillPath: string;
  mcpConfigured: boolean;
  skillInstalled: boolean;
}

export interface IHarnessSetupResponse {
  ok: boolean;
  jlabCommand: string[];
  harnesses: IHarnessStatusItem[];
  configured?: Array<{
    id: string;
    name: string;
    ok: boolean;
    configPath: string;
    error?: string;
  }>;
  removed?: Array<{ id: string; ok: boolean; changed?: boolean }>;
}

export async function fetchHarnessSetupStatus(
  settings: ServerConnection.ISettings
): Promise<IHarnessSetupResponse> {
  return requestJson<IHarnessSetupResponse>(settings, 'lab/api/harness-setup');
}

export async function applyHarnessSetup(
  settings: ServerConnection.ISettings,
  options: {
    action?: 'configure' | 'uninstall';
    harnesses?: string[];
    installSkill?: boolean;
    removeSkill?: boolean;
  }
): Promise<IHarnessSetupResponse> {
  return requestJson<IHarnessSetupResponse>(settings, 'lab/api/harness-setup', {
    method: 'POST',
    body: JSON.stringify(options)
  });
}

export interface IAgentDoctorAuth {
  authenticated: boolean;
  method:
    | 'oauth'
    | 'api_key'
    | 'api_key_helper'
    | 'custom_provider'
    | 'local_session'
    | 'none'
    | string;
  account: string | null;
  organization: string | null;
  plan: string | null;
  model: string | null;
  baseUrl: string | null;
  keyPreview: string | null;
  keySource: string | null;
  details: string[];
}

export interface IAgentDoctorItem {
  id: string;
  name: string;
  cli: string;
  installed: boolean;
  cliFound: boolean;
  cliPath: string | null;
  version: string | null;
  configFound: boolean;
  configPath: string;
  status: 'ready' | 'needs_auth' | 'not_installed';
  auth: IAgentDoctorAuth;
  supportsMcp: boolean;
  mcpConfigured: boolean;
  skillInstalled: boolean;
  installCmd: string;
  loginCmd: string;
  loginCmdRemote?: string;
}

export interface IAgentDoctorProvider {
  id: string;
  name: string;
  configured: boolean;
  envVar: string;
  maskedKey: string | null;
  baseUrl: string | null;
  source: string | null;
}

export interface IAgentDoctorResponse {
  ok: boolean;
  nodeId: string;
  nodeName?: string;
  source?: string;
  error?: string;
  host: {
    user: string;
    home: string;
    hostname: string;
    os: string;
    arch: string;
  };
  summary: {
    total: number;
    installed: number;
    ready: number;
    needsAuth: number;
    missing: number;
    mcpConfigured: number;
    providersConfigured: number;
  };
  agents: IAgentDoctorItem[];
  providers: IAgentDoctorProvider[];
  checkedAt?: number;
}

export async function fetchAgentDoctor(
  settings: ServerConnection.ISettings,
  nodeId = 'local',
  forceRefresh = false,
  includeVersions = true
): Promise<IAgentDoctorResponse> {
  const params = new URLSearchParams();
  params.set('node', nodeId || 'local');
  if (forceRefresh) {
    params.set('refresh', '1');
  }
  if (!includeVersions) {
    params.set('versions', '0');
  }
  return requestJson<IAgentDoctorResponse>(
    settings,
    `lab/api/agent-doctor?${params.toString()}`
  );
}

export interface IAgentConfigureResponse {
  ok: boolean;
  nodeId?: string;
  error?: string;
  configured?: Array<{
    id: string;
    ok: boolean;
    configPath?: string;
    baseUrl?: string | null;
    model?: string | null;
    maskedKey?: string | null;
    error?: string;
  }>;
}

export async function configureAgentProviderApi(
  settings: ServerConnection.ISettings,
  payload: {
    node?: string;
    agents: string[];
    baseUrl?: string;
    apiKey?: string;
    model?: string;
    providerName?: string;
    wireApi?: string;
    clearApiKeyHelper?: boolean;
  }
): Promise<IAgentConfigureResponse> {
  return requestJson<IAgentConfigureResponse>(
    settings,
    'lab/api/agent-doctor/configure',
    {
      method: 'POST',
      body: JSON.stringify(payload)
    }
  );
}

export interface ITestEndpointResponse {
  ok: boolean;
  reachable?: boolean;
  authenticated?: boolean;
  status?: number;
  latencyMs?: number;
  probedUrl?: string | null;
  modelCount?: number;
  models?: string[];
  error?: string;
}

export async function testAgentEndpointApi(
  settings: ServerConnection.ISettings,
  payload: { baseUrl: string; apiKey?: string; protocol?: string }
): Promise<ITestEndpointResponse> {
  return requestJson<ITestEndpointResponse>(
    settings,
    'lab/api/agent-doctor/test-endpoint',
    {
      method: 'POST',
      body: JSON.stringify(payload)
    }
  );
}

export interface IAccountProfileItem {
  id: string;
  agentId: string;
  name: string;
  method?: string | null;
  account?: string | null;
  plan?: string | null;
  model?: string | null;
  baseUrl?: string | null;
  keyPreview?: string | null;
  fileCount: number;
  hasOAuth?: boolean;
  remoteSafe?: boolean;
  savedAt?: number;
}

export interface IAccountProfilesResponse {
  ok: boolean;
  profiles: IAccountProfileItem[];
  profileId?: string;
  nodeId?: string;
  writtenFiles?: string[];
  error?: string;
}

export async function fetchAccountProfiles(
  settings: ServerConnection.ISettings
): Promise<IAccountProfilesResponse> {
  return requestJson<IAccountProfilesResponse>(
    settings,
    'lab/api/agent-doctor/profiles'
  );
}

export async function mutateAccountProfile(
  settings: ServerConnection.ISettings,
  payload: {
    action: 'save' | 'activate' | 'delete';
    agentId: string;
    name: string;
    node?: string;
  }
): Promise<IAccountProfilesResponse> {
  return requestJson<IAccountProfilesResponse>(
    settings,
    'lab/api/agent-doctor/profiles',
    {
      method: 'POST',
      body: JSON.stringify(payload)
    }
  );
}

export interface IProxyPreset {
  id: string;
  name: string;
  httpProxy: string;
  httpsProxy: string;
  allProxy?: string;
  noProxy?: string;
  displayUrl: string;
  savedAt?: number;
}

export interface IDiscoveredProxyPort {
  port: number;
  label: string;
  scheme: string;
  url: string;
}

export interface IProxyInspectResponse {
  ok: boolean;
  nodeId: string;
  mode: 'proxy' | 'direct' | 'system' | string;
  env: {
    httpProxy: string;
    httpsProxy: string;
    allProxy: string;
    noProxy: string;
  };
  claude: {
    httpProxy: string;
    httpsProxy: string;
    noProxy: string;
    explicitBypass: boolean;
  };
  managed: {
    mode: string;
    httpProxy: string;
    httpsProxy: string;
    allProxy: string;
    noProxy: string;
  };
  discoveredPorts: IDiscoveredProxyPort[];
  presets: IProxyPreset[];
  hubProxy?: string;
  defaultNoProxy?: string;
  error?: string;
}

export interface IProxyProbeItem {
  name: string;
  url: string;
  status: number;
  latencyMs: number;
  reachable: boolean;
  blockedByProxy: boolean;
  verdict: 'reachable' | 'blocked' | 'error' | string;
  detail: string;
}

export interface IProxyTestResponse {
  ok: boolean;
  nodeId?: string;
  mode: string;
  proxyUrl?: string;
  anyBlockedByProxy: boolean;
  results: IProxyProbeItem[];
  error?: string;
}

export async function fetchAgentProxy(
  settings: ServerConnection.ISettings,
  nodeId = 'local'
): Promise<IProxyInspectResponse> {
  const params = new URLSearchParams();
  params.set('node', nodeId || 'local');
  return requestJson<IProxyInspectResponse>(
    settings,
    `lab/api/agent-doctor/proxy?${params.toString()}`
  );
}

export async function applyAgentProxy(
  settings: ServerConnection.ISettings,
  payload: {
    action?: 'apply' | 'save_preset' | 'delete_preset';
    node?: string;
    mode?: 'proxy' | 'direct' | 'clear';
    name?: string;
    httpProxy?: string;
    httpsProxy?: string;
    allProxy?: string;
    noProxy?: string;
    applyToShell?: boolean;
    applyToClaude?: boolean;
    savePresetName?: string;
    presetId?: string;
  }
): Promise<{
  ok: boolean;
  nodeId?: string;
  mode?: string;
  writtenFiles?: string[];
  proxy?: IProxyInspectResponse;
  presets?: IProxyPreset[];
  error?: string;
}> {
  return requestJson(settings, 'lab/api/agent-doctor/proxy', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}

export async function testAgentProxy(
  settings: ServerConnection.ISettings,
  payload: {
    node?: string;
    mode?: 'current' | 'proxy' | 'direct';
    proxyUrl?: string;
    presetId?: string;
    customBaseUrl?: string;
  }
): Promise<IProxyTestResponse> {
  return requestJson<IProxyTestResponse>(
    settings,
    'lab/api/agent-doctor/proxy/test',
    {
      method: 'POST',
      body: JSON.stringify(payload)
    }
  );
}

export async function syncLocalAgentToNode(
  settings: ServerConnection.ISettings,
  payload: { agentId: string; node: string }
): Promise<{
  ok: boolean;
  nodeId?: string;
  syncedProfile?: string;
  writtenFiles?: string[];
  strippedOAuth?: string[];
  error?: string;
}> {
  return requestJson(settings, 'lab/api/agent-doctor/sync-local', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}

export interface ILaunchProfile {
  id: string;
  name: string;
  harness: string;
  command: string;
  cwd: string;
  alias: string;
  proxyMode: 'inherit' | 'direct' | 'custom';
  proxyPresetId?: string;
  proxyUrl: string;
  env: Record<string, string>;
  nodeScope?: string;
  description?: string;
  builtin?: boolean;
  updatedAt?: number;
}

export interface IGatewayPreset {
  id: string;
  name: string;
  baseUrl: string;
  maskedKey: string;
  hasKey: boolean;
  model: string;
  providerName: string;
  agents: string[];
  clearApiKeyHelper?: boolean;
  updatedAt?: number;
}

export interface ISharedResourcesSnapshot {
  ok: boolean;
  proxies: Array<{
    id: string;
    name: string;
    displayUrl: string;
    noProxy: string;
    savedAt?: number;
  }>;
  discoveredLocalPorts: IDiscoveredProxyPort[];
  gateways: IGatewayPreset[];
  accounts: IAccountProfileItem[];
  launchProfiles: ILaunchProfile[];
}

export async function fetchSharedResources(
  settings: ServerConnection.ISettings
): Promise<ISharedResourcesSnapshot> {
  return requestJson<ISharedResourcesSnapshot>(
    settings,
    'lab/api/agent-resources'
  );
}

export async function saveGatewayPresetApi(
  settings: ServerConnection.ISettings,
  gateway: Partial<IGatewayPreset> & { apiKey?: string }
): Promise<{ ok: boolean; gateway?: IGatewayPreset; gateways: IGatewayPreset[] }> {
  return requestJson(settings, 'lab/api/agent-resources/gateways', {
    method: 'POST',
    body: JSON.stringify({ action: 'save', gateway })
  });
}

export async function deleteGatewayPresetApi(
  settings: ServerConnection.ISettings,
  id: string
): Promise<{ ok: boolean; gateways: IGatewayPreset[] }> {
  return requestJson(settings, 'lab/api/agent-resources/gateways', {
    method: 'POST',
    body: JSON.stringify({ action: 'delete', id })
  });
}

export async function applySharedResourceToNodes(
  settings: ServerConnection.ISettings,
  payload: {
    action: 'apply_proxy' | 'apply_gateway' | 'apply_account';
    nodes: string[];
    mode?: 'proxy' | 'direct' | 'clear';
    presetId?: string;
    httpProxy?: string;
    httpsProxy?: string;
    noProxy?: string;
    applyToShell?: boolean;
    applyToClaude?: boolean;
    gatewayId?: string;
    agents?: string[];
    agentId?: string;
    name?: string;
  }
): Promise<{
  ok: boolean;
  results: Array<{
    node: string;
    ok: boolean;
    error?: string;
    strippedOAuth?: string[];
  }>;
  error?: string;
}> {
  return requestJson(settings, 'lab/api/agent-resources', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}

export interface ILaunchDefaultEntry {
  command: string;
  proxyMode: 'inherit' | 'direct';
}

export interface ILaunchDefaultItem {
  id: string;
  name: string;
  defaultCli: string;
  command: string;
  proxyMode: 'inherit' | 'direct';
  customized: boolean;
}

export interface ILaunchDefaultSyncResult {
  nodeId: string;
  name: string;
  kind: 'node' | 'peer';
  status: 'synced' | 'offline' | 'denied' | 'stale' | 'error';
  method: string;
  version?: number;
  message: string;
}

export interface ILaunchDefaultsResponse {
  ok: boolean;
  hubId: string;
  version: number;
  updatedAt?: number | null;
  authority: {
    role: 'hub' | 'managed';
    managedBy: string | null;
    allowChildEdit: boolean;
    allowChildSync: boolean;
    sourceHubId: string;
    syncedAt?: number | null;
    canEdit: boolean;
    canSync: boolean;
  };
  defaults: Record<string, ILaunchDefaultEntry>;
  items: ILaunchDefaultItem[];
  lastSync: ILaunchDefaultSyncResult[];
  lastSyncAt?: number | null;
  syncResults?: ILaunchDefaultSyncResult[];
  syncedCount?: number;
  totalTargets?: number;
}

export type AgentInstallTaskStatus =
  | 'queued'
  | 'running'
  | 'installed'
  | 'skipped'
  | 'failed';

export interface IAgentInstallTask {
  key: string;
  nodeId: string;
  nodeName: string;
  agentId: string;
  agentName: string;
  installCmd: string;
  status: AgentInstallTaskStatus;
  exitCode: number | null;
  version: string | null;
  cliPath: string | null;
  logTail: string;
  durationMs: number;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface IAgentInstallJob {
  id: string;
  status: 'running' | 'done' | 'partial' | 'failed';
  createdAt: number;
  finishedAt: number | null;
  proxyMode: 'inherit' | 'direct' | 'proxy';
  proxyLabel: string;
  skipExisting: boolean;
  summary: {
    total: number;
    queued: number;
    running: number;
    installed: number;
    skipped: number;
    failed: number;
  };
  tasks: IAgentInstallTask[];
}

export async function startAgentBatchInstallApi(
  settings: ServerConnection.ISettings,
  payload: {
    nodes: string[];
    agents: string[];
    proxyMode?: 'inherit' | 'direct' | 'proxy';
    proxyPresetId?: string;
    proxyUrl?: string;
    skipExisting?: boolean;
  }
): Promise<{ ok: boolean; job: IAgentInstallJob; error?: string }> {
  return requestJson(settings, 'lab/api/agent-doctor/install', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}

export async function fetchAgentInstallJobApi(
  settings: ServerConnection.ISettings,
  jobId: string
): Promise<{ ok: boolean; job: IAgentInstallJob; error?: string }> {
  return requestJson(
    settings,
    `lab/api/agent-doctor/install?jobId=${encodeURIComponent(jobId)}`
  );
}

export async function fetchAgentInstallJobsApi(
  settings: ServerConnection.ISettings
): Promise<{
  ok: boolean;
  jobs: IAgentInstallJob[];
  catalog?: Array<{ id: string; name: string; installCmd: string }>;
}> {
  return requestJson(settings, 'lab/api/agent-doctor/install');
}

export async function fetchLaunchDefaults(
  settings: ServerConnection.ISettings
): Promise<ILaunchDefaultsResponse> {
  return requestJson<ILaunchDefaultsResponse>(
    settings,
    'lab/api/launch-defaults'
  );
}

export async function saveLaunchDefaultsApi(
  settings: ServerConnection.ISettings,
  payload: {
    defaults?: Record<string, ILaunchDefaultEntry>;
    allowChildEdit?: boolean;
    allowChildSync?: boolean;
  }
): Promise<ILaunchDefaultsResponse> {
  return requestJson<ILaunchDefaultsResponse>(
    settings,
    'lab/api/launch-defaults',
    {
      method: 'POST',
      body: JSON.stringify({ action: 'save', ...payload })
    }
  );
}

export async function resetLaunchDefaultsApi(
  settings: ServerConnection.ISettings
): Promise<ILaunchDefaultsResponse> {
  return requestJson<ILaunchDefaultsResponse>(
    settings,
    'lab/api/launch-defaults',
    {
      method: 'POST',
      body: JSON.stringify({ action: 'reset' })
    }
  );
}

export async function syncLaunchDefaultsApi(
  settings: ServerConnection.ISettings,
  payload: { nodeIds?: string[]; force?: boolean } = {}
): Promise<ILaunchDefaultsResponse> {
  return requestJson<ILaunchDefaultsResponse>(
    settings,
    'lab/api/launch-defaults',
    {
      method: 'POST',
      body: JSON.stringify({ action: 'sync', ...payload })
    }
  );
}

export async function releaseLaunchDefaultsNodeApi(
  settings: ServerConnection.ISettings,
  nodeId: string
): Promise<{ ok: boolean; nodeId: string; released: boolean; method?: string }> {
  return requestJson(settings, 'lab/api/launch-defaults', {
    method: 'POST',
    body: JSON.stringify({ action: 'release_node', nodeId })
  });
}

export async function fetchLaunchProfiles(
  settings: ServerConnection.ISettings
): Promise<ILaunchProfile[]> {
  const res = await requestJson<{ ok: boolean; profiles?: ILaunchProfile[] }>(
    settings,
    'lab/api/launch-profiles'
  );
  return res.profiles ?? [];
}

export async function saveLaunchProfileApi(
  settings: ServerConnection.ISettings,
  profile: Partial<ILaunchProfile>
): Promise<{ ok: boolean; profile?: ILaunchProfile; profiles: ILaunchProfile[] }> {
  return requestJson(settings, 'lab/api/launch-profiles', {
    method: 'POST',
    body: JSON.stringify({ action: 'save', profile })
  });
}

export async function deleteLaunchProfileApi(
  settings: ServerConnection.ISettings,
  id: string
): Promise<{ ok: boolean; profiles: ILaunchProfile[] }> {
  return requestJson(settings, 'lab/api/launch-profiles', {
    method: 'POST',
    body: JSON.stringify({ action: 'delete', id })
  });
}

export async function launchProfileOnNodeApi(
  settings: ServerConnection.ISettings,
  payload: {
    node: string;
    id?: string;
    profile?: Partial<ILaunchProfile>;
    cwd?: string;
    alias?: string;
  }
): Promise<{
  ok: boolean;
  terminal?: string;
  compiledCommand?: string;
  error?: string;
}> {
  return requestJson(settings, 'lab/api/launch-profiles', {
    method: 'POST',
    body: JSON.stringify({ action: 'launch', ...payload })
  });
}

export interface ISshDeployResult {
  ok: boolean;
  target?: string;
  nodeId?: string;
  hubUrl?: string;
  installFull?: boolean;
  pid?: string;
  logPath?: string;
  online?: boolean;
  error?: string;
  hint?: string;
}

export async function sshDeployRemoteNode(
  settings: ServerConnection.ISettings,
  payload: {
    target: string;
    port?: number;
    nodeId?: string;
    name?: string;
    hubUrl?: string;
    installFull?: boolean;
  }
): Promise<ISshDeployResult> {
  return requestJson<ISshDeployResult>(settings, 'lab/api/nodes/ssh-deploy', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}

export interface IRouterLeaseInfo {
  owner: string;
  acquiredAt: number;
  expiresAt: number;
  remainingSeconds: number;
}

export interface IRouterAgentRoute {
  address: string;
  terminal: string;
  source: 'local' | 'node' | 'stap' | 'peer';
  nodeId: string;
  nodeName: string;
  alias?: string | null;
  agentKind?: string | null;
  isAgent: boolean;
  readiness:
    | 'ready'
    | 'busy'
    | 'waiting'
    | 'leased'
    | 'readonly'
    | 'error'
    | 'offline';
  ready: boolean;
  cwd?: string | null;
  foregroundProcess?: string | null;
  gpu?: {
    name?: string;
    utilPercent?: number;
    vramUsedGb?: number;
    vramTotalGb?: number;
  } | null;
  tags: string[];
  description?: string;
  summary?: string;
  lease?: IRouterLeaseInfo | null;
  operations: string[];
}

export interface IRouterDiscoverResponse {
  ok: boolean;
  protocol: string;
  totalCount: number;
  readyCount: number;
  readyAgentsCount: number;
  readyShellsCount: number;
  agents: IRouterAgentRoute[];
}

export interface IRouterPeerInfo {
  id: string;
  kind: 'hub' | 'stap';
  name: string;
  url?: string;
  shareUrl?: string;
  hasToken: boolean;
  tags: string[];
  alias?: string | null;
  description?: string;
}

export async function fetchRouterAgents(
  settings: ServerConnection.ISettings,
  options?: { readyOnly?: boolean; isAgent?: boolean }
): Promise<IRouterDiscoverResponse> {
  const params = new URLSearchParams();
  if (options?.readyOnly) {
    params.set('ready', '1');
  }
  if (options?.isAgent) {
    params.set('isAgent', '1');
  }
  const q = params.toString();
  return requestJson<IRouterDiscoverResponse>(
    settings,
    `lab/api/router/agents${q ? `?${q}` : ''}`
  );
}

export async function fetchRouterPeers(
  settings: ServerConnection.ISettings
): Promise<IRouterPeerInfo[]> {
  const res = await requestJson<{ ok: boolean; peers: IRouterPeerInfo[] }>(
    settings,
    'lab/api/router/peers'
  );
  return res.peers ?? [];
}

export async function upsertRouterPeer(
  settings: ServerConnection.ISettings,
  payload: {
    id: string;
    kind: 'hub' | 'stap';
    url?: string;
    shareUrl?: string;
    token?: string;
    tags?: string[];
    alias?: string;
  }
): Promise<IRouterPeerInfo> {
  const res = await requestJson<{ ok: boolean; peer: IRouterPeerInfo }>(
    settings,
    'lab/api/router/peers',
    {
      method: 'POST',
      body: JSON.stringify(payload)
    }
  );
  return res.peer;
}

export async function deleteRouterPeer(
  settings: ServerConnection.ISettings,
  peerId: string
): Promise<void> {
  await requestJson(
    settings,
    `lab/api/router/peers/${encodeURIComponent(peerId)}`,
    { method: 'DELETE' }
  );
}

export interface ILocalSystemStats {
  cpuPercent?: number | null;
  memUsedGb?: number | null;
  memTotalGb?: number | null;
  gpu?: {
    name: string;
    utilPercent: number;
    vramUsedGb: number;
    vramTotalGb: number;
  } | null;
}

export async function fetchLocalSystemStats(
  settings: ServerConnection.ISettings
): Promise<ILocalSystemStats | null> {
  try {
    return await requestJson<ILocalSystemStats>(
      settings,
      'lab/api/system-stats'
    );
  } catch {
    return null;
  }
}

export interface IConnectJupyterResult {
  ok: boolean;
  nodeId: string;
  name: string;
  url: string;
  flavor: string;
  online: boolean;
  latencyMs: number;
  error?: string | null;
  terminals: Array<{ name: string; remoteName: string }>;
  kernels: Array<{ id: string; name: string; execution_state: string }>;
  kernelspecs: string[];
}

export async function connectJupyterNode(
  settings: ServerConnection.ISettings,
  payload: { url: string; token?: string; id?: string; name?: string }
): Promise<IConnectJupyterResult> {
  return requestJson<IConnectJupyterResult>(
    settings,
    'lab/api/jupyter/connect',
    {
      method: 'POST',
      body: JSON.stringify({ action: 'connect', ...payload })
    }
  );
}

export interface ICreateJupyterTerminalResult {
  ok: boolean;
  terminal: string;
  address: string;
  nodeId: string;
  remoteName?: string | null;
  flavor?: string;
  alias?: string | null;
}

export async function createJupyterTerminal(
  settings: ServerConnection.ISettings,
  payload: {
    node: string;
    cwd?: string;
    alias?: string;
    command?: string;
  }
): Promise<ICreateJupyterTerminalResult> {
  return requestJson<ICreateJupyterTerminalResult>(
    settings,
    'lab/api/jupyter/terminals',
    {
      method: 'POST',
      body: JSON.stringify({ action: 'create', ...payload })
    }
  );
}

export async function closeJupyterTerminal(
  settings: ServerConnection.ISettings,
  terminal: string
): Promise<{ ok: boolean; terminal: string; closed: boolean }> {
  return requestJson(settings, 'lab/api/jupyter/terminals', {
    method: 'POST',
    body: JSON.stringify({ action: 'close', terminal })
  });
}

export interface IRouterOperateResponse {
  ok: boolean;
  op: string;
  routedTo?: string;
  result?: Record<string, unknown>;
  error?: string;
}

export async function operateRouterRoute(
  settings: ServerConnection.ISettings,
  payload: {
    op:
      | 'inspect'
      | 'read'
      | 'exec_sibling'
      | 'approve'
      | 'interrupt'
      | 'send'
      | 'ask';
    target: string;
    command?: string;
    prompt?: string;
    alias?: string;
    lines?: number;
    turns?: number;
  }
): Promise<IRouterOperateResponse> {
  return requestJson<IRouterOperateResponse>(
    settings,
    'lab/api/router/operate',
    {
      method: 'POST',
      body: JSON.stringify(payload)
    }
  );
}
