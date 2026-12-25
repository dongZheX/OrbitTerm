// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { Dialog } from '@jupyterlab/apputils';
import type { ServerConnection } from '@jupyterlab/services';
import type { TranslationBundle } from '@jupyterlab/translation';
import { Widget } from '@lumino/widgets';
import type {
  IAccountProfileItem,
  IAgentDoctorItem,
  IAgentDoctorProvider,
  IAgentDoctorResponse,
  IRemoteNodeInfo
} from './agentapi';
import {
  applyHarnessSetup,
  configureAgentProviderApi,
  fetchAccountProfiles,
  fetchAgentDoctor,
  fetchHarnessSetupStatus,
  fetchRemoteNodes,
  mutateAccountProfile,
  testAgentEndpointApi
} from './agentapi';
import {
  createProgramIconElement,
  resolveProgramIconKind
} from './programicons';

export interface IAgentDoctorDialogOptions {
  initialNodeId?: string;
  onLaunchCommand?: (nodeId: string, command: string) => Promise<void>;
}

type DoctorTab = 'agents' | 'providers' | 'profiles';

const CONFIGURABLE_AGENTS = [
  'claude',
  'codex',
  'opencode',
  'gemini',
  'aider'
] as const;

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

function formatAuthMethod(method: string, trans: TranslationBundle): string {
  switch (method) {
    case 'oauth':
      return trans.__('OAuth Account');
    case 'api_key':
      return trans.__('API Key');
    case 'api_key_helper':
      return trans.__('API Key Helper');
    case 'custom_provider':
      return trans.__('Custom Provider');
    case 'local_session':
      return trans.__('Local Session');
    default:
      return trans.__('Not Signed In');
  }
}

class HarnessSetupDialogBody extends Widget {
  constructor(
    serverSettings: ServerConnection.ISettings,
    trans: TranslationBundle,
    options?: IAgentDoctorDialogOptions
  ) {
    super();
    this._settings = serverSettings;
    this._trans = trans;
    this._nodeId = options?.initialNodeId?.trim() || 'local';
    this._onLaunchCommand = options?.onLaunchCommand;
    this.addClass('jp-OrbitAlertDialog');
    this.addClass('jp-OrbitHarnessDialog');
    this.addClass('jp-OrbitDoctorDialog');

    // Top bar: Machine Selector + Mode Tabs + Rescan
    const topBar = document.createElement('div');
    topBar.className = 'jp-OrbitDoctor-topBar';

    const nodeWrap = document.createElement('div');
    nodeWrap.className = 'jp-OrbitDoctor-nodeWrap';
    const nodeLabel = document.createElement('span');
    nodeLabel.className = 'jp-OrbitDoctor-nodeLbl';
    nodeLabel.textContent = trans.__('Host');
    this._nodeSelect = document.createElement('select');
    this._nodeSelect.className = 'jp-OrbitDoctor-select';
    const localOpt = document.createElement('option');
    localOpt.value = 'local';
    localOpt.textContent = trans.__('Local Hub');
    this._nodeSelect.appendChild(localOpt);
    this._nodeSelect.addEventListener('change', () => {
      this._nodeId = this._nodeSelect.value || 'local';
      void this._loadDoctor(false);
    });
    nodeWrap.appendChild(nodeLabel);
    nodeWrap.appendChild(this._nodeSelect);

    const rightBtns = document.createElement('div');
    rightBtns.className = 'jp-OrbitDoctor-topBtns';

    const tabWrap = document.createElement('div');
    tabWrap.className = 'jp-OrbitDoctor-tabs';

    this._agentsTabBtn = document.createElement('button');
    this._agentsTabBtn.type = 'button';
    this._agentsTabBtn.className = 'jp-OrbitDoctor-tab is-active';
    this._agentsTabBtn.textContent = trans.__('Agents');
    this._agentsTabBtn.addEventListener('click', () => {
      this._setTab('agents');
    });

    this._providersTabBtn = document.createElement('button');
    this._providersTabBtn.type = 'button';
    this._providersTabBtn.className = 'jp-OrbitDoctor-tab';
    this._providersTabBtn.textContent = trans.__('Base URL & Keys');
    this._providersTabBtn.addEventListener('click', () => {
      this._setTab('providers');
    });

    this._profilesTabBtn = document.createElement('button');
    this._profilesTabBtn.type = 'button';
    this._profilesTabBtn.className = 'jp-OrbitDoctor-tab';
    this._profilesTabBtn.textContent = trans.__('Profiles');
    this._profilesTabBtn.addEventListener('click', () => {
      this._setTab('profiles');
    });

    tabWrap.appendChild(this._agentsTabBtn);
    tabWrap.appendChild(this._providersTabBtn);
    tabWrap.appendChild(this._profilesTabBtn);

    this._rescanBtn = document.createElement('button');
    this._rescanBtn.type = 'button';
    this._rescanBtn.className = 'jp-OrbitAlertDialog-inlineBtn';
    this._rescanBtn.textContent = trans.__('↻ Rescan');
    this._rescanBtn.addEventListener('click', () => {
      void this._loadDoctor(true);
    });

    rightBtns.appendChild(tabWrap);
    rightBtns.appendChild(this._rescanBtn);
    topBar.appendChild(nodeWrap);
    topBar.appendChild(rightBtns);
    this.node.appendChild(topBar);

    // Account Identity & KPI Strip
    this._summaryEl = document.createElement('div');
    this._summaryEl.className = 'jp-OrbitDoctor-summary';
    this._summaryEl.textContent = trans.__(
      'Inspecting installed AI agents, accounts, and API-key configuration…'
    );
    this.node.appendChild(this._summaryEl);

    // Scrollable main content container
    this._listEl = document.createElement('div');
    this._listEl.className = 'jp-OrbitDoctor-list';
    this.node.appendChild(this._listEl);

    // Local-only MCP Batch Config Footer
    this._mcpFooter = document.createElement('div');
    this._mcpFooter.className = 'jp-OrbitDoctor-mcpFooter';

    this._cmdEl = document.createElement('code');
    this._cmdEl.className = 'jp-OrbitNodesDialog-tunnelCmd';
    this._cmdEl.textContent = trans.__('Detecting jlab MCP binary…');
    this._mcpFooter.appendChild(this._cmdEl);

    const skillRow = document.createElement('label');
    skillRow.className = 'jp-OrbitHarnessDialog-skillToggle';
    this._skillCheckbox = document.createElement('input');
    this._skillCheckbox.type = 'checkbox';
    this._skillCheckbox.checked = true;
    const skillText = document.createElement('span');
    skillText.textContent = trans.__(
      'Also install orbitterm Skill (SKILL.md) with 21 native MCP tools'
    );
    skillRow.appendChild(this._skillCheckbox);
    skillRow.appendChild(skillText);
    this._mcpFooter.appendChild(skillRow);

    const actionsRow = document.createElement('div');
    actionsRow.className = 'jp-OrbitHarnessDialog-actions';

    this._configureBtn = document.createElement('button');
    this._configureBtn.type = 'button';
    this._configureBtn.className =
      'jp-OrbitAlertDialog-inlineBtn jp-mod-primary';
    this._configureBtn.textContent = trans.__('Configure Selected MCP + Skill');
    this._configureBtn.addEventListener('click', () => {
      void this._handleApply('configure');
    });

    this._removeBtn = document.createElement('button');
    this._removeBtn.type = 'button';
    this._removeBtn.className = 'jp-OrbitAlertDialog-inlineBtn';
    this._removeBtn.textContent = trans.__('Remove Selected MCP');
    this._removeBtn.addEventListener('click', () => {
      void this._handleApply('uninstall');
    });

    actionsRow.appendChild(this._configureBtn);
    actionsRow.appendChild(this._removeBtn);
    this._mcpFooter.appendChild(actionsRow);
    this.node.appendChild(this._mcpFooter);

    this._statusEl = document.createElement('div');
    this._statusEl.className = 'jp-OrbitAlertDialog-status';
    this.node.appendChild(this._statusEl);

    void this._init();
  }

