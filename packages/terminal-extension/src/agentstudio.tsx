// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import type { ServerConnection } from '@jupyterlab/services';
import type { ITranslator, TranslationBundle } from '@jupyterlab/translation';
import { nullTranslator } from '@jupyterlab/translation';
import { LabIcon, ReactWidget, refreshIcon } from '@jupyterlab/ui-components';
import type { Message } from '@lumino/messaging';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  IAccountProfileItem,
  IAgentDoctorResponse,
  IAgentInstallJob,
  IGatewayPreset,
  ILaunchDefaultEntry,
  ILaunchDefaultsResponse,
  ILaunchProfile,
  IProxyInspectResponse,
  IProxyTestResponse,
  IRemoteNodeInfo,
  ISharedResourcesSnapshot
} from './agentapi';
import {
  applyAgentProxy,
  applyHarnessSetup,
  applySharedResourceToNodes,
  deleteGatewayPresetApi,
  deleteLaunchProfileApi,
  fetchAgentDoctor,
  fetchAgentInstallJobApi,
  fetchAgentInstallJobsApi,
  fetchAgentProxy,
  fetchHarnessSetupStatus,
  fetchLaunchDefaults,
  fetchRemoteNodes,
  fetchSharedResources,
  launchProfileOnNodeApi,
  mutateAccountProfile,
  releaseLaunchDefaultsNodeApi,
  resetLaunchDefaultsApi,
  saveGatewayPresetApi,
  saveLaunchDefaultsApi,
  saveLaunchProfileApi,
  startAgentBatchInstallApi,
  syncLaunchDefaultsApi,
  syncLocalAgentToNode,
  testAgentEndpointApi,
  testAgentProxy
} from './agentapi';
import { ProgramIconCapsule, resolveProgramIconKind } from './programicons';
import {
  compileHarnessDefaultCommand,
  invalidateNodeHarnessesCache,
  publishLaunchDefaults
} from './topologyshared';

const AGENT_STUDIO_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" class="jp-icon3">
  <circle cx="8.5" cy="11.5" r="3.5"/>
  <path d="M12 11.5h8.5M17.5 11.5v3M20 11.5v2"/>
  <path d="M5 19.5c1.5-2.1 4.2-3 7-3s5.5.9 7 3" opacity="0.55"/>
