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
  type: 'open' | 'diff' | 'focus' | 'notify';
  mode?: 'split-right' | 'split-bottom' | 'tab-after';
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
      const data = (await response.json()) as { message?: string };
      if (data.message) {
        message = data.message;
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
): Promise<{ latestId: number; actions: IUiAction[] }> {
  return requestJson<{ latestId: number; actions: IUiAction[] }>(
    settings,
    `lab/api/ui-action?since=${since}`
  );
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