  private async _init(): Promise<void> {
    const [nodes, setupData, profData] = await Promise.all([
      fetchRemoteNodes(this._settings).catch(() => [] as IRemoteNodeInfo[]),
      fetchHarnessSetupStatus(this._settings).catch(() => null),
      fetchAccountProfiles(this._settings).catch(() => null)
    ]);

    if (setupData) {
      this._cmdEl.textContent = `MCP (21 tools): ${setupData.jlabCommand.join(' ')}`;
    }
    if (profData?.ok) {
      this._profiles = profData.profiles;
    }

    this._populateNodeSelect(nodes);
    await this._loadDoctor(false);
  }

  private _populateNodeSelect(nodes: IRemoteNodeInfo[]): void {
    this._nodeSelect.textContent = '';
    const localOpt = document.createElement('option');
    localOpt.value = 'local';
    localOpt.textContent = this._trans.__('Local Hub');
    this._nodeSelect.appendChild(localOpt);

    let hasTarget = this._nodeId === 'local';
    for (const rn of nodes) {
      if (!rn.online && rn.id !== this._nodeId) {
        continue;
      }
      const opt = document.createElement('option');
      opt.value = rn.id;
      opt.textContent = `${rn.name || rn.id}${rn.online ? '' : ` (${this._trans.__('offline')})`}`;
      this._nodeSelect.appendChild(opt);
      if (rn.id === this._nodeId) {
        hasTarget = true;
      }
    }
    if (!hasTarget && this._nodeId !== 'local') {
      const extra = document.createElement('option');
      extra.value = this._nodeId;
      extra.textContent = this._nodeId;
      this._nodeSelect.appendChild(extra);
    }
    this._nodeSelect.value = this._nodeId;
  }

  private _setTab(tab: DoctorTab): void {
    this._activeTab = tab;
    this._agentsTabBtn.classList.toggle('is-active', tab === 'agents');
    this._providersTabBtn.classList.toggle('is-active', tab === 'providers');
    this._profilesTabBtn.classList.toggle('is-active', tab === 'profiles');
    this._setStatus('');
    this._renderBody();
  }

  private _setStatus(msg: string, kind: 'normal' | 'ok' | 'error' = 'normal') {
    this._statusEl.textContent = msg;
    this._statusEl.className =
      kind === 'ok'
        ? 'jp-OrbitAlertDialog-status jp-mod-ok'
        : kind === 'error'
          ? 'jp-OrbitAlertDialog-status jp-mod-error'
          : 'jp-OrbitAlertDialog-status';
  }

  private async _loadDoctor(forceRefresh: boolean): Promise<void> {
    this._rescanBtn.disabled = true;
    this._setStatus('');
    this._summaryEl.textContent =
      this._nodeId === 'local'
        ? this._trans.__('Scanning local account agents, logins & API keys…')
        : this._trans.__(
            'Probing remote node %1 (read-only, keys masked on host)…',
            this._nodeId
          );
    this._listEl.textContent = '';
    try {
      const [data, profRes] = await Promise.all([
        fetchAgentDoctor(this._settings, this._nodeId, forceRefresh),
        fetchAccountProfiles(this._settings).catch(() => null)
      ]);
      if (!data.ok) {
        throw new Error(
          data.error || this._trans.__('Agent Doctor scan failed')
        );
      }
      this._doctorData = data;
      if (profRes?.ok) {
        this._profiles = profRes.profiles;
      }
      this._initMcpSelection(data.agents);
      this._renderSummary(data);
      this._renderBody();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this._summaryEl.textContent = this._trans.__(
        'Unable to inspect host %1',
        this._nodeId
      );
      this._setStatus(msg, 'error');
    } finally {
      this._rescanBtn.disabled = false;
    }
  }

  private _initMcpSelection(agents: IAgentDoctorItem[]): void {
    this._selected.clear();
    for (const a of agents) {
      if (a.supportsMcp && (a.installed || a.mcpConfigured)) {
        this._selected.add(a.id);
      }
    }
    if (this._selected.size === 0) {
      for (const a of agents.filter(x => x.supportsMcp).slice(0, 3)) {
        this._selected.add(a.id);
      }
    }
  }