</svg>`;

export const orbitAgentStudioIcon = new LabIcon({
  name: 'orbitterm:agent-studio',
  svgstr: AGENT_STUDIO_ICON_SVG
});

export type AgentStudioTab =
  | 'overview'
  | 'batch'
  | 'defaults'
  | 'harnesses'
  | 'proxy'
  | 'providers'
  | 'accounts'
  | 'launches';

type StudioSection =
  | 'overview'
  | 'batch'
  | 'defaults'
  | 'proxies'
  | 'gateways'
  | 'accounts'
  | 'launches'
  | 'machine';

export interface IAgentStudioActions {
  onLaunchCommand: (nodeId: string, command: string) => Promise<void>;
  onOpenTerminal?: (name: string) => void;
}

const CONFIGURABLE_AGENTS = [
  'claude',
  'codex',
  'opencode',
  'gemini',
  'aider'
] as const;

const LAUNCH_HARNESS_OPTIONS = [
  'claude',
  'codex',
  'agy',
  'gemini',
  'opencode',
  'cursor',
  'aider',
  'copilot',
  'shell'
] as const;

const SYNCABLE_AGENTS = new Set([
  'claude',
  'codex',
  'gemini',
  'opencode',
  'copilot',
  'aider'
]);

const GATEWAY_TEMPLATES: ReadonlyArray<{
  id: string;
  name: string;
  baseUrl: string;
  providerName: string;
}> = [
  {
    id: 'openrouter',
    name: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    providerName: 'openrouter'
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    providerName: 'deepseek'
  },
  {
    id: 'siliconflow',
    name: 'SiliconFlow',
    baseUrl: 'https://api.siliconflow.cn/v1',
    providerName: 'siliconflow'
  },
  {
    id: 'oneapi',
    name: 'OneAPI',
    baseUrl: 'http://127.0.0.1:3000/v1',
    providerName: 'oneapi'
  },
  {
    id: 'ollama',
    name: 'Ollama',
    baseUrl: 'http://127.0.0.1:11434/v1',
    providerName: 'ollama'
  },
  {
    id: 'vllm',
    name: 'vLLM',
    baseUrl: 'http://127.0.0.1:8000/v1',
    providerName: 'vllm'
  }
];

function getProfileAgents(
  trans: TranslationBundle
): ReadonlyArray<{ id: string; label: string }> {
  return [
    { id: 'claude', label: trans.__('Claude Code') },
    { id: 'codex', label: trans.__('OpenAI Codex') },
    { id: 'gemini', label: trans.__('Gemini CLI') },
    { id: 'opencode', label: trans.__('OpenCode') },
    { id: 'copilot', label: trans.__('GitHub Copilot') },
    { id: 'aider', label: trans.__('Aider') }
  ];
}

function describeHarnessAccountOnHost(
  harness: string,
  doctor: IAgentDoctorResponse | null | undefined,
  hostName: string,
  isRemote: boolean,
  trans: TranslationBundle
): { tone: 'ok' | 'warn' | 'muted'; text: string } {
  const hid = (harness || 'shell').toLowerCase();
  if (hid === 'shell') {
    return {
      tone: 'muted',
      text: trans.__('Plain shell · no AI account used')
    };
  }
  if (!doctor) {
    return {
      tone: 'muted',
      text: trans.__('Checking account on %1…', hostName)
    };
  }
  const agent = doctor.agents.find(a => a.id === hid);
  if (!agent || !agent.installed) {
    return {
      tone: 'warn',
      text: isRemote
        ? trans.__(
            'Not installed on %1 · your Mac account is never used',
            hostName
          )
        : trans.__('Not installed on %1', hostName)
    };
  }
  if (agent.auth.authenticated) {
    const auth = agent.auth;
    let identity: string;
    if (auth.baseUrl) {
      identity =
        auth.method === 'api_key_helper'
          ? trans.__('Gateway %1 (key helper)', auth.baseUrl)
          : trans.__('Gateway %1', auth.baseUrl);
    } else if (auth.account) {
      identity =
        auth.method === 'oauth' || auth.method === 'local_session'
          ? trans.__('%1 (local OAuth)', auth.account)
          : auth.account;
    } else if (auth.keyPreview) {
      identity = trans.__('API key %1', auth.keyPreview);
    } else {
      identity = auth.method || trans.__('Signed in');
    }
    return {
      tone: 'ok',
      text: trans.__('Uses %1 account: %2', hostName, identity)
    };
  }
  return {
    tone: 'warn',
    text: isRemote
      ? trans.__(
          'Not signed in on %1 · your Mac account is never used',
          hostName
        )
      : trans.__('Not signed in on %1', hostName)
  };
}

const BATCH_AGENT_CATALOG: ReadonlyArray<{ id: string; name: string }> = [
  { id: 'claude', name: 'Claude Code' },
  { id: 'codex', name: 'OpenAI Codex' },
  { id: 'agy', name: 'Antigravity (agy)' },
  { id: 'gemini', name: 'Gemini CLI' },
  { id: 'cursor', name: 'Cursor' },
  { id: 'opencode', name: 'OpenCode' },
  { id: 'aider', name: 'Aider' },
  { id: 'copilot', name: 'GitHub Copilot' }
];

function tabToSection(tab?: AgentStudioTab): StudioSection {
  switch (tab) {
    case 'overview':
      return 'overview';
    case 'batch':
      return 'batch';
    case 'defaults':
      return 'defaults';
    case 'proxy':
      return 'proxies';
    case 'providers':
      return 'gateways';
    case 'accounts':
      return 'accounts';
    case 'launches':
      return 'launches';
    case 'harnesses':
      return 'machine';
    case undefined:
      return 'overview';
  }
}

interface IAgentStudioPanelProps {
  serverSettings: ServerConnection.ISettings;
  actions: IAgentStudioActions;
  trans: TranslationBundle;
  focusNodeId: string;
  focusTab: AgentStudioTab;
  focusNonce: number;
}

function AgentStudioPanel(props: IAgentStudioPanelProps): React.ReactElement {
  const { serverSettings, actions, trans, focusNodeId, focusTab, focusNonce } =
    props;

  const [section, setSection] = useState<StudioSection>(() =>
    tabToSection(focusTab)
  );
  const [selectedMachineId, setSelectedMachineId] = useState<string>(
    focusNodeId || 'local'
  );
  // Active deployment target host used across Library pages (single calm selector!)
  const [targetHost, setTargetHost] = useState<string>(
    focusNodeId || 'local'
  );

  const [nodes, setNodes] = useState<IRemoteNodeInfo[]>([]);
  const [shared, setShared] = useState<ISharedResourcesSnapshot | null>(null);
  const [localDoctor, setLocalDoctor] = useState<IAgentDoctorResponse | null>(
    null
  );
  const [doctorByHost, setDoctorByHost] = useState<
    Record<string, IAgentDoctorResponse>
  >({});
  const [machineDoctor, setMachineDoctor] =
    useState<IAgentDoctorResponse | null>(null);
  const [machineProxy, setMachineProxy] =
    useState<IProxyInspectResponse | null>(null);
  const [proxyTest, setProxyTest] = useState<IProxyTestResponse | null>(null);
  const [mcpCmd, setMcpCmd] = useState<string>('');
  const [selectedMcp, setSelectedMcp] = useState<Set<string>>(new Set());

  const [loadingMachine, setLoadingMachine] = useState<boolean>(false);
  const machineLoadSeqRef = React.useRef<number>(0);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [statusBanner, setStatusBanner] = useState<{
    kind: 'info' | 'ok' | 'error';
    text: string;
  } | null>(null);

  // Progressive disclosure toggles (keeps every page calm & uncluttered!)
  const [showAddProxy, setShowAddProxy] = useState<boolean>(false);
  const [showAddGateway, setShowAddGateway] = useState<boolean>(false);
  const [showAddAccount, setShowAddAccount] = useState<boolean>(false);
  const [confirmDeleteAccountId, setConfirmDeleteAccountId] = useState<
    string | null
  >(null);
  const [showAddPreset, setShowAddPreset] = useState<boolean>(false);
  const [showUninstalled, setShowUninstalled] = useState<boolean>(false);
  const [showMcpPanel, setShowMcpPanel] = useState<boolean>(false);

  // Machine Settings dropdown selections
  const [pickProxyId, setPickProxyId] = useState<string>('__direct__');
  const [pickGatewayId, setPickGatewayId] = useState<string>('');
  const [pickAccountId, setPickAccountId] = useState<string>('');

  // Form states
  const [newProxyName, setNewProxyName] = useState<string>('');
  const [newProxyUrl, setNewProxyUrl] = useState<string>('');
  const [newProxyNoProxy, setNewProxyNoProxy] = useState<string>('');

  const [gwEditId, setGwEditId] = useState<string>('');
  const [gwName, setGwName] = useState<string>('');
  const [gwBaseUrl, setGwBaseUrl] = useState<string>('');
  const [gwApiKey, setGwApiKey] = useState<string>('');
  const [gwModel, setGwModel] = useState<string>('');
  const [gwProviderName, setGwProviderName] = useState<string>('oneapi');
  const [gwTargets, setGwTargets] = useState<Set<string>>(
    () => new Set(['claude', 'codex'])
  );
  const [gwClearHelper, setGwClearHelper] = useState<boolean>(false);
  const [gwModels, setGwModels] = useState<string[]>([]);

  const [profSaveAgent, setProfSaveAgent] = useState<string>('claude');
  const [profSaveName, setProfSaveName] = useState<string>('');

  const [lpEditId, setLpEditId] = useState<string>('');
  const [lpName, setLpName] = useState<string>('');
  const [lpHarness, setLpHarness] = useState<string>('claude');
  const [lpCommand, setLpCommand] = useState<string>('claude');
  const [lpCwd, setLpCwd] = useState<string>('');
  const [lpAlias, setLpAlias] = useState<string>('');
  const [lpProxyMode, setLpProxyMode] = useState<
    'inherit' | 'direct' | 'custom'
  >('inherit');
  const [lpProxyPresetId, setLpProxyPresetId] = useState<string>('');
  const [lpProxyUrl, setLpProxyUrl] = useState<string>('');

  // Global per-harness default launch commands (Router/Hub authority)
  const [launchDefaults, setLaunchDefaults] =
    useState<ILaunchDefaultsResponse | null>(null);
  const [draftDefaults, setDraftDefaults] = useState<
    Record<string, ILaunchDefaultEntry>
  >({});
  const [draftAllowEdit, setDraftAllowEdit] = useState<boolean>(false);
  const [draftAllowSync, setDraftAllowSync] = useState<boolean>(false);
  const [defaultsDirty, setDefaultsDirty] = useState<boolean>(false);
  const [autoSyncDefaults, setAutoSyncDefaults] = useState<boolean>(true);
  const [showDefaultsAdvanced, setShowDefaultsAdvanced] =
    useState<boolean>(false);

  // Silent background multi-node Coding-Agent installer state
  const [batchNodesAll, setBatchNodesAll] = useState<boolean>(true);
  const [batchSelectedNodes, setBatchSelectedNodes] = useState<Set<string>>(
    () => new Set(['local'])
  );
  const [batchSelectedAgents, setBatchSelectedAgents] = useState<Set<string>>(
    () => new Set(['claude', 'codex', 'agy'])
  );
  const [batchProxySelection, setBatchProxySelection] =
    useState<string>('inherit');
  const [batchSkipExisting, setBatchSkipExisting] = useState<boolean>(true);
  const [activeInstallJob, setActiveInstallJob] =
    useState<IAgentInstallJob | null>(null);
  const [expandedLogKey, setExpandedLogKey] = useState<string | null>(null);

  useEffect(() => {
    setSection(tabToSection(focusTab));
    if (focusNodeId) {
      setSelectedMachineId(focusNodeId);
      setTargetHost(focusNodeId);
    }
  }, [focusNodeId, focusTab, focusNonce]);

  const loadGlobalState = useCallback(async () => {
    const [rn, resSnap, setup, locDoc, defSnap, jobsSnap] = await Promise.all([
      fetchRemoteNodes(serverSettings).catch(() => [] as IRemoteNodeInfo[]),
      fetchSharedResources(serverSettings).catch(() => null),
      fetchHarnessSetupStatus(serverSettings).catch(() => null),
      fetchAgentDoctor(serverSettings, 'local', false, false).catch(() => null),
      fetchLaunchDefaults(serverSettings).catch(() => null),
      fetchAgentInstallJobsApi(serverSettings).catch(() => null)
    ]);
    setNodes(rn);
    if (resSnap?.ok) {
      setShared(resSnap);
      if (resSnap.gateways.length > 0 && !pickGatewayId) {
        setPickGatewayId(resSnap.gateways[0].id);
      }
      if (resSnap.accounts.length > 0 && !pickAccountId) {
        setPickAccountId(resSnap.accounts[0].id);
      }
    }
    if (setup) {
      setMcpCmd(setup.jlabCommand.join(' '));
    }
    if (locDoc?.ok) {
      setLocalDoctor(locDoc);
      setDoctorByHost(prev => ({ ...prev, local: locDoc }));
    }
    if (defSnap?.ok) {
      setLaunchDefaults(defSnap);
      setDraftDefaults(defSnap.defaults);
      setDraftAllowEdit(defSnap.authority.allowChildEdit);
      setDraftAllowSync(defSnap.authority.allowChildSync);
      setDefaultsDirty(false);
      publishLaunchDefaults(defSnap);
    }
    if (jobsSnap?.ok && jobsSnap.jobs.length > 0) {
      setActiveInstallJob(prev => prev ?? jobsSnap.jobs[0]);
    }
  }, [pickAccountId, pickGatewayId, serverSettings]);

  const loadMachineState = useCallback(
    async (nodeId: string, forceRefresh = false) => {
      const seq = ++machineLoadSeqRef.current;
      setLoadingMachine(true);
      setMachineDoctor(prev => (prev?.nodeId === nodeId ? prev : null));
      setMachineProxy(prev => (prev?.nodeId === nodeId ? prev : null));
      setProxyTest(null);
      try {
        const [docRes, prxRes] = await Promise.all([
          fetchAgentDoctor(serverSettings, nodeId, forceRefresh, true),
          fetchAgentProxy(serverSettings, nodeId).catch(() => null)
        ]);
        if (seq !== machineLoadSeqRef.current) {
          return;
        }
        if (docRes.ok) {
          setMachineDoctor(docRes);
          setDoctorByHost(prev => ({ ...prev, [nodeId]: docRes }));
          if (nodeId === 'local') {
            setLocalDoctor(docRes);
          }
          const sel = new Set<string>();
          for (const a of docRes.agents) {
            if (a.supportsMcp && (a.installed || a.mcpConfigured)) {
              sel.add(a.id);
            }
          }
          setSelectedMcp(sel);
        }
        if (prxRes?.ok) {
          setMachineProxy(prxRes);
        }
      } catch (err) {
        if (seq !== machineLoadSeqRef.current) {
          return;
        }
        setStatusBanner({
          kind: 'error',
          text: err instanceof Error ? err.message : String(err)
        });
      } finally {
        if (seq === machineLoadSeqRef.current) {
          setLoadingMachine(false);
        }
      }
    },
    [serverSettings]
  );

  useEffect(() => {
    void loadGlobalState();
  }, [loadGlobalState]);

  useEffect(() => {
    if (section === 'machine') {
      void loadMachineState(selectedMachineId, false);
    }
  }, [loadMachineState, section, selectedMachineId]);

  const effectiveLaunchTarget =
    targetHost === '__all__' ? 'local' : targetHost || 'local';

  useEffect(() => {
    if (section !== 'launches') {
      return;
    }
    if (doctorByHost[effectiveLaunchTarget]) {
      return;
    }
    let cancelled = false;
    void fetchAgentDoctor(
      serverSettings,
      effectiveLaunchTarget,
      false,
      false
    )
      .then(res => {
        if (!cancelled && res.ok) {
          setDoctorByHost(prev => ({ ...prev, [effectiveLaunchTarget]: res }));
        }
      })
      .catch(() => {
        // Ignore transient target probe errors; row shows fallback state.
      });
    return () => {
      cancelled = true;
    };
  }, [doctorByHost, effectiveLaunchTarget, section, serverSettings]);

  const allHosts = useMemo(() => {
    const list: Array<{
      id: string;
      name: string;
      online: boolean;
      latencyMs?: number;
    }> = [{ id: 'local', name: trans.__('Local Hub'), online: true }];
    for (const rn of nodes) {
      if (rn.online || rn.id === selectedMachineId) {
        list.push({
          id: rn.id,
          name: rn.name || rn.id,
          online: rn.online,
          latencyMs: rn.latencyMs
        });
      }
    }
    return list;
  }, [nodes, selectedMachineId, trans]);

  const onlineHostIds = useMemo(
    () => allHosts.filter(h => h.online).map(h => h.id),
    [allHosts]
  );

  const hostNameOf = useCallback(
    (id: string) =>
      id === '__all__'
        ? trans.__('All Online (%1)', onlineHostIds.length)
        : allHosts.find(h => h.id === id)?.name || id,
    [allHosts, onlineHostIds.length, trans]
  );

  const resolveTargets = useCallback(
    (hostSel: string): string[] =>
      hostSel === '__all__' ? onlineHostIds : [hostSel || 'local'],
    [onlineHostIds]
  );

  const syncableLocalAgents = useMemo(
    () =>
      (localDoctor?.agents ?? []).filter(
        a => SYNCABLE_AGENTS.has(a.id) && a.auth.authenticated
      ),
    [localDoctor]
  );

  const localCustomGateway = useMemo(() => {
    const found = localDoctor?.agents.find(a => Boolean(a.auth.baseUrl));
    return found?.auth.baseUrl
      ? { baseUrl: found.auth.baseUrl, model: found.auth.model || '' }
      : null;
  }, [localDoctor]);

  const applyDefaultsResponse = useCallback(
    (res: ILaunchDefaultsResponse) => {
      setLaunchDefaults(res);
      setDraftDefaults(res.defaults);
      setDraftAllowEdit(res.authority.allowChildEdit);
      setDraftAllowSync(res.authority.allowChildSync);
      setDefaultsDirty(false);
      publishLaunchDefaults(res);
    },
    []
  );

  const handleSaveGlobalDefaults = useCallback(async () => {
    setBusyAction('defaults-save');
    try {
      const payload: {
        defaults: Record<string, ILaunchDefaultEntry>;
        allowChildEdit?: boolean;
        allowChildSync?: boolean;
      } = { defaults: draftDefaults };
      if (launchDefaults?.authority.role === 'hub') {
        payload.allowChildEdit = draftAllowEdit;
        payload.allowChildSync = draftAllowSync;
      }
      const saved = await saveLaunchDefaultsApi(serverSettings, payload);
      applyDefaultsResponse(saved);
      if (
        autoSyncDefaults &&
        saved.authority.canSync &&
        onlineHostIds.some(id => id !== 'local')
      ) {
        try {
          const synced = await syncLaunchDefaultsApi(serverSettings);
          applyDefaultsResponse(synced);
          setStatusBanner({
            kind: 'ok',
            text: trans.__(
              'Saved default commands (synced to %1/%2 node UI(s)).',
              synced.syncedCount ?? 0,
              synced.totalTargets ?? 0
            )
          });
          return;
        } catch {
          // Local save already succeeded; fall through to calm saved message.
        }
      }
      setStatusBanner({
        kind: 'ok',
        text: trans.__('Saved default commands for launches from this Hub.')
      });
    } catch (err) {
      setStatusBanner({
        kind: 'error',
        text: err instanceof Error ? err.message : String(err)
      });
    } finally {
      setBusyAction(null);
    }
  }, [
    applyDefaultsResponse,
    autoSyncDefaults,
    draftAllowEdit,
    draftAllowSync,
    draftDefaults,
    launchDefaults?.authority.role,
    onlineHostIds,
    serverSettings,
    trans
  ]);

  const handleResetGlobalDefaults = useCallback(async () => {
    setBusyAction('defaults-reset');
    try {
      const res = await resetLaunchDefaultsApi(serverSettings);
      applyDefaultsResponse(res);
      setStatusBanner({
        kind: 'ok',
        text: trans.__(
          'Reset all harness defaults back to base CLI commands (v%1).',
          res.version
        )
      });
    } catch (err) {
      setStatusBanner({
        kind: 'error',
        text: err instanceof Error ? err.message : String(err)
      });
    } finally {
      setBusyAction(null);
    }
  }, [applyDefaultsResponse, serverSettings, trans]);

  const handleSyncGlobalDefaults = useCallback(async () => {
    setBusyAction('defaults-sync');
    try {
      if (defaultsDirty) {
        const savePayload: {
          defaults: Record<string, ILaunchDefaultEntry>;
          allowChildEdit?: boolean;
          allowChildSync?: boolean;
        } = { defaults: draftDefaults };
        if (launchDefaults?.authority.role === 'hub') {
          savePayload.allowChildEdit = draftAllowEdit;
          savePayload.allowChildSync = draftAllowSync;
        }
        const saved = await saveLaunchDefaultsApi(serverSettings, savePayload);
        applyDefaultsResponse(saved);
      }
      const res = await syncLaunchDefaultsApi(serverSettings);
      applyDefaultsResponse(res);
      const total = res.totalTargets ?? 0;
      const synced = res.syncedCount ?? 0;
      setStatusBanner({
        kind: total === 0 || synced === total ? 'ok' : 'info',
        text:
          total === 0
            ? trans.__(
                'No remote nodes connected yet. Global defaults (v%1) saved locally.',
                res.version
              )
            : trans.__(
                'Synced global defaults v%1 to %2/%3 node(s).',
                res.version,
                synced,
                total
              )
      });
    } catch (err) {
      setStatusBanner({
        kind: 'error',
        text: err instanceof Error ? err.message : String(err)
      });
    } finally {
      setBusyAction(null);
    }
  }, [
    applyDefaultsResponse,
    defaultsDirty,
    draftAllowEdit,
    draftAllowSync,
    draftDefaults,
    launchDefaults?.authority.role,
    serverSettings,
    trans
  ]);

  const handleReleaseDefaultsNode = useCallback(
    async (nodeId: string, nodeName: string) => {
      setBusyAction(`defaults-release:${nodeId}`);
      try {
        await releaseLaunchDefaultsNodeApi(serverSettings, nodeId);
        setStatusBanner({
          kind: 'ok',
          text: trans.__(
            'Released %1 back to standalone Hub authority.',
            nodeName
          )
        });
      } catch (err) {
        setStatusBanner({
          kind: 'error',
          text: err instanceof Error ? err.message : String(err)
        });
      } finally {
        setBusyAction(null);
      }
    },
    [serverSettings, trans]
  );

  const activeInstallJobId =
    activeInstallJob?.status === 'running' ? activeInstallJob.id : null;

  useEffect(() => {
    if (!activeInstallJobId) {
      return;
    }
    let cancelled = false;
    const timer = window.setInterval(() => {
      void fetchAgentInstallJobApi(serverSettings, activeInstallJobId)
        .then(res => {
          if (cancelled || !res.ok) {
            return;
          }
          setActiveInstallJob(res.job);
          if (res.job.status !== 'running') {
            window.clearInterval(timer);
            const affected = Array.from(
              new Set(res.job.tasks.map(t => t.nodeId))
            );
            for (const nid of affected) {
              invalidateNodeHarnessesCache(nid);
            }
            if (section === 'machine' && affected.includes(selectedMachineId)) {
              void loadMachineState(selectedMachineId, true);
            }
            const s = res.job.summary;
            setStatusBanner({
              kind: res.job.status === 'done' ? 'ok' : s.failed > 0 ? 'error' : 'info',
              text: trans.__(
                'Background install finished: %1 installed, %2 already present, %3 failed.',
                s.installed,
                s.skipped,
                s.failed
              )
            });
          }
        })
        .catch(() => {
          // Keep polling on transient network blip.
        });
    }, 1400);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [activeInstallJobId, loadMachineState, section, selectedMachineId, serverSettings, trans]);

  const handleStartBackgroundInstall = useCallback(
    async (opts: {
      nodeIds: string[];
      agentIds: string[];
      proxySelection?: string;
      skipExisting?: boolean;
      actionKey?: string;
    }) => {
      const targetNodes = opts.nodeIds.length > 0 ? opts.nodeIds : ['local'];
      if (opts.agentIds.length === 0) {
        setStatusBanner({
          kind: 'error',
          text: trans.__('Select at least one coding agent to install.')
        });
        return;
      }
      const pSel = opts.proxySelection ?? batchProxySelection;
      let proxyMode: 'inherit' | 'direct' | 'proxy' = 'inherit';
      let proxyPresetId = '';
      if (pSel === 'direct') {
        proxyMode = 'direct';
      } else if (pSel.startsWith('preset:')) {
        proxyMode = 'proxy';
        proxyPresetId = pSel.slice('preset:'.length);
      }

      setBusyAction(opts.actionKey ?? 'batch-install');
      try {
        const res = await startAgentBatchInstallApi(serverSettings, {
          nodes: targetNodes,
          agents: opts.agentIds,
          proxyMode,
          proxyPresetId: proxyPresetId || undefined,
          skipExisting: opts.skipExisting ?? batchSkipExisting
        });
        if (!res.ok) {
          throw new Error(res.error || trans.__('Failed to start install job.'));
        }
        setActiveInstallJob(res.job);
        setExpandedLogKey(null);
        setStatusBanner({
          kind: 'info',
          text: trans.__(
            'Started background install (%1 task(s)) — no terminal window opened.',
            res.job.summary.total
          )
        });
      } catch (err) {
        setStatusBanner({
          kind: 'error',
          text: err instanceof Error ? err.message : String(err)
        });
      } finally {
        setBusyAction(null);
      }
    },
    [batchProxySelection, batchSkipExisting, serverSettings, trans]
  );

  // -------------------------------------------------------------------------
  // Actions
  // -------------------------------------------------------------------------
  const handleSaveGlobalProxy = useCallback(
    async (overrideName?: string, overrideUrl?: string) => {
      const url = (overrideUrl ?? newProxyUrl).trim();
      const name = (overrideName ?? newProxyName).trim();
      if (!url || url.includes(':****@')) {
        setStatusBanner({
          kind: 'error',
          text: trans.__('Enter a valid proxy URL (e.g. http://127.0.0.1:7890).')
        });
        return;
      }
      setBusyAction('proxy-save');
      try {
        const res = await applyAgentProxy(serverSettings, {
          action: 'save_preset',
          name,
          httpsProxy: url,
          httpProxy: url,
          noProxy: newProxyNoProxy.trim()
        });
        if (!res.ok) {
          throw new Error(res.error || trans.__('Failed to save proxy'));
        }
        setNewProxyName('');
        setNewProxyUrl('');
        setShowAddProxy(false);
        await loadGlobalState();
        setStatusBanner({
          kind: 'ok',
          text: trans.__('Saved "%1" to Proxies.', name || url)
        });
      } catch (err) {
        setStatusBanner({
          kind: 'error',
          text: err instanceof Error ? err.message : String(err)
        });
      } finally {
        setBusyAction(null);
      }
    },
    [loadGlobalState, newProxyName, newProxyNoProxy, newProxyUrl, serverSettings, trans]
  );

  const handleApplyProxy = useCallback(
    async (
      targetNodes: string[],
      opts: { mode: 'proxy' | 'direct' | 'clear'; presetId?: string; label: string }
    ) => {
      setBusyAction(`apply-proxy:${opts.presetId || opts.mode}`);
      try {
        const res = await applySharedResourceToNodes(serverSettings, {
          action: 'apply_proxy',
          nodes: targetNodes,
          mode: opts.mode,
          presetId: opts.presetId,
          applyToShell: true,
          applyToClaude: true
        });
        for (const nid of targetNodes) {
          invalidateNodeHarnessesCache(nid);
        }
        if (section === 'machine' && targetNodes.includes(selectedMachineId)) {
          await loadMachineState(selectedMachineId, true);
        }
        setStatusBanner({
          kind: res.ok ? 'ok' : 'error',
          text: res.ok
            ? trans.__(
                'Applied %1 to %2.',
                opts.label,
                targetNodes.map(hostNameOf).join(', ')
              )
            : res.results.find(r => !r.ok)?.error ||
              trans.__('Failed to apply proxy.')
        });
      } catch (err) {
        setStatusBanner({
          kind: 'error',
          text: err instanceof Error ? err.message : String(err)
        });
      } finally {
        setBusyAction(null);
      }
    },
    [hostNameOf, loadMachineState, section, selectedMachineId, serverSettings, trans]
  );

  const handleTestProxy = useCallback(
    async (
      nodeId: string,
      opts: { mode: 'current' | 'proxy' | 'direct'; presetId?: string }
    ) => {
      const target = nodeId === '__all__' ? 'local' : nodeId || 'local';
      setBusyAction(`test-proxy:${target}`);
      setStatusBanner({
        kind: 'info',
        text: trans.__('Checking connectivity from %1…', hostNameOf(target))
      });
      try {
        const res = await testAgentProxy(serverSettings, {
          node: target,
          mode: opts.mode,
          presetId: opts.presetId
        });
        setProxyTest(res);
        setStatusBanner({
          kind: res.anyBlockedByProxy ? 'error' : res.ok ? 'ok' : 'error',
          text: res.anyBlockedByProxy
            ? trans.__(
                'Blocked (HTTP 403) on %1 — try applying "Direct (no proxy)" or another proxy.',
                hostNameOf(target)
              )
            : res.ok
              ? trans.__('Connected cleanly from %1.', hostNameOf(target))
              : trans.__('Unable to reach AI APIs from %1.', hostNameOf(target))
        });
      } catch (err) {
        setStatusBanner({
          kind: 'error',
          text: err instanceof Error ? err.message : String(err)
        });
      } finally {
        setBusyAction(null);
      }
    },
    [hostNameOf, serverSettings, trans]
  );

  const handleTestGateway = useCallback(async () => {
    if (!gwBaseUrl.trim()) {
      return;
    }
    setBusyAction('gw-test');
    try {
      const res = await testAgentEndpointApi(serverSettings, {
        baseUrl: gwBaseUrl.trim(),
        apiKey: gwApiKey.trim(),
        protocol:
          gwTargets.size === 1 && gwTargets.has('claude')
            ? 'anthropic'
            : 'auto'
      });
      setGwModels(res.models ?? []);
      setStatusBanner({
        kind: res.ok ? 'ok' : 'error',
        text: res.ok
          ? trans.__(
              'Connected (%1ms · %2 models found).',
              res.latencyMs ?? 0,
              res.modelCount ?? 0
            )
          : res.error || trans.__('Connection test failed')
      });
    } finally {
      setBusyAction(null);
    }
  }, [gwApiKey, gwBaseUrl, gwTargets, serverSettings, trans]);

  const handleSaveGateway = useCallback(async () => {
    if (!gwBaseUrl.trim()) {
      setStatusBanner({
        kind: 'error',
        text: trans.__('Enter a Base URL first.')
      });
      return;
    }
    setBusyAction('gw-save');
    try {
      const res = await saveGatewayPresetApi(serverSettings, {
        id: gwEditId || undefined,
        name: gwName.trim() || gwProviderName.trim() || 'Gateway',
        baseUrl: gwBaseUrl.trim(),
        apiKey: gwApiKey.trim() || undefined,
        model: gwModel.trim(),
        providerName: gwProviderName.trim() || 'oneapi',
        agents: Array.from(gwTargets),
        clearApiKeyHelper: gwClearHelper
      });
      if (!res.ok) {
        throw new Error(trans.__('Failed to save gateway'));
      }
      setGwEditId('');
      setGwName('');
      setGwBaseUrl('');
      setGwApiKey('');
      setGwModel('');
      setGwModels([]);
      setShowAddGateway(false);
      await loadGlobalState();
      setStatusBanner({
        kind: 'ok',
        text: trans.__('Saved gateway "%1".', res.gateway?.name || 'Gateway')
      });
    } catch (err) {
      setStatusBanner({
        kind: 'error',
        text: err instanceof Error ? err.message : String(err)
      });
    } finally {
      setBusyAction(null);
    }
  }, [
    gwApiKey,
    gwBaseUrl,
    gwClearHelper,
    gwEditId,
    gwModel,
    gwName,
    gwProviderName,
    gwTargets,
    loadGlobalState,
    serverSettings,
    trans
  ]);

  const handleApplyGateway = useCallback(
    async (gw: IGatewayPreset, targetNodes: string[]) => {
      setBusyAction(`apply-gw:${gw.id}`);
      try {
        const res = await applySharedResourceToNodes(serverSettings, {
          action: 'apply_gateway',
          gatewayId: gw.id,
          nodes: targetNodes
        });
        for (const nid of targetNodes) {
          invalidateNodeHarnessesCache(nid);
        }
        if (section === 'machine' && targetNodes.includes(selectedMachineId)) {
          await loadMachineState(selectedMachineId, true);
        }
        setStatusBanner({
          kind: res.ok ? 'ok' : 'error',
          text: res.ok
            ? trans.__(
                'Applied "%1" to %2.',
                gw.name,
                targetNodes.map(hostNameOf).join(', ')
              )
            : res.results.find(r => !r.ok)?.error ||
              trans.__('Failed to apply gateway.')
        });
      } finally {
        setBusyAction(null);
      }
    },
    [hostNameOf, loadMachineState, section, selectedMachineId, serverSettings, trans]
  );

  const handleSaveAccount = useCallback(
    async (agentId: string, name: string) => {
      const pname = name.trim();
      if (!pname) {
        setStatusBanner({
          kind: 'error',
          text: trans.__('Enter a short name for this account.')
        });
        return;
      }
      setBusyAction(`acct-save:${agentId}`);
      try {
        await mutateAccountProfile(serverSettings, {
          action: 'save',
          agentId,
          name: pname
        });
        setProfSaveName('');
        setShowAddAccount(false);
        await loadGlobalState();
        setStatusBanner({
          kind: 'ok',
          text: trans.__('Saved "%1" to Accounts.', `${agentId}/${pname}`)
        });
      } catch (err) {
        setStatusBanner({
          kind: 'error',
          text: err instanceof Error ? err.message : String(err)
        });
      } finally {
        setBusyAction(null);
      }
    },
    [loadGlobalState, serverSettings, trans]
  );

  const handleDeployAccount = useCallback(
    async (prof: IAccountProfileItem, targetNodes: string[]) => {
      setBusyAction(`acct-deploy:${prof.id}`);
      try {
        const res = await applySharedResourceToNodes(serverSettings, {
          action: 'apply_account',
          agentId: prof.agentId,
          name: prof.name,
          nodes: targetNodes
        });
        for (const nid of targetNodes) {
          invalidateNodeHarnessesCache(nid);
        }
        if (section === 'machine' && targetNodes.includes(selectedMachineId)) {
          await loadMachineState(selectedMachineId, true);
        }
        const strippedAny = res.results.some(
          r => (r.strippedOAuth?.length ?? 0) > 0
        );
        setStatusBanner({
          kind: res.ok ? 'ok' : 'error',
          text: res.ok
            ? strippedAny
              ? trans.__(
                  'Applied API config from %1 to %2 (personal OAuth automatically stripped).',
                  prof.id,
                  targetNodes.map(hostNameOf).join(', ')
                )
              : trans.__(
                  'Applied %1 to %2.',
                  prof.id,
                  targetNodes.map(hostNameOf).join(', ')
                )
            : res.results.find(r => !r.ok)?.error ||
              trans.__('Failed to apply account.')
        });
      } finally {
        setBusyAction(null);
      }
    },
    [hostNameOf, loadMachineState, section, selectedMachineId, serverSettings, trans]
  );

  const handleSavePreset = useCallback(async () => {
    if (!lpName.trim()) {
      setStatusBanner({
        kind: 'error',
        text: trans.__('Enter a preset name first.')
      });
      return;
    }
    setBusyAction('lp-save');
    try {
      const res = await saveLaunchProfileApi(serverSettings, {
        id: lpEditId || undefined,
        name: lpName.trim(),
        harness: lpHarness,
        command: lpCommand.trim(),
        cwd: lpCwd.trim(),
        alias: lpAlias.trim(),
        proxyMode: lpProxyMode,
        proxyPresetId: lpProxyMode === 'custom' ? lpProxyPresetId : '',
        proxyUrl:
          lpProxyMode === 'custom' && !lpProxyPresetId ? lpProxyUrl.trim() : ''
      });
      if (!res.ok) {
        throw new Error(trans.__('Failed to save preset'));
      }
      setLpEditId('');
      setLpName('');
      setLpCwd('');
      setLpAlias('');
      setLpProxyUrl('');
      setShowAddPreset(false);
      await loadGlobalState();
      setStatusBanner({
        kind: 'ok',
        text: trans.__('Saved launch preset "%1".', res.profile?.name || lpName)
      });
    } catch (err) {
      setStatusBanner({
        kind: 'error',
        text: err instanceof Error ? err.message : String(err)
      });
    } finally {
      setBusyAction(null);
    }
  }, [
    loadGlobalState,
    lpAlias,
    lpCommand,
    lpCwd,
    lpEditId,
    lpHarness,
    lpName,
    lpProxyMode,
    lpProxyPresetId,
    lpProxyUrl,
    serverSettings,
    trans
  ]);

  const handleLaunchCommand = useCallback(
    async (
      nodeId: string,
      command: string,
      actionKey: string,
      label?: string
    ) => {
      const cmd = command.trim();
      if (!cmd) {
        return;
      }
      setBusyAction(actionKey);
      try {
        await actions.onLaunchCommand(nodeId, cmd);
        setStatusBanner({
          kind: 'ok',
          text: label
            ? trans.__(
                'Opened terminal on %1 to run %2.',
                hostNameOf(nodeId),
                label
              )
            : trans.__('Started "%1" on %2.', cmd, hostNameOf(nodeId))
        });
      } catch (err) {
        setStatusBanner({
          kind: 'error',
          text: err instanceof Error ? err.message : String(err)
        });
      } finally {
        setBusyAction(null);
      }
    },
    [actions, hostNameOf, trans]
  );

  const handleRunPreset = useCallback(
    async (prof: ILaunchProfile, hostSel: string) => {
      const nodeId = hostSel === '__all__' ? 'local' : hostSel || 'local';
      setBusyAction(`lp-run:${prof.id}`);
      try {
        const res = await launchProfileOnNodeApi(serverSettings, {
          node: nodeId,
          id: prof.id
        });
        if (!res.ok || !res.terminal) {
          throw new Error(res.error || trans.__('Failed to launch'));
        }
        actions.onOpenTerminal?.(res.terminal);
        setStatusBanner({
          kind: 'ok',
          text: trans.__('Started "%1" on %2.', prof.name, hostNameOf(nodeId))
        });
      } catch (err) {
        setStatusBanner({
          kind: 'error',
          text: err instanceof Error ? err.message : String(err)
        });
      } finally {
        setBusyAction(null);
      }
    },
    [actions, hostNameOf, serverSettings, trans]
  );

  const proxies = shared?.proxies ?? [];
  const discoveredPorts = shared?.discoveredLocalPorts ?? [];
  const gateways = shared?.gateways ?? [];
  const accounts = shared?.accounts ?? [];
  const launchProfiles = shared?.launchProfiles ?? [];

  const installedMachineAgents = useMemo(
    () => (machineDoctor?.agents ?? []).filter(a => a.installed),
    [machineDoctor]
  );
  const uninstalledMachineAgents = useMemo(
    () => (machineDoctor?.agents ?? []).filter(a => !a.installed),
    [machineDoctor]
  );

  const isLocalMachine = selectedMachineId === 'local';
  const currentMachineName = hostNameOf(selectedMachineId);

  // Reusable clean Target Host dropdown placed in Library page headers (ONE control, not 8 buttons per row!)
  const renderTargetSelector = (allowAll = true) => (
    <label className="jp-OrbitClean-targetPick">
      <span>{trans.__('Target')}</span>
      <select
        className="jp-OrbitClean-select"
        value={
          !allowAll && targetHost === '__all__' ? 'local' : targetHost
        }
        onChange={e => setTargetHost(e.target.value)}
      >
        {allHosts.map(h => (
          <option key={h.id} value={h.id}>
            {h.name}
          </option>
        ))}
        {allowAll && onlineHostIds.length > 1 && (
          <option value="__all__">
            {trans.__('All online (%1)', onlineHostIds.length)}
          </option>
        )}
      </select>
    </label>
  );

  useEffect(() => {
    if (section !== 'overview') {
      return;
    }
    const missingIds = onlineHostIds.filter(id => !doctorByHost[id]);
    if (missingIds.length === 0) {
      return;
    }
    let cancelled = false;
    for (const hid of missingIds) {
      void fetchAgentDoctor(serverSettings, hid, false, false)
        .then(res => {
          if (!cancelled && res.ok) {
            setDoctorByHost(prev => ({ ...prev, [hid]: res }));
          }
        })
        .catch(() => {
          // Ignore individual host probe failure on overview.
        });
    }
    return () => {
      cancelled = true;
    };
  }, [doctorByHost, onlineHostIds, section, serverSettings]);

  const coreAgentIds = useMemo(() => ['claude', 'codex', 'agy'] as const, []);

  const overviewStats = useMemo(() => {
    let totalInstalled = 0;
    let totalReady = 0;
    let missingCore: Array<{ hostId: string; hostName: string; agentIds: string[] }> = [];
    for (const hid of onlineHostIds) {
      const doc = doctorByHost[hid];
      if (!doc) {
        continue;
      }
      totalInstalled += doc.summary.installed;
      totalReady += doc.summary.ready;
      const missing = coreAgentIds.filter(
        cid => !doc.agents.find(a => a.id === cid)?.installed
      );
      if (missing.length > 0) {
        missingCore.push({
          hostId: hid,
          hostName: hostNameOf(hid),
          agentIds: [...missing]
        });
      }
    }
    const customDefaultCount =
      launchDefaults?.items.filter(it => it.customized).length ?? 0;
    return {
      totalInstalled,
      totalReady,
      missingCore,
      customDefaultCount
    };
  }, [coreAgentIds, doctorByHost, hostNameOf, launchDefaults?.items, onlineHostIds]);

  return (
    <div className="jp-OrbitClean">
      {/* Calm Left Sidebar */}
      <aside className="jp-OrbitClean-rail">
        <div className="jp-OrbitClean-railHead">
          <div className="jp-OrbitClean-brand">
            <orbitAgentStudioIcon.react
              tag="span"
              className="jp-OrbitClean-brandIcon"
            />
            <span>{trans.__('Agent Studio')}</span>
          </div>
          <button
            type="button"
            className="jp-OrbitClean-iconBtn"
            title={trans.__('Refresh vault, machine probes, and latency')}
            onClick={() => {
              void loadGlobalState();
              if (section === 'machine') {
                void loadMachineState(selectedMachineId, true);
              }
            }}
          >
            <refreshIcon.react tag="span" className="jp-OrbitTopo-svgIcon" />
          </button>
        </div>

        <div className="jp-OrbitClean-navGroup">
          <button
            type="button"
            className={`jp-OrbitClean-navBtn ${section === 'overview' ? 'is-active' : ''}`}
            onClick={() => {
              setStatusBanner(null);
              setSection('overview');
            }}
          >
            <span>{trans.__('Overview')}</span>
          </button>
        </div>

        <div className="jp-OrbitClean-navGroup">
          <div className="jp-OrbitClean-groupTitle">{trans.__('Global')}</div>
          {(
            [
              ['batch', trans.__('Install Agents'), null],
              [
                'defaults',
                trans.__('Default Commands'),
                overviewStats.customDefaultCount > 0
                  ? overviewStats.customDefaultCount
                  : null
              ],
              ['proxies', trans.__('Proxies'), proxies.length + 1],
              ['gateways', trans.__('API Gateways'), gateways.length],
              ['accounts', trans.__('Account Vault'), accounts.length],
              ['launches', trans.__('Launch Presets'), launchProfiles.length]
            ] as const
          ).map(([key, label, count]) => (
            <button
              key={key}
              type="button"
              className={`jp-OrbitClean-navBtn ${section === key ? 'is-active' : ''}`}
              onClick={() => {
                setStatusBanner(null);
                setSection(key);
              }}
            >
              <span>{label}</span>
              {count !== null && (
                <span className="jp-OrbitClean-count">{count}</span>
              )}
            </button>
          ))}
        </div>

        <div className="jp-OrbitClean-navGroup">
          <div className="jp-OrbitClean-groupTitle">
            {trans.__('Machines')}
          </div>
          {allHosts.map(host => (
            <button
              key={host.id}
              type="button"
              className={`jp-OrbitClean-navBtn ${
                section === 'machine' && selectedMachineId === host.id
                  ? 'is-active'
                  : ''
              }`}
              onClick={() => {
                setStatusBanner(null);
                setSelectedMachineId(host.id);
                setTargetHost(host.id);
                setSection('machine');
              }}
            >
              <span className="jp-OrbitClean-hostRow">
                <span
                  className={`jp-OrbitClean-dot ${
                    !host.online
                      ? 'is-off'
                      : typeof host.latencyMs === 'number' &&
                          host.latencyMs >= 1000
                        ? 'is-warn'
                        : 'is-ok'
                  }`}
                />
                <span className="jp-OrbitClean-ellipsis">{host.name}</span>
              </span>
              {typeof host.latencyMs === 'number' && host.latencyMs > 0 && (
                <span
                  className={`jp-OrbitClean-count ${
                    host.latencyMs >= 1000 ? 'is-warn' : ''
                  }`}
                  title={
                    host.latencyMs >= 1000
                      ? trans.__('High latency')
                      : undefined
                  }
                >
                  {`${host.latencyMs}ms`}
                </span>
              )}
            </button>
          ))}
        </div>
      </aside>

      {/* Spacious Centered Main Content */}
      <main className="jp-OrbitClean-main">
        {statusBanner && (
          <div className={`jp-OrbitClean-toast is-${statusBanner.kind}`}>
            <span>{statusBanner.text}</span>
            <button
              type="button"
              className="jp-OrbitClean-toastClose"
              onClick={() => setStatusBanner(null)}
            >
              {'×'}
            </button>
          </div>
        )}

        <div className="jp-OrbitClean-container">
          {/* ===============================================================
              OVERVIEW (Calm Home & Guided Next Steps)
             =============================================================== */}
          {section === 'overview' && (
            <>
              <div className="jp-OrbitClean-header">
                <div>
                  <h1 className="jp-OrbitClean-title">
                    {trans.__('Agent Studio')}
                  </h1>
                  <p className="jp-OrbitClean-sub">
                    {trans.__(
                      'Check which AI coding agents are ready across your machines and set up what’s missing in one click.'
                    )}
                  </p>
                </div>
                <div className="jp-OrbitClean-headerRight">
                  <button
                    type="button"
                    className="jp-OrbitClean-btn is-primary"
                    onClick={() => setSection('batch')}
                  >
                    {trans.__('Install Agents')}
                  </button>
                </div>
              </div>

              <div className="jp-OrbitOverview-stats">
                <button
                  type="button"
                  className="jp-OrbitOverview-stat"
                  onClick={() => setSection('batch')}
                >
                  <span className="jp-OrbitOverview-statLbl">
                    {trans.__('Online machines')}
                  </span>
                  <span className="jp-OrbitOverview-statVal">
                    {onlineHostIds.length}
                  </span>
                  <span className="jp-OrbitOverview-statHint">
                    {allHosts
                      .filter(h => h.online)
                      .map(h => h.name)
                      .join(', ')}
                  </span>
                </button>
                <button
                  type="button"
                  className="jp-OrbitOverview-stat"
                  onClick={() => setSection('batch')}
                >
                  <span className="jp-OrbitOverview-statLbl">
                    {trans.__('Installed agents')}
                  </span>
                  <span className="jp-OrbitOverview-statVal">
                    {overviewStats.totalInstalled}
                  </span>
                  <span className="jp-OrbitOverview-statHint">
                    {trans.__('%1 signed in and ready', overviewStats.totalReady)}
                  </span>
                </button>
                <button
                  type="button"
                  className="jp-OrbitOverview-stat"
                  onClick={() => setSection('defaults')}
                >
                  <span className="jp-OrbitOverview-statLbl">
                    {trans.__('Default commands')}
                  </span>
                  <span className="jp-OrbitOverview-statVal">
                    {overviewStats.customDefaultCount > 0
                      ? trans.__('%1 custom', overviewStats.customDefaultCount)
                      : trans.__('Standard')}
                  </span>
                  <span className="jp-OrbitOverview-statHint">
                    {trans.__('Customize startup flags')}
                  </span>
                </button>
              </div>

              <div className="jp-OrbitClean-listCard">
                <div className="jp-OrbitClean-listHead">
                  <span>{trans.__('Quick actions')}</span>
                </div>
                {overviewStats.missingCore.length > 0 ? (
                  <div className="jp-OrbitClean-row">
                    <div className="jp-OrbitClean-rowMain">
                      <div className="jp-OrbitClean-rowTitle">
                        {trans.__('Install missing core agents')}
                      </div>
                      <div className="jp-OrbitClean-rowMeta">
                        {overviewStats.missingCore
                          .map(m => `${m.hostName}: ${m.agentIds.join(', ')}`)
                          .join(' · ')}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="jp-OrbitClean-btn is-primary"
                      onClick={() => {
                        setSection('batch');
                        setBatchNodesAll(false);
                        setBatchSelectedNodes(
                          new Set(overviewStats.missingCore.map(m => m.hostId))
                        );
                        setBatchSelectedAgents(
                          new Set(
                            overviewStats.missingCore.reduce<string[]>(
                              (acc, m) => acc.concat(m.agentIds),
                              []
                            )
                          )
                        );
                      }}
                    >
                      {trans.__('Install silently')}
                    </button>
                  </div>
                ) : (
                  <div className="jp-OrbitClean-row">
                    <div className="jp-OrbitClean-rowMain">
                      <div className="jp-OrbitClean-inlineTitle">
                        <span className="jp-OrbitClean-dot is-ok" />
                        <span className="jp-OrbitClean-rowTitle">
                          {trans.__('Claude, Codex & agy are installed on every online machine')}
                        </span>
                      </div>
                    </div>
                    <button
                      type="button"
                      className="jp-OrbitClean-btn"
                      onClick={() => setSection('batch')}
                    >
                      {trans.__('Add more')}
                    </button>
                  </div>
                )}

                <div className="jp-OrbitClean-row">
                  <div className="jp-OrbitClean-rowMain">
                    <div className="jp-OrbitClean-rowTitle">
                      {trans.__('Set default startup commands')}
                    </div>
                    <div className="jp-OrbitClean-rowMeta">
                      {trans.__(
                        'Example: claude --dangerously-skip-permissions. Applies immediately from this Hub.'
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="jp-OrbitClean-btn"
                    onClick={() => setSection('defaults')}
                  >
                    {trans.__('Edit defaults')}
                  </button>
                </div>

                <div className="jp-OrbitClean-row">
                  <div className="jp-OrbitClean-rowMain">
                    <div className="jp-OrbitClean-rowTitle">
                      {gateways.length > 0
                        ? trans.__('Manage API gateways (%1 saved)', gateways.length)
                        : trans.__('Add a shared API gateway')}
                    </div>
                    <div className="jp-OrbitClean-rowMeta">
                      {trans.__(
                        'Save a base_url and API key once, then apply it to any machine.'
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="jp-OrbitClean-btn"
                    onClick={() => setSection('gateways')}
                  >
                    {gateways.length > 0
                      ? trans.__('Open')
                      : trans.__('Configure')}
                  </button>
                </div>

                <div className="jp-OrbitClean-row">
                  <div className="jp-OrbitClean-rowMain">
                    <div className="jp-OrbitClean-rowTitle">
                      {trans.__('Configure proxy or direct access')}
                    </div>
                    <div className="jp-OrbitClean-rowMeta">
                      {trans.__(
                        'Fix blocked connections on remote GPU nodes in one click.'
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="jp-OrbitClean-btn"
                    onClick={() => setSection('proxies')}
                  >
                    {trans.__('Open')}
                  </button>
                </div>
              </div>

              <div className="jp-OrbitClean-listCard">
                <div className="jp-OrbitClean-listHead">
                  <span>{trans.__('Your machines')}</span>
                </div>
                {allHosts.map(host => {
                  const doc = doctorByHost[host.id];
                  const installed = doc
                    ? doc.agents.filter(a => a.installed)
                    : [];
                  return (
                    <div key={host.id} className="jp-OrbitClean-row">
                      <div className="jp-OrbitClean-rowMain">
                        <div className="jp-OrbitClean-inlineTitle">
                          <span
                            className={`jp-OrbitClean-dot ${host.online ? 'is-ok' : 'is-off'}`}
                          />
                          <span className="jp-OrbitClean-rowTitle">
                            {host.name}
                          </span>
                          {typeof host.latencyMs === 'number' &&
                            host.latencyMs > 0 && (
                              <span className="jp-OrbitClean-muted">
                                {`${host.latencyMs}ms`}
                              </span>
                            )}
                        </div>
                        <div className="jp-OrbitOverview-icons">
                          {doc ? (
                            installed.length > 0 ? (
                              installed.map(ag => (
                                <span
                                  key={ag.id}
                                  className="jp-OrbitOverview-agentChip"
                                  title={`${ag.name}${ag.version ? ` v${ag.version}` : ''} · ${ag.status === 'ready' ? 'Ready' : 'Needs sign-in'}`}
                                >
                                  <ProgramIconCapsule
                                    kind={resolveProgramIconKind({
                                      agentKind: ag.id
                                    })}
                                    size="xs"
                                  />
                                  <span
                                    className={`jp-OrbitClean-dot ${
                                      ag.status === 'ready'
                                        ? 'is-ok'
                                        : 'is-warn'
                                    }`}
                                  />
                                </span>
                              ))
                            ) : (
                              <span className="jp-OrbitClean-muted">
                                {trans.__('No agents installed yet')}
                              </span>
                            )
                          ) : (
                            <span className="jp-OrbitClean-muted">
                              {trans.__('Checking agents…')}
                            </span>
                          )}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="jp-OrbitClean-btn"
                        onClick={() => {
                          setSelectedMachineId(host.id);
                          setTargetHost(host.id);
                          setSection('machine');
                        }}
                      >
                        {trans.__('Manage →')}
                      </button>
                    </div>
                  );
                })}
              </div>
            </>
          )}

          {/* ===============================================================
              0. BATCH DEPLOY (All-Nodes Silent Config & Background Install)
             =============================================================== */}
          {section === 'batch' && (
            <>
              <div className="jp-OrbitClean-header">
                <div>
                  <h1 className="jp-OrbitClean-title">
                    {trans.__('Install Agents')}
                  </h1>
                  <p className="jp-OrbitClean-sub">
                    {trans.__(
                      'Install coding agents silently across one or all nodes — zero terminal pop-ups.'
                    )}
                  </p>
                  <div className="jp-OrbitClean-pathNote">
                    {trans.__(
                      'Installs to ~/.local/bin or npm global prefix in the background — no terminal tabs.'
                    )}
                  </div>
                </div>
              </div>

              {launchDefaults && !launchDefaults.authority.canSync && (
                <div className="jp-OrbitDefaults-lockNote jp-OrbitBatch-lockBanner">
                  {trans.__(
                    'Remote fanout is locked on this node (managed by Router/Hub "%1"). You can still install locally on Local Hub.',
                    launchDefaults.authority.managedBy || 'Hub'
                  )}
                </div>
              )}

              <div className="jp-OrbitClean-listCard jp-OrbitBatch-card">
                <div className="jp-OrbitClean-listHead">
                  <span>{trans.__('1. Target Machines')}</span>
                  <span className="jp-OrbitClean-muted">
                    {batchNodesAll
                      ? trans.__('All Online (%1)', onlineHostIds.length)
                      : trans.__('%1 selected', batchSelectedNodes.size)}
                  </span>
                </div>
                <div className="jp-OrbitBatch-chips">
                  <button
                    type="button"
                    className={`jp-OrbitClean-pillBtn ${batchNodesAll ? 'is-active' : ''}`}
                    onClick={() => setBatchNodesAll(v => !v)}
                  >
                    {trans.__('All Online (%1)', onlineHostIds.length)}
                  </button>
                  {allHosts.map(host => {
                    const checked =
                      batchNodesAll || batchSelectedNodes.has(host.id);
                    return (
                      <button
                        key={host.id}
                        type="button"
                        className={`jp-OrbitClean-pillBtn ${checked ? 'is-active' : ''}`}
                        onClick={() => {
                          if (batchNodesAll) {
                            setBatchNodesAll(false);
                            setBatchSelectedNodes(new Set([host.id]));
                            return;
                          }
                          setBatchSelectedNodes(prev => {
                            const next = new Set(prev);
                            if (next.has(host.id)) {
                              if (next.size > 1) {
                                next.delete(host.id);
                              }
                            } else {
                              next.add(host.id);
                            }
                            return next;
                          });
                        }}
                      >
                        <span
                          className={`jp-OrbitClean-dot ${host.online ? 'is-ok' : 'is-off'}`}
                        />
                        <span>{host.name}</span>
                      </button>
                    );
                  })}
                </div>

                <div className="jp-OrbitClean-listHead jp-OrbitBatch-subHead">
                  <span>{trans.__('2. Coding Agents to Install')}</span>
                  <div className="jp-OrbitBatch-headLinks">
                    <button
                      type="button"
                      className="jp-OrbitDefaults-releaseBtn"
                      onClick={() =>
                        setBatchSelectedAgents(
                          new Set(BATCH_AGENT_CATALOG.map(a => a.id))
                        )
                      }
                    >
                      {trans.__('Select All')}
                    </button>
                    <button
                      type="button"
                      className="jp-OrbitDefaults-releaseBtn"
                      onClick={() => setBatchSelectedAgents(new Set())}
                    >
                      {trans.__('Clear')}
                    </button>
                  </div>
                </div>
                <div className="jp-OrbitBatch-chips">
                  {BATCH_AGENT_CATALOG.map(ag => {
                    const active = batchSelectedAgents.has(ag.id);
                    return (
                      <button
                        key={ag.id}
                        type="button"
                        className={`jp-OrbitClean-pillBtn ${active ? 'is-active' : ''}`}
                        onClick={() => {
                          setBatchSelectedAgents(prev => {
                            const next = new Set(prev);
                            if (next.has(ag.id)) {
                              next.delete(ag.id);
                            } else {
                              next.add(ag.id);
                            }
                            return next;
                          });
                        }}
                      >
                        <ProgramIconCapsule
                          kind={resolveProgramIconKind({ agentKind: ag.id })}
                          size="xs"
                        />
                        <span>{ag.name}</span>
                      </button>
                    );
                  })}
                </div>

                <div className="jp-OrbitBatch-footer">
                  <select
                    className="jp-OrbitClean-select jp-OrbitBatch-proxySel"
                    value={batchProxySelection}
                    onChange={e => setBatchProxySelection(e.target.value)}
                  >
                    <option value="inherit">
                      {trans.__('Proxy: Inherit node setting')}
                    </option>
                    <option value="direct">
                      {trans.__('Proxy: Direct (no proxy)')}
                    </option>
                    {proxies.map(pr => (
                      <option key={pr.id} value={`preset:${pr.id}`}>
                        {trans.__('Proxy: %1', pr.name)}
                      </option>
                    ))}
                  </select>
                  <label className="jp-OrbitDefaults-permRow">
                    <input
                      type="checkbox"
                      checked={batchSkipExisting}
                      onChange={e => setBatchSkipExisting(e.target.checked)}
                    />
                    <span>{trans.__('Skip already installed')}</span>
                  </label>
                  <button
                    type="button"
                    className="jp-OrbitClean-btn is-primary jp-OrbitBatch-launchBtn"
                    disabled={
                      busyAction !== null ||
                      activeInstallJob?.status === 'running' ||
                      batchSelectedAgents.size === 0
                    }
                    onClick={() => {
                      const nodesArg = batchNodesAll
                        ? ['__all__']
                        : Array.from(batchSelectedNodes);
                      void handleStartBackgroundInstall({
                        nodeIds: nodesArg,
                        agentIds: Array.from(batchSelectedAgents),
                        proxySelection: batchProxySelection,
                        skipExisting: batchSkipExisting
                      });
                    }}
                  >
                    {activeInstallJob?.status === 'running'
                      ? trans.__('Installing in Background…')
                      : trans.__(
                          'Install in Background (%1 × %2)',
                          batchNodesAll
                            ? onlineHostIds.length
                            : batchSelectedNodes.size,
                          batchSelectedAgents.size
                        )}
                  </button>
                </div>
              </div>

              {activeInstallJob && (
                <div className="jp-OrbitClean-listCard">
                  <div className="jp-OrbitClean-listHead jp-OrbitDefaults-head">
                    <div className="jp-OrbitDefaults-titleWrap">
                      <span>{trans.__('Background Install Progress')}</span>
                      <span
                        className={`jp-OrbitDefaults-syncPill is-${
                          activeInstallJob.status === 'done'
                            ? 'synced'
                            : activeInstallJob.status === 'running'
                              ? 'stale'
                              : 'error'
                        }`}
                      >
                        {activeInstallJob.status === 'running'
                          ? trans.__('Running…')
                          : activeInstallJob.status === 'done'
                            ? trans.__('Complete')
                            : activeInstallJob.status === 'partial'
                              ? trans.__('Partial')
                              : trans.__('Failed')}
                      </span>
                      <span className="jp-OrbitClean-muted">
                        {trans.__(
                          '%1/%2 finished · %3 installed · %4 skipped · %5 failed',
                          activeInstallJob.summary.installed +
                            activeInstallJob.summary.skipped +
                            activeInstallJob.summary.failed,
                          activeInstallJob.summary.total,
                          activeInstallJob.summary.installed,
                          activeInstallJob.summary.skipped,
                          activeInstallJob.summary.failed
                        )}
                      </span>
                    </div>
                  </div>
                  {activeInstallJob.tasks.map(task => {
                    const logOpen = expandedLogKey === task.key;
                    const sec =
                      task.durationMs > 0
                        ? `${(task.durationMs / 1000).toFixed(1)}s`
                        : '';
                    return (
                      <div key={task.key} className="jp-OrbitBatch-taskWrap">
                        <div className="jp-OrbitClean-row is-tight">
                          <ProgramIconCapsule
                            kind={resolveProgramIconKind({
                              agentKind: task.agentId
                            })}
                            size="sm"
                          />
                          <div className="jp-OrbitClean-rowMain">
                            <div className="jp-OrbitClean-inlineTitle">
                              <span className="jp-OrbitClean-rowTitle">
                                {`${task.nodeName} · ${task.agentName}`}
                              </span>
                              <span
                                className={`jp-OrbitDefaults-syncPill ${
                                  task.status === 'installed' ||
                                  task.status === 'skipped'
                                    ? 'is-synced'
                                    : task.status === 'failed'
                                      ? 'is-error'
                                      : 'is-stale'
                                }`}
                              >
                                {task.status === 'installed'
                                  ? task.version
                                    ? trans.__('Installed v%1', task.version)
                                    : trans.__('Installed')
                                  : task.status === 'skipped'
                                    ? task.version
                                      ? trans.__('Present v%1', task.version)
                                      : trans.__('Already installed')
                                    : task.status === 'running'
                                      ? trans.__('Installing…')
                                      : task.status === 'queued'
                                        ? trans.__('Queued')
                                        : trans.__('Failed')}
                              </span>
                              {sec && (
                                <span className="jp-OrbitClean-muted">
                                  {sec}
                                </span>
                              )}
                            </div>
                          </div>
                          {task.logTail && (
                            <button
                              type="button"
                              className="jp-OrbitClean-btn"
                              onClick={() =>
                                setExpandedLogKey(logOpen ? null : task.key)
                              }
                            >
                              {logOpen
                                ? trans.__('Hide Log')
                                : trans.__('Log')}
                            </button>
                          )}
                        </div>
                        {logOpen && task.logTail && (
                          <pre className="jp-OrbitBatch-log">
                            {task.logTail}
                          </pre>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}

          {/* ===============================================================
              1. PROXIES (Global, Host-Independent)
             =============================================================== */}
          {section === 'proxies' && (
            <>
              <div className="jp-OrbitClean-header">
                <div>
                  <h1 className="jp-OrbitClean-title">
                    {trans.__('Proxies')}
                  </h1>
                  <p className="jp-OrbitClean-sub">
                    {trans.__(
                      'Shared proxy pool available to every machine and launch preset.'
                    )}
                  </p>
                  <div className="jp-OrbitClean-pathNote">
                    {trans.__(
                      'Stored in ~/.orbitterm/proxy-presets.json · Writes ~/.orbitterm/agent-env.sh & ~/.claude/settings.json'
                    )}
                  </div>
                </div>
                <div className="jp-OrbitClean-headerRight">
                  {renderTargetSelector(true)}
                  <button
                    type="button"
                    className="jp-OrbitClean-btn is-primary"
                    onClick={() => setShowAddProxy(v => !v)}
                  >
                    {showAddProxy ? trans.__('Cancel') : trans.__('+ Add Proxy')}
                  </button>
                </div>
              </div>

              {showAddProxy && (
                <div className="jp-OrbitClean-formCard">
                  {discoveredPorts.length > 0 && (
                    <div className="jp-OrbitClean-quickRow">
                      <span className="jp-OrbitClean-muted">
                        {trans.__('Detected locally:')}
                      </span>
                      {discoveredPorts.map(dp => (
                        <button
                          key={dp.port}
                          type="button"
                          className="jp-OrbitClean-pillBtn"
                          onClick={() => {
                            setNewProxyName(dp.label);
                            setNewProxyUrl(dp.url);
                          }}
                        >
                          {`${dp.label} (:${dp.port})`}
                        </button>
                      ))}
                    </div>
                  )}
                  <div className="jp-OrbitClean-formGrid">
                    <input
                      type="text"
                      className="jp-OrbitClean-input"
                      placeholder={trans.__('Name (e.g. Clash, Corp Proxy)')}
                      value={newProxyName}
                      onChange={e => setNewProxyName(e.target.value)}
                    />
                    <input
                      type="text"
                      className="jp-OrbitClean-input"
                      placeholder={trans.__(
                        'URL (e.g. http://127.0.0.1:7890)'
                      )}
                      value={newProxyUrl}
                      onChange={e => setNewProxyUrl(e.target.value)}
                    />
                  </div>
                  <div className="jp-OrbitClean-formFoot">
                    <input
                      type="text"
                      className="jp-OrbitClean-input"
                      placeholder={trans.__('Bypass hosts / NO_PROXY (optional)')}
                      value={newProxyNoProxy}
                      onChange={e => setNewProxyNoProxy(e.target.value)}
                    />
                    <button
                      type="button"
                      className="jp-OrbitClean-btn is-primary"
                      disabled={busyAction !== null}
                      onClick={() => void handleSaveGlobalProxy()}
                    >
                      {trans.__('Save Proxy')}
                    </button>
                  </div>
                </div>
              )}

              <div className="jp-OrbitClean-listCard">
                <div className="jp-OrbitClean-row">
                  <div className="jp-OrbitClean-rowMain">
                    <div className="jp-OrbitClean-rowTitle">
                      {trans.__('Direct (no proxy)')}
                    </div>
                    <div className="jp-OrbitClean-rowMeta">
                      {trans.__(
                        'Clears inherited shell proxy variables to bypass 403 blocks.'
                      )}
                    </div>
                  </div>
                  <div className="jp-OrbitClean-rowActions">
                    <button
                      type="button"
                      className="jp-OrbitClean-btn"
                      disabled={busyAction !== null}
                      onClick={() =>
                        void handleTestProxy(targetHost, { mode: 'direct' })
                      }
                    >
                      {trans.__('Test')}
                    </button>
                    <button
                      type="button"
                      className="jp-OrbitClean-btn is-primary"
                      disabled={busyAction !== null}
                      onClick={() =>
                        void handleApplyProxy(resolveTargets(targetHost), {
                          mode: 'direct',
                          label: trans.__('Direct (no proxy)')
                        })
                      }
                    >
                      {trans.__('Use on %1', hostNameOf(targetHost))}
                    </button>
                  </div>
                </div>

                {proxies.map(pr => (
                  <div key={pr.id} className="jp-OrbitClean-row">
                    <div className="jp-OrbitClean-rowMain">
                      <div className="jp-OrbitClean-rowTitle">{pr.name}</div>
                      <div className="jp-OrbitClean-rowMeta jp-OrbitClean-mono">
                        {pr.displayUrl}
                      </div>
                    </div>
                    <div className="jp-OrbitClean-rowActions">
                      <button
                        type="button"
                        className="jp-OrbitClean-btn"
                        disabled={busyAction !== null}
                        onClick={() =>
                          void handleTestProxy(targetHost, {
                            mode: 'proxy',
                            presetId: pr.id
                          })
                        }
                      >
                        {trans.__('Test')}
                      </button>
                      <button
                        type="button"
                        className="jp-OrbitClean-btn is-primary"
                        disabled={busyAction !== null}
                        onClick={() =>
                          void handleApplyProxy(resolveTargets(targetHost), {
                            mode: 'proxy',
                            presetId: pr.id,
                            label: pr.name
                          })
                        }
                      >
                        {trans.__('Use on %1', hostNameOf(targetHost))}
                      </button>
                      <button
                        type="button"
                        className="jp-OrbitClean-ghostBtn"
                        title={trans.__('Delete')}
                        onClick={() => {
                          void applyAgentProxy(serverSettings, {
                            action: 'delete_preset',
                            presetId: pr.id
                          }).then(() => loadGlobalState());
                        }}
                      >
                        {'×'}
                      </button>
                    </div>
                  </div>
                ))}
              </div>

              {proxyTest && (
                <div className="jp-OrbitClean-listCard">
                  <div className="jp-OrbitClean-listHead">
                    <span>
                      {trans.__(
                        'Connectivity check from %1',
                        hostNameOf(proxyTest.nodeId || 'local')
                      )}
                    </span>
                  </div>
                  {proxyTest.results.map(item => (
                    <div key={item.name} className="jp-OrbitClean-row is-tight">
                      <div className="jp-OrbitClean-rowMain">
                        <div className="jp-OrbitClean-inlineTitle">
                          <span
                            className={`jp-OrbitClean-dot ${
                              item.reachable
                                ? 'is-ok'
                                : item.blockedByProxy
                                  ? 'is-warn'
                                  : 'is-err'
                            }`}
                          />
                          <span>{item.name}</span>
                        </div>
                      </div>
                      <span className="jp-OrbitClean-muted">
                        {`${item.detail} · ${item.latencyMs}ms`}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}

          {/* ===============================================================
              2. GATEWAYS (Global, Host-Independent)
             =============================================================== */}
          {section === 'gateways' && (
            <>
              <div className="jp-OrbitClean-header">
                <div>
                  <h1 className="jp-OrbitClean-title">
                    {trans.__('API Gateways')}
                  </h1>
                  <p className="jp-OrbitClean-sub">
                    {trans.__(
                      'Custom API endpoints and keys stored securely (mode 0600) and reusable on any machine.'
                    )}
                  </p>
                  <div className="jp-OrbitClean-pathNote">
                    {trans.__(
                      'Stored in ~/.orbitterm/gateway-presets.json · Writes ~/.claude/settings.json, ~/.codex/config.toml, ~/.config/opencode/'
                    )}
                  </div>
                </div>
                <div className="jp-OrbitClean-headerRight">
                  {renderTargetSelector(true)}
                  <button
                    type="button"
                    className="jp-OrbitClean-btn is-primary"
                    onClick={() => setShowAddGateway(v => !v)}
                  >
                    {showAddGateway
                      ? trans.__('Cancel')
                      : trans.__('+ Add Gateway')}
                  </button>
                </div>
              </div>

              {(showAddGateway || gateways.length === 0) && (
                <div className="jp-OrbitClean-formCard">
                  <div className="jp-OrbitClean-quickRow">
                    <span className="jp-OrbitClean-muted">
                      {trans.__('Templates:')}
                    </span>
                    {localCustomGateway && (
                      <button
                        type="button"
                        className="jp-OrbitClean-pillBtn is-active"
                        onClick={() => {
                          setGwName(trans.__('Hub Gateway'));
                          setGwBaseUrl(localCustomGateway.baseUrl);
                          if (localCustomGateway.model) {
                            setGwModel(localCustomGateway.model);
                          }
                        }}
                      >
                        {trans.__('Import from Local Hub')}
                      </button>
                    )}
                    {GATEWAY_TEMPLATES.map(gt => (
                      <button
                        key={gt.id}
                        type="button"
                        className="jp-OrbitClean-pillBtn"
                        onClick={() => {
                          setGwName(gt.name);
                          setGwBaseUrl(gt.baseUrl);
                          setGwProviderName(gt.providerName);
                        }}
                      >
                        {gt.name}
                      </button>
                    ))}
                  </div>

                  <div className="jp-OrbitClean-quickRow">
                    <span className="jp-OrbitClean-muted">
                      {trans.__('Applies to:')}
                    </span>
                    {CONFIGURABLE_AGENTS.map(aid => {
                      const active = gwTargets.has(aid);
                      return (
                        <button
                          key={aid}
                          type="button"
                          className={`jp-OrbitClean-pillBtn ${active ? 'is-active' : ''}`}
                          onClick={() => {
                            setGwTargets(prev => {
                              const next = new Set(prev);
                              if (next.has(aid)) {
                                if (next.size > 1) {
                                  next.delete(aid);
                                }
                              } else {
                                next.add(aid);
                              }
                              return next;
                            });
                          }}
                        >
                          <ProgramIconCapsule
                            kind={resolveProgramIconKind({ agentKind: aid })}
                            size="xs"
                          />
                          <span>{aid}</span>
                        </button>
                      );
                    })}
                  </div>

                  <div className="jp-OrbitClean-formGrid">
                    <input
                      type="text"
                      className="jp-OrbitClean-input"
                      placeholder={trans.__('Name (e.g. Company Gateway)')}
                      value={gwName}
                      onChange={e => setGwName(e.target.value)}
                    />
                    <input
                      type="text"
                      className="jp-OrbitClean-input"
                      placeholder={trans.__(
                        'Base URL (e.g. https://oneapi.example.com/v1)'
                      )}
                      value={gwBaseUrl}
                      onChange={e => setGwBaseUrl(e.target.value)}
                    />
                    <input
                      type="password"
                      className="jp-OrbitClean-input"
                      placeholder={
                        gwEditId
                          ? trans.__('Leave blank to keep saved key')
                          : trans.__('API Key (sk-...)')
                      }
                      value={gwApiKey}
                      onChange={e => setGwApiKey(e.target.value)}
                    />
                    <input
                      type="text"
                      className="jp-OrbitClean-input"
                      placeholder={trans.__('Default model (optional)')}
                      value={gwModel}
                      onChange={e => setGwModel(e.target.value)}
                    />
                  </div>

                  <div className="jp-OrbitClean-formFoot">
                    <label className="jp-OrbitClean-check">
                      <input
                        type="checkbox"
                        checked={gwClearHelper}
                        onChange={e => setGwClearHelper(e.target.checked)}
                      />
                      <span>{trans.__('Override Claude apiKeyHelper')}</span>
                    </label>
                    <div className="jp-OrbitClean-rowActions">
                      <button
                        type="button"
                        className="jp-OrbitClean-btn"
                        disabled={busyAction !== null}
                        onClick={() => void handleTestGateway()}
                      >
                        {trans.__('Test Endpoint')}
                      </button>
                      <button
                        type="button"
                        className="jp-OrbitClean-btn is-primary"
                        disabled={busyAction !== null}
                        onClick={() => void handleSaveGateway()}
                      >
                        {trans.__('Save Gateway')}
                      </button>
                    </div>
                  </div>

                  {gwModels.length > 0 && (
                    <div className="jp-OrbitClean-quickRow">
                      <span className="jp-OrbitClean-muted">
                        {trans.__('Models:')}
                      </span>
                      {gwModels.slice(0, 10).map(mid => (
                        <button
                          key={mid}
                          type="button"
                          className={`jp-OrbitClean-pillBtn ${gwModel === mid ? 'is-active' : ''}`}
                          onClick={() => setGwModel(mid)}
                        >
                          {mid}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {gateways.length > 0 && (
                <div className="jp-OrbitClean-listCard">
                  {gateways.map(gw => (
                    <div key={gw.id} className="jp-OrbitClean-row">
                      <div className="jp-OrbitClean-rowMain">
                        <div className="jp-OrbitClean-inlineTitle">
                          <span className="jp-OrbitClean-rowTitle">
                            {gw.name}
                          </span>
                          <span className="jp-OrbitClean-iconRow">
                            {gw.agents.map(aid => (
                              <ProgramIconCapsule
                                key={aid}
                                kind={resolveProgramIconKind({
                                  agentKind: aid
                                })}
                                size="xs"
                              />
                            ))}
                          </span>
                        </div>
                        <div className="jp-OrbitClean-rowMeta jp-OrbitClean-mono">
                          {[gw.baseUrl, gw.model, gw.maskedKey]
                            .filter(Boolean)
                            .join(' · ')}
                        </div>
                      </div>
                      <div className="jp-OrbitClean-rowActions">
                        <button
                          type="button"
                          className="jp-OrbitClean-btn"
                          onClick={() => {
                            setGwEditId(gw.id);
                            setGwName(gw.name);
                            setGwBaseUrl(gw.baseUrl);
                            setGwApiKey('');
                            setGwModel(gw.model);
                            setGwProviderName(gw.providerName);
                            setGwTargets(new Set(gw.agents));
                            setGwClearHelper(Boolean(gw.clearApiKeyHelper));
                            setShowAddGateway(true);
                          }}
                        >
                          {trans.__('Edit')}
                        </button>
                        <button
                          type="button"
                          className="jp-OrbitClean-btn is-primary"
                          disabled={busyAction !== null}
                          onClick={() =>
                            void handleApplyGateway(
                              gw,
                              resolveTargets(targetHost)
                            )
                          }
                        >
                          {trans.__('Use on %1', hostNameOf(targetHost))}
                        </button>
                        <button
                          type="button"
                          className="jp-OrbitClean-ghostBtn"
                          title={trans.__('Delete')}
                          onClick={() => {
                            void deleteGatewayPresetApi(
                              serverSettings,
                              gw.id
                            ).then(() => loadGlobalState());
                          }}
                        >
                          {'×'}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}

          {/* ===============================================================
              3. ACCOUNTS (Global Vault, Host-Independent)
             =============================================================== */}
          {section === 'accounts' && (
            <>
              <div className="jp-OrbitClean-header">
                <div>
                  <h1 className="jp-OrbitClean-title">
                    {trans.__('Account Vault')}
                  </h1>
                  <p className="jp-OrbitClean-sub">
                    {trans.__(
                      'Reusable API profiles across machines. Personal OAuth sessions stay on Local Hub.'
                    )}
                  </p>
                  <div className="jp-OrbitClean-pathNote">
                    {trans.__('~/.orbitterm/account-profiles/')}
                  </div>
                </div>
                <div className="jp-OrbitClean-headerRight">
                  <button
                    type="button"
                    className="jp-OrbitClean-btn is-primary"
                    title={trans.__(
                      'Capture a named account snapshot from Local Hub'
                    )}
                    onClick={() => setShowAddAccount(v => !v)}
                  >
                    {showAddAccount
                      ? trans.__('Cancel')
                      : trans.__('+ Add Manually')}
                  </button>
                </div>
              </div>

              <div className="jp-OrbitClean-vaultToolbar">
                <span className="jp-OrbitClean-muted">
                  {trans.__('Apply & sign-in target')}
                </span>
                {renderTargetSelector(false)}
              </div>

              {showAddAccount && (
                <div className="jp-OrbitClean-formCard">
                  <div className="jp-OrbitClean-formFoot">
                    <select
                      className="jp-OrbitClean-select"
                      value={profSaveAgent}
                      onChange={e => setProfSaveAgent(e.target.value)}
                    >
                      {getProfileAgents(trans).map(item => (
                        <option key={item.id} value={item.id}>
                          {item.label}
                        </option>
                      ))}
                    </select>
                    <input
                      type="text"
                      className="jp-OrbitClean-input"
                      placeholder={trans.__('Account label (e.g. work, personal)')}
                      value={profSaveName}
                      onChange={e => setProfSaveName(e.target.value)}
                    />
                    <button
                      type="button"
                      className="jp-OrbitClean-btn is-primary"
                      disabled={busyAction !== null}
                      onClick={() =>
                        void handleSaveAccount(profSaveAgent, profSaveName)
                      }
                    >
                      {trans.__('Capture from Local Hub')}
                    </button>
                  </div>
                </div>
              )}

              {/* Saved Vault Accounts */}
              {accounts.length > 0 && (
                <div className="jp-OrbitClean-listCard">
                  <div className="jp-OrbitClean-listHead">
                    <span>{trans.__('Saved in Vault')}</span>
                  </div>
                  {accounts.map(prof => {
                    const hasOAuth =
                      Boolean(prof.hasOAuth) ||
                      prof.method === 'oauth' ||
                      prof.method === 'local_session';
                    const isLocalOnly = hasOAuth && prof.remoteSafe === false;
                    const remoteBlocked = isLocalOnly && targetHost !== 'local';
                    const isActiveOnTarget =
                      targetHost === 'local' &&
                      syncableLocalAgents.some(la => {
                        if (la.id !== prof.agentId) {
                          return false;
                        }
                        if (prof.baseUrl) {
                          if (la.auth.baseUrl !== prof.baseUrl) {
                            return false;
                          }
                          if (
                            prof.account &&
                            la.auth.account &&
                            prof.account !== la.auth.account
                          ) {
                            return false;
                          }
                          if (
                            prof.model &&
                            la.auth.model &&
                            prof.model !== la.auth.model
                          ) {
                            return false;
                          }
                          return true;
                        }
                        if (prof.account) {
                          return la.auth.account === prof.account;
                        }
                        return la.auth.method === prof.method;
                      });
                    const isConfirmingDelete =
                      confirmDeleteAccountId === prof.id;
                    return (
                      <div key={prof.id} className="jp-OrbitClean-row">
                        <ProgramIconCapsule
                          kind={resolveProgramIconKind({
                            agentKind: prof.agentId
                          })}
                          size="md"
                        />
                        <div className="jp-OrbitClean-rowMain">
                          <div className="jp-OrbitClean-inlineTitle">
                            <span className="jp-OrbitClean-rowTitle">
                              {prof.name}
                            </span>
                            <span className="jp-OrbitClean-subtleTag">
                              {prof.agentId}
                            </span>
                            {isActiveOnTarget && (
                              <span className="jp-OrbitClean-activeBadge">
                                {trans.__('Active')}
                              </span>
                            )}
                            <span
                              className="jp-OrbitClean-statusText"
                              title={
                                isLocalOnly
                                  ? trans.__(
                                      'Personal OAuth stays on Local Hub to protect your account.'
                                    )
                                  : hasOAuth
                                    ? trans.__(
                                        'OAuth tokens are stripped automatically when applying to remote hosts.'
                                      )
                                    : trans.__(
                                        'API key profile can be safely applied on any machine.'
                                      )
                              }
                            >
                              <span
                                className={`jp-OrbitClean-dot ${isLocalOnly ? 'is-warn' : 'is-ok'}`}
                              />
                              {isLocalOnly
                                ? trans.__('Local only')
                                : trans.__('API · Syncable')}
                            </span>
                          </div>
                          <div className="jp-OrbitClean-rowMeta">
                            {[
                              prof.baseUrl,
                              prof.account,
                              prof.model,
                              prof.keyPreview
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </div>
                        </div>
                        <div className="jp-OrbitClean-rowActions">
                          {!isConfirmingDelete ? (
                            <>
                              <button
                                type="button"
                                className={`jp-OrbitClean-btn ${
                                  isActiveOnTarget || remoteBlocked
                                    ? ''
                                    : 'is-primary'
                                }`}
                                disabled={busyAction !== null || remoteBlocked}
                                title={
                                  remoteBlocked
                                    ? trans.__(
                                        'Personal OAuth tokens are blocked from remote hosts. Use an API Gateway or sign in directly below.'
                                      )
                                    : isActiveOnTarget
                                      ? trans.__(
                                          'Already active on Local Hub. Click to re-apply.'
                                        )
                                      : undefined
                                }
                                onClick={() =>
                                  void handleDeployAccount(
                                    prof,
                                    resolveTargets(targetHost)
                                  )
                                }
                              >
                                {remoteBlocked
                                  ? trans.__('Local only')
                                  : isActiveOnTarget
                                    ? trans.__('Re-apply')
                                    : trans.__(
                                        'Use on %1',
                                        hostNameOf(targetHost)
                                      )}
                              </button>
                              <button
                                type="button"
                                className="jp-OrbitClean-ghostBtn is-danger jp-OrbitClean-deleteGap"
                                title={trans.__('Delete saved account')}
                                aria-label={trans.__('Delete saved account')}
                                onClick={() =>
                                  setConfirmDeleteAccountId(prof.id)
                                }
                              >
                                {'×'}
                              </button>
                            </>
                          ) : (
                            <>
                              <button
                                type="button"
                                className="jp-OrbitClean-btn is-danger"
                                disabled={busyAction !== null}
                                onClick={() => {
                                  setConfirmDeleteAccountId(null);
                                  void mutateAccountProfile(serverSettings, {
                                    action: 'delete',
                                    agentId: prof.agentId,
                                    name: prof.name
                                  }).then(() => loadGlobalState());
                                }}
                              >
                                {trans.__('Delete')}
                              </button>
                              <button
                                type="button"
                                className="jp-OrbitClean-btn"
                                onClick={() => setConfirmDeleteAccountId(null)}
                              >
                                {trans.__('Cancel')}
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Ready to capture from Local Hub */}
              {syncableLocalAgents.length > 0 && (
                <div className="jp-OrbitClean-listCard">
                  <div className="jp-OrbitClean-listHead">
                    <span>{trans.__('Detected on Local Hub')}</span>
                  </div>
                  {syncableLocalAgents.map(la => {
                    const isOAuth =
                      la.auth.method === 'oauth' ||
                      la.auth.method === 'local_session';
                    const hasMixedOAuth =
                      !isOAuth &&
                      Boolean(la.auth.account) &&
                      Boolean(la.auth.baseUrl);
                    const rawSlug = (la.auth.account || '')
                      .replace(/^@+/, '')
                      .split('@')[0]
                      .replace(/[^\w.-]+/g, '-')
                      .replace(/^[._-]+|[._-]+$/g, '')
                      .slice(0, 24);
                    const defaultSlug = rawSlug || 'default';
                    return (
                      <div key={la.id} className="jp-OrbitClean-row">
                        <ProgramIconCapsule
                          kind={resolveProgramIconKind({ agentKind: la.id })}
                          size="md"
                        />
                        <div className="jp-OrbitClean-rowMain">
                          <div className="jp-OrbitClean-inlineTitle">
                            <span className="jp-OrbitClean-rowTitle">
                              {la.name}
                            </span>
                            <span
                              className="jp-OrbitClean-statusText"
                              title={
                                isOAuth
                                  ? trans.__(
                                      'Personal OAuth stays on Local Hub to protect your account.'
                                    )
                                  : hasMixedOAuth
                                    ? trans.__(
                                        'OAuth tokens are stripped automatically on remote hosts.'
                                      )
                                    : trans.__(
                                        'API key profile can be safely applied on any machine.'
                                      )
                              }
                            >
                              <span
                                className={`jp-OrbitClean-dot ${isOAuth ? 'is-warn' : 'is-ok'}`}
                              />
                              {isOAuth
                                ? trans.__('Local only')
                                : trans.__('API · Syncable')}
                            </span>
                          </div>
                          <div className="jp-OrbitClean-rowMeta">
                            {[la.auth.baseUrl, la.auth.account, la.auth.model]
                              .filter(Boolean)
                              .join(' · ') || trans.__('Signed in')}
                          </div>
                        </div>
                        <div className="jp-OrbitClean-rowActions">
                          <button
                            type="button"
                            className="jp-OrbitClean-btn"
                            disabled={busyAction !== null}
                            onClick={() =>
                              void handleSaveAccount(la.id, defaultSlug)
                            }
                          >
                            {trans.__('Save to Vault')}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Sign in via Device / OAuth */}
              <div className="jp-OrbitClean-listCard">
                <div className="jp-OrbitClean-listHead">
                  <span>
                    {trans.__('Sign in directly on %1', hostNameOf(targetHost))}
                  </span>
                </div>
                <div className="jp-OrbitClean-oauthNote">
                  {trans.__(
                    'Opens a terminal to run the official login CLI. Saved API profiles in your Vault are not overwritten.'
                  )}
                </div>
                <div className="jp-OrbitClean-oauthBar">
                  {(
                    [
                      {
                        agentId: 'claude',
                        label: trans.__('Claude'),
                        cmd:
                          targetHost === 'local'
                            ? 'claude'
                            : 'claude auth login'
                      },
                      {
                        agentId: 'codex',
                        label: trans.__('Codex'),
                        cmd:
                          targetHost === 'local'
                            ? 'codex login'
                            : 'codex login --device-auth'
                      },
                      {
                        agentId: 'gemini',
                        label: trans.__('Gemini'),
                        cmd:
                          targetHost === 'local'
                            ? 'gemini'
                            : 'NO_BROWSER=true gemini'
                      },
                      {
                        agentId: 'copilot',
                        label: trans.__('GitHub'),
                        cmd: 'gh auth login --web'
                      }
                    ] as const
                  ).map(fl => (
                    <button
                      key={fl.agentId}
                      type="button"
                      className="jp-OrbitClean-btn"
                      onClick={() =>
                        void handleLaunchCommand(
                          targetHost === '__all__' ? 'local' : targetHost,
                          fl.cmd,
                          `oauth:${fl.agentId}`,
                          fl.label
                        )
                      }
                    >
                      <ProgramIconCapsule
                        kind={resolveProgramIconKind({ agentKind: fl.agentId })}
                        size="xs"
                      />
                      <span>{fl.label}</span>
                    </button>
                  ))}
                </div>
              </div>
            </>
          )}

          {/* ===============================================================
              3.5. DEFAULT COMMANDS (Calm single-Save UX + Advanced Router Sync)
             =============================================================== */}
          {section === 'defaults' && (
            <>
              <div className="jp-OrbitClean-header">
                <div>
                  <h1 className="jp-OrbitClean-title">
                    {trans.__('Default Commands')}
                  </h1>
                  <p className="jp-OrbitClean-sub">
                    {trans.__(
                      'Applied immediately when you launch an agent from this Hub. Sync is only needed if you open a child node’s own web UI directly.'
                    )}
                  </p>
                  <div className="jp-OrbitClean-pathNote">
                    {trans.__('Stored in ~/.orbitterm/harness-defaults.json')}
                  </div>
                </div>
                {launchDefaults && (
                  <div className="jp-OrbitClean-headerRight">
                    {launchDefaults.authority.canSync &&
                      onlineHostIds.some(id => id !== 'local') && (
                        <label className="jp-OrbitDefaults-autoSync">
                          <input
                            type="checkbox"
                            checked={autoSyncDefaults}
                            onChange={e => setAutoSyncDefaults(e.target.checked)}
                          />
                          <span>{trans.__('Auto-sync to node UIs')}</span>
                        </label>
                      )}
                    <button
                      type="button"
                      className="jp-OrbitClean-btn"
                      disabled={
                        busyAction !== null || !launchDefaults.authority.canEdit
                      }
                      onClick={() => void handleResetGlobalDefaults()}
                    >
                      {trans.__('Reset')}
                    </button>
                    <button
                      type="button"
                      className="jp-OrbitClean-btn is-primary"
                      disabled={
                        busyAction !== null || !launchDefaults.authority.canEdit
                      }
                      onClick={() => void handleSaveGlobalDefaults()}
                    >
                      {busyAction === 'defaults-save'
                        ? trans.__('Saving…')
                        : defaultsDirty
                          ? trans.__('Save changes')
                          : trans.__('Save')}
                    </button>
                  </div>
                )}
              </div>

              {launchDefaults && (
                <div className="jp-OrbitClean-listCard jp-OrbitDefaults-card">
                  {!launchDefaults.authority.canEdit && (
                    <div className="jp-OrbitDefaults-lockNote">
                      {trans.__(
                        'Read-only on this node — controlled by Hub "%1". Edit on the Hub unless delegation is enabled.',
                        launchDefaults.authority.managedBy || 'Hub'
                      )}
                    </div>
                  )}

                  <div className="jp-OrbitDefaults-grid">
                    {launchDefaults.items.map(item => {
                      const cur = draftDefaults[item.id] ?? {
                        command: item.command,
                        proxyMode: item.proxyMode
                      };
                      return (
                        <div key={item.id} className="jp-OrbitDefaults-item">
                          <div className="jp-OrbitDefaults-label">
                            <ProgramIconCapsule
                              kind={resolveProgramIconKind({
                                agentKind: item.id
                              })}
                              size="sm"
                            />
                            <span className="jp-OrbitClean-rowTitle">
                              {item.name}
                            </span>
                          </div>
                          <input
                            type="text"
                            className="jp-OrbitClean-input jp-OrbitClean-mono jp-OrbitDefaults-cmdInput"
                            value={cur.command}
                            disabled={!launchDefaults.authority.canEdit}
                            placeholder={item.defaultCli}
                            onChange={e => {
                              const val = e.target.value;
                              setDraftDefaults(prev => ({
                                ...prev,
                                [item.id]: {
                                  ...cur,
                                  command: val
                                }
                              }));
                              setDefaultsDirty(true);
                            }}
                          />
                          <select
                            className="jp-OrbitClean-select jp-OrbitDefaults-proxySel"
                            value={cur.proxyMode}
                            disabled={!launchDefaults.authority.canEdit}
                            onChange={e => {
                              const pm =
                                e.target.value === 'direct'
                                  ? 'direct'
                                  : 'inherit';
                              setDraftDefaults(prev => ({
                                ...prev,
                                [item.id]: {
                                  ...cur,
                                  proxyMode: pm
                                }
                              }));
                              setDefaultsDirty(true);
                            }}
                          >
                            <option value="inherit">
                              {trans.__('Proxy: Inherit')}
                            </option>
                            <option value="direct">
                              {trans.__('Proxy: Direct')}
                            </option>
                          </select>
                        </div>
                      );
                    })}
                  </div>

                  {/* Advanced Router / Authority mechanics tucked away cleanly */}
                  <div className="jp-OrbitDefaults-advWrap">
                    <button
                      type="button"
                      className="jp-OrbitClean-collapseToggle jp-OrbitDefaults-advToggle"
                      aria-expanded={showDefaultsAdvanced}
                      onClick={() => setShowDefaultsAdvanced(v => !v)}
                    >
                      <span>
                        {trans.__(
                          'Advanced · Node authority & sync status (v%1)',
                          launchDefaults.version
                        )}
                      </span>
                      <span>{showDefaultsAdvanced ? '▾' : '▸'}</span>
                    </button>

                    {showDefaultsAdvanced && (
                      <div className="jp-OrbitDefaults-advBody">
                        <div className="jp-OrbitDefaults-advRow">
                          <span
                            className={`jp-OrbitDefaults-roleBadge ${
                              launchDefaults.authority.role === 'hub'
                                ? 'is-hub'
                                : launchDefaults.authority.canSync ||
                                    launchDefaults.authority.canEdit
                                  ? 'is-delegated'
                                  : 'is-locked'
                            }`}
                          >
                            {launchDefaults.authority.role === 'hub'
                              ? trans.__('Role: Router / Hub')
                              : launchDefaults.authority.canSync
                                ? trans.__(
                                    'Delegated by %1',
                                    launchDefaults.authority.managedBy || 'Hub'
                                  )
                                : trans.__(
                                    'Managed by %1',
                                    launchDefaults.authority.managedBy || 'Hub'
                                  )}
                          </span>
                          <span className="jp-OrbitClean-pathNote is-inline">
                            {trans.__('Router key: ~/.orbitterm/router-authority.json')}
                          </span>
                          <button
                            type="button"
                            className="jp-OrbitClean-btn jp-OrbitTopo-pushRight"
                            disabled={
                              busyAction !== null ||
                              !launchDefaults.authority.canSync
                            }
                            onClick={() => void handleSyncGlobalDefaults()}
                          >
                            {busyAction === 'defaults-sync'
                              ? trans.__('Syncing…')
                              : trans.__('Sync now')}
                          </button>
                        </div>

                        {launchDefaults.authority.role === 'hub' && (
                          <div className="jp-OrbitDefaults-permsInner">
                            <label className="jp-OrbitDefaults-permRow">
                              <input
                                type="checkbox"
                                checked={draftAllowEdit}
                                disabled={draftAllowSync}
                                onChange={e => {
                                  setDraftAllowEdit(e.target.checked);
                                  setDefaultsDirty(true);
                                }}
                              />
                              <span>
                                {trans.__(
                                  'Allow child nodes to edit defaults locally'
                                )}
                              </span>
                            </label>
                            <label className="jp-OrbitDefaults-permRow">
                              <input
                                type="checkbox"
                                checked={draftAllowSync}
                                onChange={e => {
                                  const on = e.target.checked;
                                  setDraftAllowSync(on);
                                  if (on) {
                                    setDraftAllowEdit(true);
                                  }
                                  setDefaultsDirty(true);
                                }}
                              />
                              <span>
                                {trans.__(
                                  'Allow child nodes to sync updates across the network'
                                )}
                              </span>
                            </label>
                          </div>
                        )}

                        {launchDefaults.lastSync.length > 0 && (
                          <div className="jp-OrbitDefaults-syncRow is-clean">
                            <span className="jp-OrbitClean-muted">
                              {trans.__('Last sync:')}
                            </span>
                            {launchDefaults.lastSync.map(sr => (
                              <span
                                key={sr.nodeId}
                                className={`jp-OrbitDefaults-syncPill is-${sr.status}`}
                                title={`${sr.method} · ${sr.message}`}
                              >
                                <span>{`${sr.name}: ${sr.status}`}</span>
                                {sr.status === 'synced' &&
                                  launchDefaults.authority.role === 'hub' && (
                                    <button
                                      type="button"
                                      className="jp-OrbitDefaults-releaseBtn"
                                      disabled={busyAction !== null}
                                      onClick={() =>
                                        void handleReleaseDefaultsNode(
                                          sr.nodeId,
                                          sr.name
                                        )
                                      }
                                    >
                                      {trans.__('Release')}
                                    </button>
                                  )}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </>
          )}

          {/* ===============================================================
              4. LAUNCH PRESETS (Global, Host-Independent)
             =============================================================== */}
          {section === 'launches' && (
            <>
              <div className="jp-OrbitClean-header">
                <div>
                  <h1 className="jp-OrbitClean-title">
                    {trans.__('Launch Presets')}
                  </h1>
                  <p className="jp-OrbitClean-sub">
                    {trans.__(
                      'Saved command + working directory + proxy combinations runnable on any machine in one click.'
                    )}
                  </p>
                  <div className="jp-OrbitClean-pathNote">
                    {trans.__(
                      'Stored in ~/.orbitterm/launch-profiles.json · Inherits Default Commands'
                    )}
                  </div>
                </div>
                <div className="jp-OrbitClean-headerRight">
                  {renderTargetSelector(false)}
                  <button
                    type="button"
                    className="jp-OrbitClean-btn is-primary"
                    onClick={() => setShowAddPreset(v => !v)}
                  >
                    {showAddPreset
                      ? trans.__('Cancel')
                      : trans.__('+ New Preset')}
                  </button>
                </div>
              </div>

              {showAddPreset && (
                <div className="jp-OrbitClean-formCard">
                  <div className="jp-OrbitClean-quickRow">
                    {LAUNCH_HARNESS_OPTIONS.map(hid => (
                      <button
                        key={hid}
                        type="button"
                        className={`jp-OrbitClean-pillBtn ${lpHarness === hid ? 'is-active' : ''}`}
                        onClick={() => {
                          setLpHarness(hid);
                          const defCmd =
                            hid === 'shell'
                              ? ''
                              : compileHarnessDefaultCommand(
                                  hid,
                                  hid,
                                  launchDefaults?.defaults
                                );
                          const defEntry = launchDefaults?.defaults[hid];
                          if (
                            !lpCommand ||
                            (LAUNCH_HARNESS_OPTIONS as readonly string[]).includes(
                              lpCommand
                            )
                          ) {
                            setLpCommand(
                              hid === 'shell'
                                ? ''
                                : defEntry?.command || defCmd
                            );
                            if (defEntry?.proxyMode === 'direct') {
                              setLpProxyMode('direct');
                              setLpProxyPresetId('');
                            }
                          }
                        }}
                      >
                        <ProgramIconCapsule
                          kind={resolveProgramIconKind({ agentKind: hid })}
                          size="xs"
                        />
                        <span>{hid}</span>
                      </button>
                    ))}
                  </div>
                  <div className="jp-OrbitClean-formGrid">
                    <input
                      type="text"
                      className="jp-OrbitClean-input"
                      placeholder={trans.__('Preset name (e.g. Claude GPU)')}
                      value={lpName}
                      onChange={e => setLpName(e.target.value)}
                    />
                    <input
                      type="text"
                      className="jp-OrbitClean-input"
                      placeholder={trans.__('Command (e.g. claude)')}
                      value={lpCommand}
                      onChange={e => setLpCommand(e.target.value)}
                    />
                    <input
                      type="text"
                      className="jp-OrbitClean-input"
                      placeholder={trans.__('Working directory (optional)')}
                      value={lpCwd}
                      onChange={e => setLpCwd(e.target.value)}
                    />
                    <select
                      className="jp-OrbitClean-select"
                      value={
                        lpProxyMode === 'custom' && lpProxyPresetId
                          ? `preset:${lpProxyPresetId}`
                          : lpProxyMode
                      }
                      onChange={e => {
                        const v = e.target.value;
                        if (v === 'inherit' || v === 'direct') {
                          setLpProxyMode(v);
                          setLpProxyPresetId('');
                        } else if (v.startsWith('preset:')) {
                          setLpProxyMode('custom');
                          setLpProxyPresetId(v.slice('preset:'.length));
                        } else {
                          setLpProxyMode('custom');
                          setLpProxyPresetId('');
                        }
                      }}
                    >
                      <option value="inherit">
                        {trans.__('Proxy: Inherit machine setting')}
                      </option>
                      <option value="direct">
                        {trans.__('Proxy: Direct (no proxy)')}
                      </option>
                      {proxies.map(pr => (
                        <option key={pr.id} value={`preset:${pr.id}`}>
                          {trans.__('Proxy: %1', pr.name)}
                        </option>
                      ))}
                      <option value="custom">
                        {trans.__('Proxy: Custom URL…')}
                      </option>
                    </select>
                  </div>
                  {lpProxyMode === 'custom' && !lpProxyPresetId && (
                    <input
                      type="text"
                      className="jp-OrbitClean-input"
                      placeholder={trans.__('Proxy URL (e.g. http://127.0.0.1:7890)')}
                      value={lpProxyUrl}
                      onChange={e => setLpProxyUrl(e.target.value)}
                    />
                  )}
                  <div className="jp-OrbitClean-formFoot">
                    <input
                      type="text"
                      className="jp-OrbitClean-input"
                      placeholder={trans.__('Alias (optional, e.g. @gpu/claude)')}
                      value={lpAlias}
                      onChange={e => setLpAlias(e.target.value)}
                    />
                    <button
                      type="button"
                      className="jp-OrbitClean-btn is-primary"
                      disabled={busyAction !== null}
                      onClick={() => void handleSavePreset()}
                    >
                      {trans.__('Save Preset')}
                    </button>
                  </div>
                </div>
              )}

              <div className="jp-OrbitClean-safetyNote">
                <span className="jp-OrbitClean-dot is-ok" />
                <span>
                  {effectiveLaunchTarget === 'local'
                    ? trans.__(
                        'Runs locally on Local Hub using only credentials already configured on this Mac.'
                      )
                    : trans.__(
                        'Runs on %1 using only credentials already configured on %1. Your Mac accounts are never copied or used automatically.',
                        hostNameOf(effectiveLaunchTarget)
                      )}
                </span>
              </div>

              <div className="jp-OrbitClean-listCard">
                {launchProfiles.map(prof => {
                  const boundProxy = prof.proxyPresetId
                    ? proxies.find(p => p.id === prof.proxyPresetId)
                    : null;
                  const targetDoc = doctorByHost[effectiveLaunchTarget];
                  const acctInfo = describeHarnessAccountOnHost(
                    prof.harness,
                    targetDoc,
                    hostNameOf(effectiveLaunchTarget),
                    effectiveLaunchTarget !== 'local',
                    trans
                  );
                  return (
                    <div key={prof.id} className="jp-OrbitClean-row">
                      <ProgramIconCapsule
                        kind={resolveProgramIconKind({
                          agentKind: prof.harness,
                          app: prof.command
                        })}
                        size="md"
                      />
                      <div className="jp-OrbitClean-rowMain">
                        <div className="jp-OrbitClean-inlineTitle">
                          <span className="jp-OrbitClean-rowTitle">
                            {prof.name}
                          </span>
                          {prof.proxyMode === 'direct' && (
                            <span className="jp-OrbitClean-subtleTag">
                              {trans.__('Direct')}
                            </span>
                          )}
                          {prof.proxyMode === 'custom' && (
                            <span className="jp-OrbitClean-subtleTag">
                              {boundProxy?.name || trans.__('Custom proxy')}
                            </span>
                          )}
                        </div>
                        <div className="jp-OrbitClean-rowMeta jp-OrbitClean-mono">
                          {[prof.command || trans.__('shell'), prof.cwd]
                            .filter(Boolean)
                            .join(' · ')}
                        </div>
                        <div className="jp-OrbitClean-accountLine">
                          <span
                            className={`jp-OrbitClean-dot ${
                              acctInfo.tone === 'ok'
                                ? 'is-ok'
                                : acctInfo.tone === 'warn'
                                  ? 'is-warn'
                                  : 'is-off'
                            }`}
                          />
                          <span>{acctInfo.text}</span>
                        </div>
                      </div>
                      <div className="jp-OrbitClean-rowActions">
                        <button
                          type="button"
                          className="jp-OrbitClean-btn"
                          onClick={() => {
                            setLpEditId(prof.builtin ? '' : prof.id);
                            setLpName(
                              prof.builtin
                                ? `${prof.name} (Copy)`
                                : prof.name
                            );
                            setLpHarness(prof.harness || 'shell');
                            setLpCommand(prof.command || '');
                            setLpCwd(prof.cwd || '');
                            setLpAlias(prof.alias || '');
                            setLpProxyMode(prof.proxyMode || 'inherit');
                            setLpProxyPresetId(prof.proxyPresetId || '');
                            setLpProxyUrl(prof.proxyUrl || '');
                            setShowAddPreset(true);
                          }}
                        >
                          {trans.__('Edit')}
                        </button>
                        <button
                          type="button"
                          className="jp-OrbitClean-btn is-primary"
                          disabled={busyAction !== null}
                          onClick={() => void handleRunPreset(prof, targetHost)}
                        >
                          {trans.__('Run on %1', hostNameOf(targetHost))}
                        </button>
                        {!prof.builtin && (
                          <button
                            type="button"
                            className="jp-OrbitClean-ghostBtn"
                            title={trans.__('Delete')}
                            onClick={() => {
                              void deleteLaunchProfileApi(
                                serverSettings,
                                prof.id
                              ).then(() => loadGlobalState());
                            }}
                          >
                            {'×'}
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          )}

          {/* ===============================================================
              5. MACHINE SETTINGS VIEW (Calm macOS / Linear Settings Style)
             =============================================================== */}
          {section === 'machine' && (
            <>
              <div className="jp-OrbitClean-header">
                <div>
                  <h1 className="jp-OrbitClean-title">{currentMachineName}</h1>
                  <p className="jp-OrbitClean-sub">
                    {machineDoctor
                      ? `${machineDoctor.host.user}@${machineDoctor.host.hostname} · ${machineDoctor.host.os}/${machineDoctor.host.arch}`
                      : trans.__('Loading machine details…')}
                  </p>
                  <div className="jp-OrbitClean-pathNote">
                    {trans.__(
                      'Inspects ~/.claude, ~/.codex, ~/.gemini, ~/.config/opencode & ~/.orbitterm/agent-env.sh'
                    )}
                  </div>
                </div>
                <div className="jp-OrbitClean-headerRight">
                  <button
                    type="button"
                    className="jp-OrbitClean-btn"
                    disabled={loadingMachine}
                    onClick={() => void loadMachineState(selectedMachineId, true)}
                  >
                    {loadingMachine ? trans.__('Refreshing…') : trans.__('Refresh')}
                  </button>
                </div>
              </div>

              {/* Clean 3-Row Settings Card: Proxy, Gateway, Account */}
              <div className="jp-OrbitClean-listCard">
                <div className="jp-OrbitClean-listHead">
                  <span>{trans.__('Network & Shared Config')}</span>
                </div>

                {/* Row 1: Proxy */}
                <div className="jp-OrbitClean-row">
                  <div className="jp-OrbitClean-rowMain">
                    <div className="jp-OrbitClean-rowTitle">
                      {trans.__('Proxy')}
                    </div>
                    <div className="jp-OrbitClean-rowMeta jp-OrbitClean-mono">
                      {machineProxy?.mode === 'direct'
                        ? trans.__('Direct (no proxy)')
                        : machineProxy?.managed.httpsProxy ||
                          machineProxy?.env.httpsProxy ||
                          trans.__('System default')}
                    </div>
                  </div>
                  <div className="jp-OrbitClean-rowActions">
                    <select
                      className="jp-OrbitClean-select"
                      value={pickProxyId}
                      onChange={e => setPickProxyId(e.target.value)}
                    >
                      <option value="__direct__">
                        {trans.__('Direct (no proxy)')}
                      </option>
                      {proxies.map(pr => (
                        <option key={pr.id} value={pr.id}>
                          {pr.name}
                        </option>
                      ))}
                      <option value="__clear__">
                        {trans.__('Reset to OS default')}
                      </option>
                    </select>
                    <button
                      type="button"
                      className="jp-OrbitClean-btn"
                      disabled={busyAction !== null}
                      onClick={() =>
                        void handleTestProxy(selectedMachineId, {
                          mode: 'current'
                        })
                      }
                    >
                      {trans.__('Test')}
                    </button>
                    <button
                      type="button"
                      className="jp-OrbitClean-btn is-primary"
                      disabled={busyAction !== null}
                      onClick={() => {
                        if (pickProxyId === '__direct__') {
                          void handleApplyProxy([selectedMachineId], {
                            mode: 'direct',
                            label: trans.__('Direct (no proxy)')
                          });
                        } else if (pickProxyId === '__clear__') {
                          void handleApplyProxy([selectedMachineId], {
                            mode: 'clear',
                            label: trans.__('OS default')
                          });
                        } else {
                          const found = proxies.find(p => p.id === pickProxyId);
                          void handleApplyProxy([selectedMachineId], {
                            mode: 'proxy',
                            presetId: pickProxyId,
                            label: found?.name || trans.__('Proxy')
                          });
                        }
                      }}
                    >
                      {trans.__('Apply')}
                    </button>
                  </div>
                </div>

                {/* Row 2: Gateway */}
                <div className="jp-OrbitClean-row">
                  <div className="jp-OrbitClean-rowMain">
                    <div className="jp-OrbitClean-rowTitle">
                      {trans.__('Gateway')}
                    </div>
                    <div className="jp-OrbitClean-rowMeta">
                      {gateways.length > 0
                        ? trans.__('Apply a saved API gateway from your Library.')
                        : trans.__('No saved gateways yet.')}
                    </div>
                  </div>
                  <div className="jp-OrbitClean-rowActions">
                    {gateways.length > 0 ? (
                      <>
                        <select
                          className="jp-OrbitClean-select"
                          value={pickGatewayId || gateways[0].id}
                          onChange={e => setPickGatewayId(e.target.value)}
                        >
                          {gateways.map(gw => (
                            <option key={gw.id} value={gw.id}>
                              {gw.name}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          className="jp-OrbitClean-btn"
                          disabled={busyAction !== null}
                          onClick={() => {
                            const gw = gateways.find(
                              g => g.id === (pickGatewayId || gateways[0].id)
                            );
                            if (gw) {
                              void handleApplyGateway(gw, [selectedMachineId]);
                            }
                          }}
                        >
                          {trans.__('Apply')}
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="jp-OrbitClean-btn"
                        onClick={() => {
                          setShowAddGateway(true);
                          setSection('gateways');
                        }}
                      >
                        {trans.__('Add Gateway →')}
                      </button>
                    )}
                  </div>
                </div>

                {/* Row 3: Account Vault */}
                <div className="jp-OrbitClean-row">
                  <div className="jp-OrbitClean-rowMain">
                    <div className="jp-OrbitClean-rowTitle">
                      {trans.__('Account')}
                    </div>
                    <div className="jp-OrbitClean-rowMeta">
                      {accounts.length > 0
                        ? trans.__('Apply a saved account from your Vault.')
                        : trans.__('Save an account in Library to reuse it here.')}
                    </div>
                  </div>
                  <div className="jp-OrbitClean-rowActions">
                    {accounts.length > 0 ? (
                      (() => {
                        const selectedAcct = accounts.find(
                          a => a.id === (pickAccountId || accounts[0].id)
                        );
                        const blocked =
                          !isLocalMachine &&
                          Boolean(selectedAcct?.hasOAuth) &&
                          selectedAcct?.remoteSafe === false;
                        return (
                          <>
                            <select
                              className="jp-OrbitClean-select"
                              value={pickAccountId || accounts[0].id}
                              onChange={e => setPickAccountId(e.target.value)}
                            >
                              {accounts.map(a => (
                                <option key={a.id} value={a.id}>
                                  {a.hasOAuth && a.remoteSafe === false
                                    ? `${a.agentId} · ${a.name} (${trans.__('local only')})`
                                    : `${a.agentId} · ${a.name}`}
                                </option>
                              ))}
                            </select>
                            <button
                              type="button"
                              className="jp-OrbitClean-btn"
                              disabled={busyAction !== null || blocked}
                              title={
                                blocked
                                  ? trans.__(
                                      'Personal OAuth accounts cannot be copied to remote hosts.'
                                    )
                                  : undefined
                              }
                              onClick={() => {
                                if (selectedAcct) {
                                  void handleDeployAccount(selectedAcct, [
                                    selectedMachineId
                                  ]);
                                }
                              }}
                            >
                              {blocked
                                ? trans.__('Local only')
                                : trans.__('Apply')}
                            </button>
                          </>
                        );
                      })()
                    ) : (
                      <button
                        type="button"
                        className="jp-OrbitClean-btn"
                        onClick={() => setSection('accounts')}
                      >
                        {trans.__('Open Accounts →')}
                      </button>
                    )}
                  </div>
                </div>
              </div>

              {proxyTest && proxyTest.nodeId === selectedMachineId && (
                <div className="jp-OrbitClean-listCard">
                  {proxyTest.results.map(item => (
                    <div key={item.name} className="jp-OrbitClean-row is-tight">
                      <div className="jp-OrbitClean-inlineTitle">
                        <span
                          className={`jp-OrbitClean-dot ${
                            item.reachable
                              ? 'is-ok'
                              : item.blockedByProxy
                                ? 'is-warn'
                                : 'is-err'
                          }`}
                        />
                        <span>{item.name}</span>
                      </div>
                      <span className="jp-OrbitClean-muted">
                        {`${item.detail} · ${item.latencyMs}ms`}
                      </span>
                    </div>
                  ))}
                </div>
              )}

              {/* Installed Agents (Clean, Focused List) */}
              {machineDoctor && (
                <div className="jp-OrbitClean-listCard">
                  <div className="jp-OrbitClean-listHead">
                    <span>
                      {trans.__(
                        'Installed Agents (%1)',
                        installedMachineAgents.length
                      )}
                    </span>
                    {isLocalMachine && (
                      <button
                        type="button"
                        className="jp-OrbitClean-linkBtn"
                        onClick={() => setShowMcpPanel(v => !v)}
                      >
                        {showMcpPanel
                          ? trans.__('Hide MCP setup')
                          : trans.__('MCP setup')}
                      </button>
                    )}
                  </div>

                  {installedMachineAgents.length === 0 ? (
                    <div className="jp-OrbitClean-row">
                      <span className="jp-OrbitClean-muted">
                        {trans.__(
                          'No AI coding agents installed on this machine yet.'
                        )}
                      </span>
                    </div>
                  ) : (
                    installedMachineAgents.map(agent => {
                      const canSync =
                        !isLocalMachine &&
                        agent.status === 'needs_auth' &&
                        syncableLocalAgents.some(la => la.id === agent.id);
                      const loginCmd = isLocalMachine
                        ? agent.loginCmd
                        : agent.loginCmdRemote || agent.loginCmd;
                      const subtitle = [
                        agent.auth.account,
                        agent.auth.model,
                        agent.auth.baseUrl
                      ]
                        .filter(Boolean)
                        .join(' · ');
                      return (
                        <div key={agent.id} className="jp-OrbitClean-row">
                          <ProgramIconCapsule
                            kind={resolveProgramIconKind({
                              agentKind: agent.id
                            })}
                            size="md"
                          />
                          <div className="jp-OrbitClean-rowMain">
                            <div className="jp-OrbitClean-inlineTitle">
                              <span className="jp-OrbitClean-rowTitle">
                                {agent.name}
                              </span>
                              {agent.version && (
                                <span className="jp-OrbitClean-muted">
                                  {`v${agent.version}`}
                                </span>
                              )}
                              <span className="jp-OrbitClean-statusText">
                                <span
                                  className={`jp-OrbitClean-dot ${
                                    agent.status === 'ready'
                                      ? 'is-ok'
                                      : 'is-warn'
                                  }`}
                                />
                                {agent.status === 'ready'
                                  ? trans.__('Ready')
                                  : trans.__('Needs sign-in')}
                              </span>
                            </div>
                            <div className="jp-OrbitClean-rowMeta">
                              {subtitle || trans.__('Not signed in yet')}
                            </div>
                          </div>
                          <div className="jp-OrbitClean-rowActions">
                            {canSync && (
                              <button
                                type="button"
                                className="jp-OrbitClean-btn is-primary"
                                disabled={busyAction !== null}
                                title={trans.__(
                                  'Copies only Local Hub API gateway / key config. Personal OAuth accounts are automatically stripped.'
                                )}
                                onClick={() => {
                                  setBusyAction(`sync:${agent.id}`);
                                  void syncLocalAgentToNode(serverSettings, {
                                    agentId: agent.id,
                                    node: selectedMachineId
                                  })
                                    .then(async res => {
                                      if (!res.ok) {
                                        throw new Error(
                                          res.error || trans.__('Sync failed')
                                        );
                                      }
                                      invalidateNodeHarnessesCache(
                                        selectedMachineId
                                      );
                                      await loadMachineState(
                                        selectedMachineId,
                                        true
                                      );
                                      const stripped =
                                        (res.strippedOAuth?.length ?? 0) > 0;
                                      setStatusBanner({
                                        kind: 'ok',
                                        text: stripped
                                          ? trans.__(
                                              'Copied %1 API config to %2 (personal OAuth automatically stripped).',
                                              agent.name,
                                              currentMachineName
                                            )
                                          : trans.__(
                                              'Copied %1 API config to %2.',
                                              agent.name,
                                              currentMachineName
                                            )
                                      });
                                    })
                                    .catch(err => {
                                      setStatusBanner({
                                        kind: 'error',
                                        text:
                                          err instanceof Error
                                            ? err.message
                                            : String(err)
                                      });
                                    })
                                    .finally(() => setBusyAction(null));
                                }}
                              >
                                {trans.__('Copy API Config')}
                              </button>
                            )}
                            <button
                              type="button"
                              className={`jp-OrbitClean-btn ${
                                agent.status === 'ready' ? 'is-primary' : ''
                              }`}
                              disabled={busyAction !== null}
                              onClick={() =>
                                void handleLaunchCommand(
                                  selectedMachineId,
                                  agent.status === 'ready'
                                    ? agent.cli
                                    : loginCmd,
                                  `agent:${agent.id}`,
                                  agent.name
                                )
                              }
                            >
                              {agent.status === 'ready'
                                ? trans.__('Launch')
                                : trans.__('Sign in')}
                            </button>
                          </div>
                        </div>
                      );
                    })
                  )}

                  {/* Collapsible Uninstalled Agents */}
                  {uninstalledMachineAgents.length > 0 && (
                    <div className="jp-OrbitClean-collapseSection">
                      <button
                        type="button"
                        className="jp-OrbitClean-collapseToggle"
                        onClick={() => setShowUninstalled(v => !v)}
                      >
                        <span>
                          {trans.__(
                            'Available to install (%1)',
                            uninstalledMachineAgents.length
                          )}
                        </span>
                        <span>{showUninstalled ? '▾' : '▸'}</span>
                      </button>
                      {showUninstalled &&
                        uninstalledMachineAgents.map(agent => {
                          const installKey = `install:${agent.id}`;
                          return (
                            <div
                              key={agent.id}
                              className="jp-OrbitClean-row is-tight"
                            >
                              <ProgramIconCapsule
                                kind={resolveProgramIconKind({
                                  agentKind: agent.id
                                })}
                                size="sm"
                                muted
                              />
                              <div className="jp-OrbitClean-rowMain">
                                <div className="jp-OrbitClean-rowTitle">
                                  {agent.name}
                                </div>
                                <div
                                  className="jp-OrbitClean-rowMeta jp-OrbitClean-mono"
                                  title={agent.installCmd}
                                >
                                  {agent.installCmd}
                                </div>
                              </div>
                              <div className="jp-OrbitClean-rowActions">
                                <button
                                  type="button"
                                  className="jp-OrbitClean-btn"
                                  title={trans.__('Copy install command')}
                                  onClick={() => {
                                    void navigator.clipboard
                                      ?.writeText(agent.installCmd)
                                      .then(() => {
                                        setStatusBanner({
                                          kind: 'ok',
                                          text: trans.__(
                                            'Copied install command for %1.',
                                            agent.name
                                          )
                                        });
                                      });
                                  }}
                                >
                                  {trans.__('Copy')}
                                </button>
                                <button
                                  type="button"
                                  className="jp-OrbitClean-btn"
                                  title={trans.__(
                                    'Open terminal on %1 and run: %2',
                                    currentMachineName,
                                    agent.installCmd
                                  )}
                                  onClick={() =>
                                    void handleLaunchCommand(
                                      selectedMachineId,
                                      agent.installCmd,
                                      installKey,
                                      `${agent.name} install`
                                    )
                                  }
                                >
                                  {trans.__('Term')}
                                </button>
                                <button
                                  type="button"
                                  className="jp-OrbitClean-btn is-primary"
                                  disabled={
                                    busyAction !== null ||
                                    activeInstallJob?.status === 'running'
                                  }
                                  title={trans.__(
                                    'Install %1 silently in the background on %2 (no terminal window)',
                                    agent.name,
                                    currentMachineName
                                  )}
                                  onClick={() => {
                                    setSection('batch');
                                    setBatchNodesAll(false);
                                    setBatchSelectedNodes(
                                      new Set([selectedMachineId])
                                    );
                                    setBatchSelectedAgents(
                                      new Set([agent.id])
                                    );
                                    void handleStartBackgroundInstall({
                                      nodeIds: [selectedMachineId],
                                      agentIds: [agent.id],
                                      skipExisting: false,
                                      actionKey: installKey
                                    });
                                  }}
                                >
                                  {busyAction === installKey
                                    ? trans.__('Starting…')
                                    : trans.__('Install')}
                                </button>
                              </div>
                            </div>
                          );
                        })}
                    </div>
                  )}
                </div>
              )}

              {/* Optional Local MCP Setup Drawer */}
              {isLocalMachine && showMcpPanel && (
                <div className="jp-OrbitClean-formCard">
                  <div className="jp-OrbitClean-rowTitle">
                    {trans.__('OrbitTerm MCP & Skill (24 tools)')}
                  </div>
                  {mcpCmd && (
                    <div className="jp-OrbitClean-rowMeta jp-OrbitClean-mono">
                      {mcpCmd}
                    </div>
                  )}
                  <div className="jp-OrbitClean-rowActions">
                    <button
                      type="button"
                      className="jp-OrbitClean-btn is-primary"
                      disabled={busyAction !== null}
                      onClick={() => {
                        setBusyAction('mcp-cfg');
                        void applyHarnessSetup(serverSettings, {
                          action: 'configure',
                          harnesses: Array.from(selectedMcp),
                          installSkill: true
                        })
                          .then(async () => {
                            await loadMachineState('local', true);
                            setStatusBanner({
                              kind: 'ok',
                              text: trans.__('Configured OrbitTerm MCP + Skill.')
                            });
                          })
                          .finally(() => setBusyAction(null));
                      }}
                    >
                      {trans.__('Configure MCP + Skill')}
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </main>
    </div>
  );
}

/**
 * Clean, spacious main-area Agent Studio tab organizing shared Library
 * resources (Proxies, Gateways, Accounts, Launch Presets) alongside
 * per-machine settings and installed agents.
 */
export class AgentStudioWidget extends ReactWidget {
  constructor(
    serverSettings: ServerConnection.ISettings,
    actions: IAgentStudioActions,
    translator?: ITranslator
  ) {
    super();
    this._serverSettings = serverSettings;
    this._actions = actions;
    this._trans = (translator ?? nullTranslator).load('jupyterlab');
    this.id = 'jp-orbit-agent-studio';
    this.title.label = this._trans.__('Agent Studio');
    this.title.caption = this._trans.__(
      'Agent Studio — Proxies, Gateways, Accounts & Machines'
    );
    this.title.icon = orbitAgentStudioIcon;
    this.title.closable = true;
    this.addClass('jp-OrbitStudio-widget');
  }

  focusTarget(nodeId?: string, tab?: AgentStudioTab): void {
    if (nodeId) {
      this._focusNodeId = nodeId;
    }
    if (tab) {
      this._focusTab = tab;
    }
    this._focusNonce += 1;
    this.update();
  }

  protected onAfterShow(msg: Message): void {
    super.onAfterShow(msg);
    this.update();
  }

  render(): React.ReactElement {
    return (
      <AgentStudioPanel
        serverSettings={this._serverSettings}
        actions={this._actions}
        trans={this._trans}
        focusNodeId={this._focusNodeId}
        focusTab={this._focusTab}
        focusNonce={this._focusNonce}
      />
    );
  }

  private _serverSettings: ServerConnection.ISettings;
  private _actions: IAgentStudioActions;
  private _trans: TranslationBundle;
  private _focusNodeId = 'local';
  private _focusTab: AgentStudioTab = 'proxy';
  private _focusNonce = 0;
}

/**
 * Standalone left Activity Bar shortcut panel for Agent Studio so users can
 * jump straight into fleet-wide Batch Deploy, Global Defaults, Proxies,
 * Gateways, Accounts, and Launch Presets from one dedicated icon.
 */
export class AgentStudioSidebarWidget extends ReactWidget {
  constructor(
    serverSettings: ServerConnection.ISettings,
    onOpenStudio: (nodeId?: string, tab?: AgentStudioTab) => Promise<void>,
    translator?: ITranslator
  ) {
    super();
    this._serverSettings = serverSettings;
    this._onOpenStudio = onOpenStudio;
    this._trans = (translator ?? nullTranslator).load('jupyterlab');
    this.id = 'jp-orbit-agent-studio-sidebar';
    this.title.icon = orbitAgentStudioIcon;
    this.title.caption = this._trans.__(
      'Agent Studio — Fleet Batch Deploy & Global Config'
    );
    this.addClass('jp-OrbitStudioSidebar-widget');
  }

  protected onAfterShow(msg: Message): void {
    super.onAfterShow(msg);
    this.update();
  }

  render(): React.ReactElement {
    return (
      <AgentStudioSidebarPanel
        serverSettings={this._serverSettings}
        onOpenStudio={this._onOpenStudio}
        trans={this._trans}
      />
    );
  }

  private _serverSettings: ServerConnection.ISettings;
  private _onOpenStudio: (nodeId?: string, tab?: AgentStudioTab) => Promise<void>;
  private _trans: TranslationBundle;
}

function AgentStudioSidebarPanel(props: {
  serverSettings: ServerConnection.ISettings;
  onOpenStudio: (nodeId?: string, tab?: AgentStudioTab) => Promise<void>;
  trans: TranslationBundle;
}): React.ReactElement {
  const { serverSettings, onOpenStudio, trans } = props;
  const [nodes, setNodes] = useState<IRemoteNodeInfo[]>([]);

  useEffect(() => {
    let cancelled = false;
    void fetchRemoteNodes(serverSettings)
      .then(list => {
        if (!cancelled) {
          setNodes(list);
        }
      })
      .catch(() => {
        // Silent fallback.
      });
    return () => {
      cancelled = true;
    };
  }, [serverSettings]);

  const onlineRemote = nodes.filter(n => n.online);

  return (
    <div className="jp-OrbitStudioSidebar">
      <div className="jp-OrbitStudioSidebar-fallback">
        <div className="jp-OrbitStudioSidebar-title">
          {trans.__('Agent Studio')}
        </div>
        <div className="jp-OrbitStudioSidebar-sub">
          {trans.__(
            'Opens directly in the main workspace (%1 online node(s)) so there is only one clean navigation menu.',
            onlineRemote.length + 1
          )}
        </div>
        <button
          type="button"
          className="jp-OrbitClean-btn is-primary"
          onClick={() => void onOpenStudio(undefined, 'overview')}
        >
          {trans.__('Open Agent Studio')}
        </button>
      </div>
    </div>
  );
}