  private _renderSummary(data: IAgentDoctorResponse): void {
    this._summaryEl.textContent = '';

    const identity = document.createElement('div');
    identity.className = 'jp-OrbitDoctor-identity';
    const userStrong = document.createElement('strong');
    userStrong.textContent = `${data.host.user}@${data.host.hostname}`;
    const hostMeta = document.createElement('span');
    hostMeta.className = 'jp-OrbitDoctor-hostMeta';
    hostMeta.textContent = `${data.host.os}/${data.host.arch} · ${data.host.home}`;
    identity.appendChild(userStrong);
    identity.appendChild(hostMeta);

    const pills = document.createElement('div');
    pills.className = 'jp-OrbitDoctor-kpiPills';
    const addPill = (text: string, cls = '') => {
      const p = document.createElement('span');
      p.className = `jp-OrbitDoctor-kpi ${cls}`.trim();
      p.textContent = text;
      pills.appendChild(p);
    };
    addPill(
      this._trans.__(
        '%1/%2 Installed',
        data.summary.installed,
        data.summary.total
      )
    );
    addPill(this._trans.__('%1 Ready', data.summary.ready), 'is-ok');
    if (data.summary.needsAuth > 0) {
      addPill(
        this._trans.__('%1 Needs Auth', data.summary.needsAuth),
        'is-warn'
      );
    }
    addPill(
      this._trans.__('%1 Keys', data.summary.providersConfigured),
      'is-info'
    );
    addPill(
      this._trans.__('%1 MCP', data.summary.mcpConfigured),
      data.summary.mcpConfigured > 0 ? 'is-ok' : ''
    );

    this._summaryEl.appendChild(identity);
    this._summaryEl.appendChild(pills);

    this._agentsTabBtn.textContent = this._trans.__(
      'Agents (%1)',
      data.summary.installed
    );
    this._providersTabBtn.textContent = this._trans.__(
      'Base URL & Keys (%1)',
      data.summary.providersConfigured
    );
    this._profilesTabBtn.textContent = this._trans.__(
      'Profiles (%1)',
      this._profiles.length
    );
  }

  private _openBaseUrlConfigFor(agent: IAgentDoctorItem): void {
    this._cfgTargets.clear();
    if ((CONFIGURABLE_AGENTS as readonly string[]).includes(agent.id)) {
      this._cfgTargets.add(agent.id);
    } else {
      this._cfgTargets.add('claude');
    }
    if (agent.auth.baseUrl) {
      this._cfgBaseUrl = agent.auth.baseUrl;
    }
    if (agent.auth.model) {
      this._cfgModel = agent.auth.model;
    }
    this._cfgApiKey = '';
    this._cfgTestResult = null;
    this._setTab('providers');
  }

  private _renderBody(): void {
    this._listEl.textContent = '';
    const data = this._doctorData;
    const isLocal = this._nodeId === 'local';
    this._mcpFooter.style.display =
      isLocal && this._activeTab === 'agents' ? '' : 'none';

    if (!data) {
      return;
    }

    if (this._activeTab === 'agents') {
      for (const agent of data.agents) {
        this._listEl.appendChild(this._buildAgentCard(agent, isLocal));
      }
      return;
    }

    if (this._activeTab === 'providers') {
      this._listEl.appendChild(this._buildBaseUrlConfigurator());

      const note = document.createElement('div');
      note.className = 'jp-OrbitDoctor-secNote';
      note.textContent = this._trans.__(
        'All keys are written atomically with mode 0600 (.orbitterm.bak backup) and masked before display. Remote pushes use HTTPS/WS JSON body (never shell argv).'
      );
      this._listEl.appendChild(note);

      const configured = data.providers.filter(
        p => p.configured || Boolean(p.baseUrl)
      );
      const missing = data.providers.filter(p => !p.configured && !p.baseUrl);

      if (configured.length > 0) {
        const secTitle = document.createElement('div');
        secTitle.className = 'jp-OrbitDoctor-secTitle';
        secTitle.textContent = this._trans.__(
          'Active Providers & Keys on %1 (%2)',
          this._nodeId,
          configured.length
        );
        this._listEl.appendChild(secTitle);
        for (const p of configured) {
          this._listEl.appendChild(this._buildProviderRow(p));
        }
      }

      if (missing.length > 0) {
        const secTitle = document.createElement('div');
        secTitle.className = 'jp-OrbitDoctor-secTitle is-muted';
        secTitle.textContent = this._trans.__(
          'Not Configured (%1)',
          missing.length
        );
        this._listEl.appendChild(secTitle);
        for (const p of missing) {
          this._listEl.appendChild(this._buildProviderRow(p));
        }
      }
      return;
    }

    // Tab 3: Orca + Cockpit-Tools Account Profiles & Headless OAuth Login
    this._listEl.appendChild(this._buildProfilesTab());
  }

  private _buildBaseUrlConfigurator(): HTMLElement {
    const box = document.createElement('div');
    box.className = 'jp-OrbitDoctor-cfgBox';

    const head = document.createElement('div');
    head.className = 'jp-OrbitDoctor-cfgHead';
    const title = document.createElement('strong');
    title.textContent = this._trans.__(
      'Configure Custom Base URL & API Key → %1',
      this._nodeId === 'local' ? this._trans.__('Local Hub') : this._nodeId
    );
    head.appendChild(title);
    box.appendChild(head);

    // Multi-agent target toggle chips
    const chipsRow = document.createElement('div');
    chipsRow.className = 'jp-OrbitDoctor-cfgChips';
    for (const aid of CONFIGURABLE_AGENTS) {
      const chip = document.createElement('button');
      chip.type = 'button';
      const active = this._cfgTargets.has(aid);
      chip.className = `jp-OrbitDoctor-targetChip ${active ? 'is-active' : ''}`;
      chip.appendChild(
        createProgramIconElement(
          resolveProgramIconKind({ agentKind: aid }),
          'xs'
        )
      );
      const lbl = document.createElement('span');
      lbl.textContent = active ? `✓ ${aid}` : aid;
      chip.appendChild(lbl);
      chip.addEventListener('click', () => {
        if (this._cfgTargets.has(aid)) {
          if (this._cfgTargets.size > 1) {
            this._cfgTargets.delete(aid);
          }
        } else {
          this._cfgTargets.add(aid);
        }
        this._renderBody();
      });
      chipsRow.appendChild(chip);
    }
    box.appendChild(chipsRow);

    const grid = document.createElement('div');
    grid.className = 'jp-OrbitDoctor-cfgGrid';

    const urlInput = document.createElement('input');
    urlInput.type = 'text';
    urlInput.className = 'jp-OrbitTopo-input';
    urlInput.placeholder = this._trans.__(
      'Base URL (e.g. https://oneapi.example.com/v1)'
    );
    urlInput.value = this._cfgBaseUrl;
    urlInput.addEventListener('input', () => {
      this._cfgBaseUrl = urlInput.value;
    });

    const keyInput = document.createElement('input');
    keyInput.type = 'password';
    keyInput.className = 'jp-OrbitTopo-input';
    keyInput.placeholder = this._trans.__('API Key / Bearer Token (sk-...)');
    keyInput.value = this._cfgApiKey;
    keyInput.addEventListener('input', () => {
      this._cfgApiKey = keyInput.value;
    });

    const modelInput = document.createElement('input');
    modelInput.type = 'text';
    modelInput.className = 'jp-OrbitTopo-input';
    modelInput.placeholder = this._trans.__(
      'Model (optional, e.g. claude-opus-4-8 / gpt-5.4)'
    );
    modelInput.value = this._cfgModel;
    modelInput.addEventListener('input', () => {
      this._cfgModel = modelInput.value;
    });

    const provInput = document.createElement('input');
    provInput.type = 'text';
    provInput.className = 'jp-OrbitTopo-input';
    provInput.placeholder = this._trans.__(
      'Provider name (for Codex/OpenCode, e.g. oneapi)'
    );
    provInput.value = this._cfgProviderName;
    provInput.addEventListener('input', () => {
      this._cfgProviderName = provInput.value;
    });

    grid.appendChild(urlInput);
    grid.appendChild(keyInput);
    grid.appendChild(modelInput);
    grid.appendChild(provInput);
    box.appendChild(grid);

    const optRow = document.createElement('div');
    optRow.className = 'jp-OrbitDoctor-cfgOpts';

    const clearHelperLbl = document.createElement('label');
    clearHelperLbl.className = 'jp-OrbitHarnessDialog-skillToggle';
    const clearCb = document.createElement('input');
    clearCb.type = 'checkbox';
    clearCb.checked = this._cfgClearHelper;
    clearCb.addEventListener('change', () => {
      this._cfgClearHelper = clearCb.checked;
    });
    const clearTxt = document.createElement('span');
    clearTxt.textContent = this._trans.__(
      'Replace existing Claude apiKeyHelper'
    );
    clearHelperLbl.appendChild(clearCb);
    clearHelperLbl.appendChild(clearTxt);

    const btnRow = document.createElement('div');
    btnRow.className = 'jp-OrbitDoctor-cfgBtns';

    const testBtn = document.createElement('button');
    testBtn.type = 'button';
    testBtn.className = 'jp-OrbitDoctor-actBtn';
    testBtn.textContent = this._trans.__('Test Base URL');
    testBtn.addEventListener('click', () => {
      if (!this._cfgBaseUrl.trim()) {
        this._setStatus(
          this._trans.__('Enter a Base URL to test first.'),
          'error'
        );
        return;
      }
      testBtn.disabled = true;
      testBtn.textContent = this._trans.__('Testing…');
      void testAgentEndpointApi(this._settings, {
        baseUrl: this._cfgBaseUrl.trim(),
        apiKey: this._cfgApiKey.trim(),
        protocol:
          this._cfgTargets.size === 1 && this._cfgTargets.has('claude')
            ? 'anthropic'
            : 'auto'
      })
        .then(res => {
          this._cfgTestResult = res;
          if (res.ok) {
            this._setStatus(
              this._trans.__(
                'Endpoint reachable (%1 · %2ms · %3 models)',
                res.status ?? 200,
                res.latencyMs ?? 0,
                res.modelCount ?? 0
              ),
              'ok'
            );
          } else {
            this._setStatus(
              res.error || this._trans.__('Endpoint check failed'),
              'error'
            );
          }
          this._renderBody();
        })
        .catch(err => {
          this._setStatus(
            err instanceof Error ? err.message : String(err),
            'error'
          );
        })
        .finally(() => {
          testBtn.disabled = false;
          testBtn.textContent = this._trans.__('Test Base URL');
        });
    });

    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'jp-OrbitDoctor-actBtn is-primary';
    saveBtn.textContent = this._trans.__(
      'Save & Apply to %1',
      this._nodeId === 'local' ? this._trans.__('Local') : this._nodeId
    );
    saveBtn.addEventListener('click', () => {
      if (
        !this._cfgBaseUrl.trim() &&
        !this._cfgApiKey.trim() &&
        !this._cfgModel.trim()
      ) {
        this._setStatus(
          this._trans.__('Provide at least Base URL, API Key, or Model.'),
          'error'
        );
        return;
      }
      saveBtn.disabled = true;
      this._setStatus(
        this._trans.__('Writing configuration on %1…', this._nodeId)
      );
      void configureAgentProviderApi(this._settings, {
        node: this._nodeId,
        agents: Array.from(this._cfgTargets),
        baseUrl: this._cfgBaseUrl.trim(),
        apiKey: this._cfgApiKey.trim(),
        model: this._cfgModel.trim(),
        providerName: this._cfgProviderName.trim() || 'oneapi',
        clearApiKeyHelper: this._cfgClearHelper
      })
        .then(async res => {
          if (!res.ok) {
            throw new Error(
              res.error || this._trans.__('Configuration failed')
            );
          }
          this._cfgApiKey = '';
          await this._loadDoctor(true);
          this._setStatus(
            this._trans.__(
              'Configured %1 on %2! New terminals will pick up the settings immediately.',
              Array.from(this._cfgTargets).join(', '),
              this._nodeId
            ),
            'ok'
          );
        })
        .catch(err => {
          this._setStatus(
            err instanceof Error ? err.message : String(err),
            'error'
          );
        })
        .finally(() => {
          saveBtn.disabled = false;
        });
    });

    btnRow.appendChild(testBtn);
    btnRow.appendChild(saveBtn);
    optRow.appendChild(clearHelperLbl);
    optRow.appendChild(btnRow);
    box.appendChild(optRow);

    // Discovered models quick-pick chips from Test Base URL
    if (
      this._cfgTestResult?.ok &&
      this._cfgTestResult.models &&
      this._cfgTestResult.models.length > 0
    ) {
      const mWrap = document.createElement('div');
      mWrap.className = 'jp-OrbitDoctor-modelPicks';
      const mLbl = document.createElement('span');
      mLbl.className = 'jp-OrbitDoctor-provSrc';
      mLbl.textContent = this._trans.__('Pick model:');
      mWrap.appendChild(mLbl);
      for (const mid of this._cfgTestResult.models.slice(0, 10)) {
        const mb = document.createElement('button');
        mb.type = 'button';
        mb.className = 'jp-OrbitDoctor-targetChip';
        mb.textContent = mid;
        mb.addEventListener('click', () => {
          this._cfgModel = mid;
          this._renderBody();
        });
        mWrap.appendChild(mb);
      }
      box.appendChild(mWrap);
    }

    return box;
  }

  private _buildProfilesTab(): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'jp-OrbitDoctor-profilesWrap';

    // Save current Local Hub account snapshot card
    const saveBox = document.createElement('div');
    saveBox.className = 'jp-OrbitDoctor-cfgBox';
    const saveHead = document.createElement('div');
    saveHead.className = 'jp-OrbitDoctor-cfgHead';
    const saveTitle = document.createElement('strong');
    saveTitle.textContent = this._trans.__(
      'Account Profile Vault (Orca / Cockpit-Tools Hot-Swap & Remote Push)'
    );
    saveHead.appendChild(saveTitle);
    saveBox.appendChild(saveHead);

    const saveRow = document.createElement('div');
    saveRow.className = 'jp-OrbitDoctor-saveRow';
    const agSel = document.createElement('select');
    agSel.className = 'jp-OrbitDoctor-select';
    for (const item of getProfileAgents(this._trans)) {
      const opt = document.createElement('option');
      opt.value = item.id;
      opt.textContent = item.label;
      agSel.appendChild(opt);
    }
    agSel.value = this._profSaveAgent;
    agSel.addEventListener('change', () => {
      this._profSaveAgent = agSel.value;
    });

    const nameIn = document.createElement('input');
    nameIn.type = 'text';
    nameIn.className = 'jp-OrbitTopo-input';
    nameIn.placeholder = this._trans.__(
      'Profile name (e.g. work-oneapi, personal-pro)'
    );
    nameIn.value = this._profSaveName;
    nameIn.addEventListener('input', () => {
      this._profSaveName = nameIn.value;
    });

    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'jp-OrbitDoctor-actBtn is-primary';
    saveBtn.textContent = this._trans.__('Save Local Account');
    saveBtn.addEventListener('click', () => {
      const pname = this._profSaveName.trim();
      if (!pname) {
        this._setStatus(this._trans.__('Enter a profile name first.'), 'error');
        return;
      }
      saveBtn.disabled = true;
      void mutateAccountProfile(this._settings, {
        action: 'save',
        agentId: this._profSaveAgent,
        name: pname
      })
        .then(res => {
          this._profiles = res.profiles;
          this._profSaveName = '';
          this._setStatus(
            this._trans.__(
              'Saved profile %1/%2 (stored in ~/.orbitterm/account-profiles, mode 0600).',
              this._profSaveAgent,
              pname
            ),
            'ok'
          );
          if (this._doctorData) {
            this._renderSummary(this._doctorData);
          }
          this._renderBody();
        })
        .catch(err => {
          this._setStatus(
            err instanceof Error ? err.message : String(err),
            'error'
          );
        })
        .finally(() => {
          saveBtn.disabled = false;
        });
    });

    saveRow.appendChild(agSel);
    saveRow.appendChild(nameIn);
    saveRow.appendChild(saveBtn);
    saveBox.appendChild(saveRow);

    // Headless / Device-Flow OAuth quick launchers
    if (this._onLaunchCommand) {
      const oauthRow = document.createElement('div');
      oauthRow.className = 'jp-OrbitDoctor-oauthRow';
      const oauthLbl = document.createElement('span');
      oauthLbl.className = 'jp-OrbitDoctor-provSrc';
      oauthLbl.textContent = this._trans.__(
        'Headless OAuth / Device Login on %1:',
        this._nodeId
      );
      oauthRow.appendChild(oauthLbl);
      const flows = [
        {
          agentId: 'codex',
          label: this._trans.__('Codex Device Auth'),
          cmd:
            this._nodeId === 'local'
              ? 'codex login'
              : 'codex login --device-auth'
        },
        {
          agentId: 'claude',
          label: this._trans.__('Claude OAuth'),
          cmd: this._nodeId === 'local' ? 'claude' : 'claude auth login'
        },
        {
          agentId: 'gemini',
          label: this._trans.__('Gemini OAuth'),
          cmd: this._nodeId === 'local' ? 'gemini' : 'NO_BROWSER=true gemini'
        },
        {
          agentId: 'copilot',
          label: this._trans.__('GitHub Web Auth'),
          cmd: 'gh auth login --web'
        }
      ];
      for (const fl of flows) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'jp-OrbitDoctor-targetChip';
        b.appendChild(
          createProgramIconElement(
            resolveProgramIconKind({ agentKind: fl.agentId }),
            'xs'
          )
        );
        const lbl = document.createElement('span');
        lbl.textContent = fl.label;
        b.appendChild(lbl);
        b.title = `${fl.cmd} (${this._nodeId})`;
        b.addEventListener('click', () => {
          void this._onLaunchCommand?.(this._nodeId, fl.cmd);
        });
        oauthRow.appendChild(b);
      }
      saveBox.appendChild(oauthRow);
    }

    wrap.appendChild(saveBox);

    // Saved profiles list
    const listTitle = document.createElement('div');
    listTitle.className = 'jp-OrbitDoctor-secTitle';
    listTitle.textContent = this._trans.__(
      'Saved Account Profiles (%1)',
      this._profiles.length
    );
    wrap.appendChild(listTitle);

    if (this._profiles.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'jp-OrbitDoctor-secNote';
      empty.textContent = this._trans.__(
        'No saved profiles yet. Save your working local Claude / Codex / Gemini / OpenCode account above to hot-swap accounts in 1 click or push credentials straight to remote GPU nodes.'
      );
      wrap.appendChild(empty);
      return wrap;
    }

    for (const prof of this._profiles) {
      wrap.appendChild(this._buildProfileRow(prof));
    }
    return wrap;
  }

  private _buildProfileRow(prof: IAccountProfileItem): HTMLElement {
    const row = document.createElement('div');
    row.className = 'jp-OrbitDoctor-card is-ready';

    const left = document.createElement('div');
    left.className = 'jp-OrbitDoctor-cardLeft';
    left.appendChild(
      createProgramIconElement(
        resolveProgramIconKind({ agentKind: prof.agentId }),
        'md'
      )
    );

    const body = document.createElement('div');
    body.className = 'jp-OrbitDoctor-cardBody';

    const head = document.createElement('div');
    head.className = 'jp-OrbitDoctor-titleWrap';
    const agChip = document.createElement('span');
    agChip.className = 'jp-OrbitDoctor-chip is-key';
    agChip.textContent = prof.agentId.toUpperCase();
    const nameEl = document.createElement('span');
    nameEl.className = 'jp-OrbitHarnessDialog-name';
    nameEl.textContent = prof.name;
    head.appendChild(agChip);
    head.appendChild(nameEl);
    body.appendChild(head);

    const meta = document.createElement('div');
    meta.className = 'jp-OrbitDoctor-authRow';
    if (prof.method) {
      const m = document.createElement('span');
      m.className = 'jp-OrbitDoctor-chip is-authed';
      m.textContent = formatAuthMethod(prof.method, this._trans);
      meta.appendChild(m);
    }
    if (prof.account) {
      const a = document.createElement('span');
      a.className = 'jp-OrbitDoctor-acct';
      a.textContent = prof.account;
      meta.appendChild(a);
    }
    if (prof.model) {
      const mo = document.createElement('span');
      mo.className = 'jp-OrbitDoctor-chip';
      mo.textContent = prof.model;
      meta.appendChild(mo);
    }
    if (prof.keyPreview) {
      const k = document.createElement('span');
      k.className = 'jp-OrbitDoctor-chip is-key';
      k.textContent = prof.keyPreview;
      meta.appendChild(k);
    }
    body.appendChild(meta);

    if (prof.baseUrl) {
      const u = document.createElement('div');
      u.className = 'jp-OrbitHarnessDialog-path';
      u.textContent = prof.baseUrl;
      body.appendChild(u);
    }
    left.appendChild(body);
    row.appendChild(left);

    const btns = document.createElement('div');
    btns.className = 'jp-OrbitDoctor-cardBtns';

    const useBtn = document.createElement('button');
    useBtn.type = 'button';
    useBtn.className = 'jp-OrbitDoctor-actBtn is-primary';
    useBtn.textContent =
      this._nodeId === 'local'
        ? this._trans.__('Switch')
        : this._trans.__('Push → %1', this._nodeId);
    useBtn.addEventListener('click', () => {
      useBtn.disabled = true;
      this._setStatus(
        this._trans.__(
          'Applying profile %1 to %2 (preserving OrbitTerm MCP)…',
          prof.id,
          this._nodeId
        )
      );
      void mutateAccountProfile(this._settings, {
        action: 'activate',
        agentId: prof.agentId,
        name: prof.name,
        node: this._nodeId
      })
        .then(async res => {
          this._profiles = res.profiles;
          await this._loadDoctor(true);
          this._setStatus(
            this._trans.__(
              'Activated %1 on %2 (%3 file(s) updated, MCP preserved).',
              prof.id,
              this._nodeId,
              res.writtenFiles?.length ?? 0
            ),
            'ok'
          );
        })
        .catch(err => {
          this._setStatus(
            err instanceof Error ? err.message : String(err),
            'error'
          );
        })
        .finally(() => {
          useBtn.disabled = false;
        });
    });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'jp-OrbitDoctor-actBtn';
    delBtn.textContent = this._trans.__('Delete');
    delBtn.addEventListener('click', () => {
      delBtn.disabled = true;
      void mutateAccountProfile(this._settings, {
        action: 'delete',
        agentId: prof.agentId,
        name: prof.name
      })
        .then(res => {
          this._profiles = res.profiles;
          if (this._doctorData) {
            this._renderSummary(this._doctorData);
          }
          this._renderBody();
        })
        .catch(err => {
          this._setStatus(
            err instanceof Error ? err.message : String(err),
            'error'
          );
        })
        .finally(() => {
          delBtn.disabled = false;
        });
    });

    btns.appendChild(useBtn);
    btns.appendChild(delBtn);
    row.appendChild(btns);
    return row;
  }

  private _buildAgentCard(
    agent: IAgentDoctorItem,
    isLocal: boolean
  ): HTMLElement {
    const card = document.createElement('div');
    card.className = `jp-OrbitDoctor-card is-${agent.status}`;

    const left = document.createElement('div');
    left.className = 'jp-OrbitDoctor-cardLeft';

    if (isLocal && agent.supportsMcp) {
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.className = 'jp-OrbitDoctor-cb';
      cb.checked = this._selected.has(agent.id);
      cb.title = this._trans.__('Select %1 for MCP + Skill setup', agent.name);
      cb.addEventListener('change', () => {
        if (cb.checked) {
          this._selected.add(agent.id);
        } else {
          this._selected.delete(agent.id);
        }
      });
      left.appendChild(cb);
    }

    left.appendChild(
      createProgramIconElement(
        resolveProgramIconKind({ agentKind: agent.id }),
        'md',
        !agent.installed
      )
    );

    const body = document.createElement('div');
    body.className = 'jp-OrbitDoctor-cardBody';

    const head = document.createElement('div');
    head.className = 'jp-OrbitDoctor-cardHead';

    const titleWrap = document.createElement('div');
    titleWrap.className = 'jp-OrbitDoctor-titleWrap';
    const nameEl = document.createElement('span');
    nameEl.className = 'jp-OrbitHarnessDialog-name';
    nameEl.textContent = agent.name;
    titleWrap.appendChild(nameEl);

    if (agent.version) {
      const ver = document.createElement('span');
      ver.className = 'jp-OrbitDoctor-ver';
      ver.textContent = `v${agent.version}`;
      titleWrap.appendChild(ver);
    }
    head.appendChild(titleWrap);

    const badges = document.createElement('div');
    badges.className = 'jp-OrbitHarnessDialog-badges';
    const stBadge = document.createElement('span');
    if (agent.status === 'ready') {
      stBadge.className = 'jp-OrbitHarnessDialog-badge jp-mod-ok';
      stBadge.textContent = this._trans.__('Ready');
    } else if (agent.status === 'needs_auth') {
      stBadge.className = 'jp-OrbitHarnessDialog-badge jp-mod-warn';
      stBadge.textContent = this._trans.__('Needs Auth');
    } else {
      stBadge.className = 'jp-OrbitHarnessDialog-badge';
      stBadge.textContent = this._trans.__('Not Installed');
    }
    badges.appendChild(stBadge);

    if (agent.mcpConfigured) {
      const mcpB = document.createElement('span');
      mcpB.className = 'jp-OrbitHarnessDialog-badge jp-mod-detected';
      mcpB.textContent = this._trans.__('MCP');
      badges.appendChild(mcpB);
    }
    if (agent.skillInstalled) {
      const skB = document.createElement('span');
      skB.className = 'jp-OrbitHarnessDialog-badge jp-mod-skill';
      skB.textContent = this._trans.__('Skill');
      badges.appendChild(skB);
    }
    head.appendChild(badges);
    body.appendChild(head);

    const auth = agent.auth;
    const authRow = document.createElement('div');
    authRow.className = 'jp-OrbitDoctor-authRow';

    const methodChip = document.createElement('span');
    methodChip.className = `jp-OrbitDoctor-chip ${auth.authenticated ? 'is-authed' : 'is-empty'}`;
    methodChip.textContent = formatAuthMethod(auth.method, this._trans);
    authRow.appendChild(methodChip);

    if (auth.account) {
      const acct = document.createElement('span');
      acct.className = 'jp-OrbitDoctor-acct';
      acct.textContent = auth.plan
        ? `${auth.account} (${auth.plan})`
        : auth.account;
      authRow.appendChild(acct);
    } else if (auth.plan) {
      const pl = document.createElement('span');
      pl.className = 'jp-OrbitDoctor-acct';
      pl.textContent = auth.plan;
      authRow.appendChild(pl);
    }

    if (auth.model) {
      const mod = document.createElement('span');
      mod.className = 'jp-OrbitDoctor-chip';
      mod.textContent = auth.model;
      authRow.appendChild(mod);
    }

    if (auth.keyPreview) {
      const kp = document.createElement('span');
      kp.className = 'jp-OrbitDoctor-chip is-key';
      kp.textContent = auth.keyPreview;
      if (auth.keySource) {
        kp.title = auth.keySource;
      }
      authRow.appendChild(kp);
    }
    body.appendChild(authRow);

    const metaParts: string[] = [];
    if (auth.baseUrl) {
      metaParts.push(auth.baseUrl);
    }
    if (auth.keySource) {
      metaParts.push(auth.keySource);
    } else if (agent.cliPath) {
      metaParts.push(agent.cliPath);
    } else if (agent.status === 'not_installed') {
      metaParts.push(agent.installCmd);
    } else {
      metaParts.push(agent.configPath);
    }
    const metaEl = document.createElement('div');
    metaEl.className = 'jp-OrbitHarnessDialog-path';
    metaEl.textContent = metaParts.join(' · ');
    metaEl.title = metaParts.join(' · ');
    body.appendChild(metaEl);

    left.appendChild(body);
    card.appendChild(left);

    // Action Buttons: Base URL Configure + Launch / OAuth Login / Install
    const btnGroup = document.createElement('div');
    btnGroup.className = 'jp-OrbitDoctor-cardBtns';

    if (
      (CONFIGURABLE_AGENTS as readonly string[]).includes(agent.id) &&
      agent.installed
    ) {
      const cfgBtn = document.createElement('button');
      cfgBtn.type = 'button';
      cfgBtn.className = 'jp-OrbitDoctor-actBtn';
      cfgBtn.textContent = this._trans.__('Base URL');
      cfgBtn.title = this._trans.__(
        'Configure custom Base URL, API key & model for %1 on %2',
        agent.name,
        this._nodeId
      );
      cfgBtn.addEventListener('click', () => {
        this._openBaseUrlConfigFor(agent);
      });
      btnGroup.appendChild(cfgBtn);
    }

    if (this._onLaunchCommand) {
      const actBtn = document.createElement('button');
      actBtn.type = 'button';
      actBtn.className =
        agent.status === 'ready'
          ? 'jp-OrbitDoctor-actBtn is-primary'
          : 'jp-OrbitDoctor-actBtn';
      const loginCmd =
        this._nodeId === 'local'
          ? agent.loginCmd
          : agent.loginCmdRemote || agent.loginCmd;
      const cmdToRun =
        agent.status === 'ready'
          ? agent.cli
          : agent.status === 'needs_auth'
            ? loginCmd
            : agent.installCmd;
      actBtn.textContent =
        agent.status === 'ready'
          ? this._trans.__('Launch')
          : agent.status === 'needs_auth'
            ? this._trans.__('OAuth Login')
            : this._trans.__('Install');
      actBtn.title = `${cmdToRun} (${this._nodeId})`;
      actBtn.addEventListener('click', () => {
        actBtn.disabled = true;
        void this._onLaunchCommand?.(this._nodeId, cmdToRun).finally(() => {
          actBtn.disabled = false;
        });
      });
      btnGroup.appendChild(actBtn);
    }

    card.appendChild(btnGroup);
    return card;
  }

  private _buildProviderRow(p: IAgentDoctorProvider): HTMLElement {
    const row = document.createElement('div');
    row.className = `jp-OrbitDoctor-provRow ${p.configured ? 'is-configured' : 'is-missing'}`;

    const left = document.createElement('div');
    left.className = 'jp-OrbitDoctor-provLeft';
    const dot = document.createElement('span');
    dot.className = `jp-OrbitTopo-dot ${p.configured ? 'is-online' : 'is-offline'}`;
    const provIcon = createProgramIconElement(
      resolveProgramIconKind({ agentKind: p.id, app: p.name }),
      'xs',
      !p.configured
    );
    const name = document.createElement('span');
    name.className = 'jp-OrbitDoctor-provName';
    name.textContent = p.name;
    const envVar = document.createElement('span');
    envVar.className = 'jp-OrbitDoctor-chip';
    envVar.textContent = p.envVar;
    left.appendChild(dot);
    left.appendChild(provIcon);
    left.appendChild(name);
    left.appendChild(envVar);
    row.appendChild(left);

    const right = document.createElement('div');
    right.className = 'jp-OrbitDoctor-provRight';
    if (p.maskedKey) {
      const k = document.createElement('span');
      k.className = 'jp-OrbitDoctor-chip is-key';
      k.textContent = p.maskedKey;
      right.appendChild(k);
    }
    if (p.baseUrl) {
      const u = document.createElement('span');
      u.className = 'jp-OrbitDoctor-provUrl';
      u.textContent = p.baseUrl;
      u.title = p.baseUrl;
      right.appendChild(u);
    }
    if (p.source) {
      const s = document.createElement('span');
      s.className = 'jp-OrbitDoctor-provSrc';
      s.textContent = p.source;
      right.appendChild(s);
    } else if (!p.configured) {
      const s = document.createElement('span');
      s.className = 'jp-OrbitDoctor-provSrc';
      s.textContent = this._trans.__('Not set');
      right.appendChild(s);
    }
    row.appendChild(right);
    return row;
  }

  private async _handleApply(action: 'configure' | 'uninstall'): Promise<void> {
    const selected = Array.from(this._selected);
    if (selected.length === 0) {
      this._setStatus(
        this._trans.__('Select at least one MCP-capable Agent harness.'),
        'error'
      );
      return;
    }
    this._configureBtn.disabled = true;
    this._removeBtn.disabled = true;
    this._setStatus(
      action === 'configure'
        ? this._trans.__('Writing MCP & Skill configuration…')
        : this._trans.__('Removing OrbitTerm MCP configuration…')
    );
    try {
      const res = await applyHarnessSetup(this._settings, {
        action,
        harnesses: selected,
        installSkill: this._skillCheckbox.checked,
        removeSkill: this._skillCheckbox.checked
      });
      await this._loadDoctor(true);
      if (res.ok) {
        this._setStatus(
          action === 'configure'
            ? this._trans.__(
                'Configured %1 harness(es)! Restart your Agent CLI once to load the 21 orbitterm_* tools.',
                selected.length
              )
            : this._trans.__(
                'Removed OrbitTerm configuration from %1 harness(es).',
                selected.length
              ),
          'ok'
        );
      } else {
        const firstErr = res.configured?.find(r => !r.ok)?.error;
        this._setStatus(
          firstErr || this._trans.__('Some harnesses failed to configure.'),
          'error'
        );
      }
    } catch (err) {
      this._setStatus(
        err instanceof Error ? err.message : String(err),
        'error'
      );
    } finally {
      this._configureBtn.disabled = false;
      this._removeBtn.disabled = false;
    }
  }

  private _settings: ServerConnection.ISettings;
  private _trans: TranslationBundle;
  private _nodeId: string;
  private _onLaunchCommand?: (nodeId: string, command: string) => Promise<void>;
  private _activeTab: DoctorTab = 'agents';
  private _doctorData: IAgentDoctorResponse | null = null;
  private _profiles: IAccountProfileItem[] = [];
  private _cfgTargets = new Set<string>(['claude', 'codex']);
  private _cfgBaseUrl = '';
  private _cfgApiKey = '';
  private _cfgModel = '';
  private _cfgProviderName = 'oneapi';
  private _cfgClearHelper = false;
  private _cfgTestResult: {
    ok: boolean;
    models?: string[];
  } | null = null;
  private _profSaveAgent = 'claude';
  private _profSaveName = '';
  private _nodeSelect: HTMLSelectElement;
  private _agentsTabBtn: HTMLButtonElement;
  private _providersTabBtn: HTMLButtonElement;
  private _profilesTabBtn: HTMLButtonElement;
  private _rescanBtn: HTMLButtonElement;
  private _summaryEl: HTMLDivElement;
  private _listEl: HTMLDivElement;
  private _mcpFooter: HTMLDivElement;
  private _cmdEl: HTMLElement;
  private _skillCheckbox: HTMLInputElement;
  private _configureBtn: HTMLButtonElement;
  private _removeBtn: HTMLButtonElement;
  private _statusEl: HTMLDivElement;
  private _selected = new Set<string>();
}

/**
 * Show the Orca & Cockpit-Tools inspired Agents, Base URL, Accounts & MCP Setup dialog
 * for the local OS account or any connected remote cluster / Jupyter node.
 */
export async function showHarnessSetupDialog(
  serverSettings: ServerConnection.ISettings,
  trans: TranslationBundle,
  options?: IAgentDoctorDialogOptions
): Promise<void> {
  const body = new HarnessSetupDialogBody(serverSettings, trans, options);
  const dialog = new Dialog({
    title: trans.__('Agents, Base URL, Accounts & MCP Setup'),
    body,
    buttons: [Dialog.okButton({ label: trans.__('Done') })]
  });
  await dialog.launch();
}
