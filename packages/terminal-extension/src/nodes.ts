// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { Dialog } from '@jupyterlab/apputils';
import type { ServerConnection } from '@jupyterlab/services';
import type { TranslationBundle } from '@jupyterlab/translation';
import { Widget } from '@lumino/widgets';
import type { INodeJoinInfo, IRemoteNodeInfo } from './agentapi';
import {
  deleteRemoteNode,
  discoverRayNodes,
  fetchNodeJoinInfo,
  fetchRemoteNodes,
  saveRemoteNode,
  sshDeployRemoteNode,
  testRemoteNode
} from './agentapi';

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function buildClusterJoinCommand(
  hubUrl: string,
  token: string,
  nodeId: string,
  mode: 'bootstrap' | 'jlab'
): string {
  const cleanHub = hubUrl.trim().replace(/\/+$/, '');
  const cleanId = nodeId.trim() || '$(hostname -s)';
  const idArg =
    cleanId === '$(hostname -s)'
      ? '"$(hostname -s)"'
      : shellSingleQuote(cleanId);
  const hubArg = shellSingleQuote(cleanHub);
  if (mode === 'jlab') {
    const tokPart = token ? ` --token ${shellSingleQuote(token)}` : '';
    return `jlab agent --hub ${hubArg}${tokPart} --id ${idArg}`;
  }
  const scriptUrl = shellSingleQuote(`${cleanHub}/lab/api/nodes/join-script`);
  if (token) {
    const authHdr = shellSingleQuote(`Authorization: token ${token}`);
    const tokArg = shellSingleQuote(token);
    return `curl -fsSL -H ${authHdr} ${scriptUrl} | bash -s -- --daemon --hub ${hubArg} --token ${tokArg} --id ${idArg}`;
  }
  return `curl -fsSL ${scriptUrl} | bash -s -- --daemon --hub ${hubArg} --id ${idArg}`;
}

export interface IRemoteMachinesCallbacks {
  onOpenRemoteTerminal: (node: IRemoteNodeInfo) => Promise<boolean>;
  onNodesChanged: () => void;
  onOpenHarnessSetup?: () => void;
}

class RemoteMachinesDialogBody extends Widget {
  constructor(
    serverSettings: ServerConnection.ISettings,
    trans: TranslationBundle,
    callbacks: IRemoteMachinesCallbacks,
    closeDialog: () => void
  ) {
    super();
    this._settings = serverSettings;
    this._trans = trans;
    this._callbacks = callbacks;
    this._closeDialog = closeDialog;
    this.addClass('jp-OrbitAlertDialog');
    this.addClass('jp-OrbitNodesDialog');

    const intro = document.createElement('div');
    intro.className = 'jp-OrbitAlertDialog-status';
    intro.textContent = trans.__(
      'Connect remote OrbitTerm / JupyterLab machines over HTTP/WebSocket (no SSH required). Local agents (agy/claude/codex) can also run commands via `jlab run --node <id> "..."`.'
    );
    this.node.appendChild(intro);

    this._listContainer = document.createElement('div');
    this._listContainer.className = 'jp-OrbitNodesDialog-list';
    this._listContainer.textContent = trans.__('Loading remote machines…');
    this.node.appendChild(this._listContainer);

    // Prominent One-Click Join Cluster box (copy & run on any remote machine)
    const tunnelBox = document.createElement('div');
    tunnelBox.className = 'jp-OrbitNodesDialog-tunnelBox';

    const tunnelHeader = document.createElement('div');
    tunnelHeader.className = 'jp-OrbitNodesDialog-tunnelHeader';
    const tunnelLabel = document.createElement('div');
    tunnelLabel.className = 'jp-OrbitAlertDialog-sectionTitle';
    tunnelLabel.textContent = trans.__(
      'One-Click Join Cluster (Run on Another Machine)'
    );

    const modeTabs = document.createElement('div');
    modeTabs.className = 'jp-OrbitNodesDialog-modeTabs';
    const bootstrapTab = document.createElement('button');
    bootstrapTab.type = 'button';
    bootstrapTab.className = 'jp-OrbitNodesDialog-modeTab jp-mod-active';
    bootstrapTab.textContent = trans.__('Zero-Install (curl | bash)');
    const jlabTab = document.createElement('button');
    jlabTab.type = 'button';
    jlabTab.className = 'jp-OrbitNodesDialog-modeTab';
    jlabTab.textContent = trans.__('jlab agent');
    modeTabs.appendChild(bootstrapTab);
    modeTabs.appendChild(jlabTab);
    tunnelHeader.appendChild(tunnelLabel);
    tunnelHeader.appendChild(modeTabs);
    tunnelBox.appendChild(tunnelHeader);

    const joinFieldsRow = document.createElement('div');
    joinFieldsRow.className = 'jp-OrbitNodesDialog-row';

    const rawBaseUrl = (this._settings.baseUrl || '').replace(/\/+$/, '');
    const fallbackHubOrigin = rawBaseUrl.startsWith('http')
      ? rawBaseUrl
      : typeof window !== 'undefined' && window.location?.origin
        ? `${window.location.origin}${rawBaseUrl}`
        : 'http://<hub-host>:8888';

    const joinHubField = document.createElement('label');
    joinHubField.className = 'jp-OrbitAlertDialog-field';
    joinHubField.textContent = trans.__('Hub URL (reachable from remote):');
    this._joinHubInput = document.createElement('input');
    this._joinHubInput.type = 'url';
    this._joinHubInput.value = fallbackHubOrigin;
    joinHubField.appendChild(this._joinHubInput);

    const joinIdField = document.createElement('label');
    joinIdField.className = 'jp-OrbitAlertDialog-field';
    joinIdField.textContent = trans.__('Node ID (auto hostname by default):');
    this._joinIdInput = document.createElement('input');
    this._joinIdInput.type = 'text';
    this._joinIdInput.value = '$(hostname -s)';
    this._joinIdInput.placeholder = trans.__('$(hostname -s)');
    joinIdField.appendChild(this._joinIdInput);

    joinFieldsRow.appendChild(joinHubField);
    joinFieldsRow.appendChild(joinIdField);
    tunnelBox.appendChild(joinFieldsRow);

    const tunnelRow = document.createElement('div');
    tunnelRow.className = 'jp-OrbitNodesDialog-tunnelRow';
    this._joinCmdCode = document.createElement('code');
    this._joinCmdCode.className = 'jp-OrbitNodesDialog-tunnelCmd';
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'jp-OrbitAlertDialog-inlineBtn jp-mod-primary';
    copyBtn.textContent = trans.__('Copy Command');
    this._joinHintEl = document.createElement('div');
    this._joinHintEl.className = 'jp-OrbitAlertDialog-status';
    this._joinHintEl.textContent = trans.__(
      'Paste on any Linux/macOS GPU server — connects back via Reverse WS Tunnel (no SSH or inbound port needed).'
    );

    const updateJoinCmd = (): void => {
      const cmd = buildClusterJoinCommand(
        this._joinHubInput.value || fallbackHubOrigin,
        this._joinToken,
        this._joinIdInput.value,
        this._joinMode
      );
      this._joinCmdText = cmd;
      this._joinCmdCode.textContent = cmd;
    };

    bootstrapTab.addEventListener('click', () => {
      this._joinMode = 'bootstrap';
      bootstrapTab.classList.add('jp-mod-active');
      jlabTab.classList.remove('jp-mod-active');
      updateJoinCmd();
    });
    jlabTab.addEventListener('click', () => {
      this._joinMode = 'jlab';
      jlabTab.classList.add('jp-mod-active');
      bootstrapTab.classList.remove('jp-mod-active');
      updateJoinCmd();
    });
    this._joinHubInput.addEventListener('input', updateJoinCmd);
    this._joinIdInput.addEventListener('input', updateJoinCmd);

    const markCopied = (): void => {
      copyBtn.textContent = trans.__('Copied!');
      this._joinHintEl.textContent = trans.__(
        'Copied! Paste and run directly in a terminal on the remote machine.'
      );
      this._joinHintEl.className = 'jp-OrbitAlertDialog-status jp-mod-ok';
      window.setTimeout(() => {
        copyBtn.textContent = trans.__('Copy Command');
      }, 1800);
    };
    copyBtn.addEventListener('click', () => {
      const text = this._joinCmdText;
      const fallbackCopy = (): void => {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', 'true');
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        ta.style.top = '0';
        ta.style.opacity = '0';
        this.node.appendChild(ta);
        ta.focus({ preventScroll: true });
        ta.select();
        ta.setSelectionRange(0, text.length);
        try {
          if (document.execCommand('copy')) {
            markCopied();
          } else {
            this._joinHintEl.textContent = trans.__(
              'Clipboard blocked — please select and copy the command above.'
            );
            this._joinHintEl.className = 'jp-OrbitAlertDialog-status jp-mod-error';
          }
        } catch {
          this._joinHintEl.textContent = trans.__(
            'Clipboard blocked — please select and copy the command above.'
          );
          this._joinHintEl.className = 'jp-OrbitAlertDialog-status jp-mod-error';
        } finally {
          ta.remove();
        }
      };
      if (
        typeof window !== 'undefined' &&
        window.isSecureContext &&
        navigator.clipboard?.writeText
      ) {
        void navigator.clipboard
          .writeText(text)
          .then(markCopied)
          .catch(fallbackCopy);
      } else {
        fallbackCopy();
      }
    });

    tunnelRow.appendChild(this._joinCmdCode);
    tunnelRow.appendChild(copyBtn);
    tunnelBox.appendChild(tunnelRow);
    tunnelBox.appendChild(this._joinHintEl);
    this.node.appendChild(tunnelBox);

    // One-Click SSH Push Deploy box (deploy directly from Hub without touching remote shell!)
    const sshBox = document.createElement('div');
    sshBox.className = 'jp-OrbitNodesDialog-tunnelBox';

    const sshHeader = document.createElement('div');
    sshHeader.className = 'jp-OrbitNodesDialog-tunnelHeader';
    const sshTitle = document.createElement('div');
    sshTitle.className = 'jp-OrbitAlertDialog-sectionTitle';
    sshTitle.textContent = trans.__('One-Click SSH Push Deploy (No Manual Paste)');
    sshHeader.appendChild(sshTitle);
    if (callbacks.onOpenHarnessSetup) {
      const setupBtn = document.createElement('button');
      setupBtn.type = 'button';
      setupBtn.className = 'jp-OrbitAlertDialog-inlineBtn';
      setupBtn.textContent = trans.__('⚡ Configure Local Agents (MCP)');
      setupBtn.addEventListener('click', () => {
        callbacks.onOpenHarnessSetup?.();
      });
      sshHeader.appendChild(setupBtn);
    }
    sshBox.appendChild(sshHeader);

    const sshSub = document.createElement('div');
    sshSub.className = 'jp-OrbitAlertDialog-status';
    sshSub.textContent = trans.__(
      'No JupyterLab or AI Agent required on the remote server — pushes a zero-dependency Python 3 background connector in ~3s.'
    );
    sshBox.appendChild(sshSub);

    const sshRow = document.createElement('div');
    sshRow.className = 'jp-OrbitNodesDialog-row';

    const sshTargetField = document.createElement('label');
    sshTargetField.className = 'jp-OrbitAlertDialog-field';
    sshTargetField.textContent = trans.__('SSH Target (user@host or ~/.ssh/config alias):');
    this._sshTargetInput = document.createElement('input');
    this._sshTargetInput.type = 'text';
    this._sshTargetInput.placeholder = trans.__('ubuntu@10.0.0.5');
    sshTargetField.appendChild(this._sshTargetInput);

    const sshNodeField = document.createElement('label');
    sshNodeField.className = 'jp-OrbitAlertDialog-field';
    sshNodeField.textContent = trans.__('Node ID / Display Name (optional):');
    this._sshNodeIdInput = document.createElement('input');
    this._sshNodeIdInput.type = 'text';
    this._sshNodeIdInput.placeholder = trans.__('gpu01');
    sshNodeField.appendChild(this._sshNodeIdInput);

    sshRow.appendChild(sshTargetField);
    sshRow.appendChild(sshNodeField);
    sshBox.appendChild(sshRow);

    const sshActRow = document.createElement('div');
    sshActRow.className = 'jp-OrbitNodesDialog-tunnelRow';
    const fullLabel = document.createElement('label');
    fullLabel.className = 'jp-OrbitHarnessDialog-skillToggle';
    this._sshInstallFull = document.createElement('input');
    this._sshInstallFull.type = 'checkbox';
    const fullText = document.createElement('span');
    fullText.textContent = trans.__(
      'Also install full OrbitTerm + Agent Harnesses on remote (optional)'
    );
    fullLabel.appendChild(this._sshInstallFull);
    fullLabel.appendChild(fullText);

    const sshDeployBtn = document.createElement('button');
    sshDeployBtn.type = 'button';
    sshDeployBtn.className = 'jp-OrbitAlertDialog-inlineBtn jp-mod-primary';
    sshDeployBtn.textContent = trans.__('Push Deploy via SSH');
    sshDeployBtn.addEventListener('click', () => {
      void this._handleSshDeploy(sshDeployBtn);
    });
    sshActRow.appendChild(fullLabel);
    sshActRow.appendChild(sshDeployBtn);
    sshBox.appendChild(sshActRow);

    this._sshStatusEl = document.createElement('div');
    this._sshStatusEl.className = 'jp-OrbitAlertDialog-status';
    sshBox.appendChild(this._sshStatusEl);
    this.node.appendChild(sshBox);

    updateJoinCmd();

    const divider = document.createElement('hr');
    divider.className = 'jp-OrbitAlertDialog-divider';
    this.node.appendChild(divider);

    const addTitle = document.createElement('div');
    addTitle.className = 'jp-OrbitAlertDialog-sectionTitle';
    addTitle.textContent = trans.__('Or Add Existing Remote OrbitTerm (HTTP/HTTPS)');
    this.node.appendChild(addTitle);

    const gridRow = document.createElement('div');
    gridRow.className = 'jp-OrbitNodesDialog-row';

    const idField = document.createElement('label');
    idField.className = 'jp-OrbitAlertDialog-field';
    idField.textContent = trans.__('Node ID (a-z, 0-9, _):');
    this._idInput = document.createElement('input');
    this._idInput.type = 'text';
    this._idInput.placeholder = trans.__('gpu01');
    idField.appendChild(this._idInput);
    gridRow.appendChild(idField);

    const nameField = document.createElement('label');
    nameField.className = 'jp-OrbitAlertDialog-field';
    nameField.textContent = trans.__('Display Name:');
    this._nameInput = document.createElement('input');
    this._nameInput.type = 'text';
    this._nameInput.placeholder = trans.__('A100-Train-01');
    nameField.appendChild(this._nameInput);
    gridRow.appendChild(nameField);
    this.node.appendChild(gridRow);

    const urlField = document.createElement('label');
    urlField.className = 'jp-OrbitAlertDialog-field';
    urlField.textContent = trans.__('Remote OrbitTerm HTTP URL:');
    this._urlInput = document.createElement('input');
    this._urlInput.type = 'url';
    this._urlInput.placeholder = trans.__('http://10.0.1.12:8888');
    urlField.appendChild(this._urlInput);
    this.node.appendChild(urlField);

    const tokenField = document.createElement('label');
    tokenField.className = 'jp-OrbitAlertDialog-field';
    tokenField.textContent = trans.__('Server Token:');
    this._tokenInput = document.createElement('input');
    this._tokenInput.type = 'password';
    this._tokenInput.placeholder = trans.__('Token from remote jupyter lab');
    tokenField.appendChild(this._tokenInput);
    this.node.appendChild(tokenField);

    const actionRow = document.createElement('div');
    actionRow.className = 'jp-OrbitAlertDialog-testRow';

    const testBtn = document.createElement('button');
    testBtn.type = 'button';
    testBtn.className = 'jp-OrbitAlertDialog-inlineBtn';
    testBtn.textContent = trans.__('Test Connection');
    testBtn.addEventListener('click', () => {
      void this._handleTest(testBtn);
    });

    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'jp-OrbitAlertDialog-inlineBtn jp-mod-primary';
    addBtn.textContent = trans.__('Add Machine');
    addBtn.addEventListener('click', () => {
      void this._handleAdd(addBtn);
    });

    this._statusEl = document.createElement('span');
    this._statusEl.className = 'jp-OrbitAlertDialog-status';

    actionRow.appendChild(testBtn);
    actionRow.appendChild(addBtn);
    actionRow.appendChild(this._statusEl);
    this.node.appendChild(actionRow);

    // Optional Ray cluster auto-discovery helper
    const rayDivider = document.createElement('hr');
    rayDivider.className = 'jp-OrbitAlertDialog-divider';
    this.node.appendChild(rayDivider);

    const rayRow = document.createElement('div');
    rayRow.className = 'jp-OrbitNodesDialog-rayRow';
    this._rayInput = document.createElement('input');
    this._rayInput.type = 'url';
    this._rayInput.value = 'http://127.0.0.1:8265';
    this._rayInput.placeholder = trans.__('Ray Dashboard URL (http://host:8265)');
    const rayBtn = document.createElement('button');
    rayBtn.type = 'button';
    rayBtn.className = 'jp-OrbitAlertDialog-inlineBtn';
    rayBtn.textContent = trans.__('Discover Ray Nodes');
    rayBtn.addEventListener('click', () => {
      void this._handleDiscoverRay(rayBtn);
    });
    rayRow.appendChild(this._rayInput);
    rayRow.appendChild(rayBtn);
    this.node.appendChild(rayRow);

    this._rayResults = document.createElement('div');
    this._rayResults.className = 'jp-OrbitNodesDialog-rayResults';
    this.node.appendChild(this._rayResults);

    void this._refreshList();
    void this._loadJoinInfo(updateJoinCmd);
  }

  private async _loadJoinInfo(updateJoinCmd: () => void): Promise<void> {
    try {
      const info: INodeJoinInfo = await fetchNodeJoinInfo(this._settings);
      if (info.recommendedHub) {
        this._joinHubInput.value = info.recommendedHub;
      }
      this._joinToken = info.token || '';
      updateJoinCmd();
      if (info.loopbackOnly) {
        this._joinHintEl.textContent = this._trans.__(
          'Note: Hub is listening on localhost only (%1). Restart with --ip=0.0.0.0 so other machines can reach %2.',
          info.bindIp || '127.0.0.1',
          info.recommendedHub
        );
        this._joinHintEl.className = 'jp-OrbitAlertDialog-status jp-mod-error';
      } else if (info.isLoopback && info.lanIp) {
        this._joinHintEl.textContent = this._trans.__(
          'Auto-filled LAN address (%1) & Hub token — copy and run on any remote machine.',
          info.lanIp
        );
      }
    } catch {
      // Keep fallback hub URL if join-info endpoint is unavailable.
    }
  }

  private async _refreshList(): Promise<void> {
    try {
      const nodes = await fetchRemoteNodes(this._settings);
      this._renderList(nodes);
    } catch (err) {
      this._listContainer.textContent =
        err instanceof Error
          ? err.message
          : this._trans.__('Failed to load remote machines.');
    }
  }

  private _renderList(nodes: IRemoteNodeInfo[]): void {
    this._listContainer.textContent = '';
    if (nodes.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'jp-OrbitNodesDialog-empty';
      empty.textContent = this._trans.__(
        'No remote machines added yet. Add a remote OrbitTerm HTTP URL below.'
      );
      this._listContainer.appendChild(empty);
      return;
    }

    for (const node of nodes) {
      const card = document.createElement('div');
      card.className = 'jp-OrbitNodesDialog-card';

      const info = document.createElement('div');
      info.className = 'jp-OrbitNodesDialog-cardInfo';

      const titleLine = document.createElement('div');
      titleLine.className = 'jp-OrbitNodesDialog-cardTitle';
      const dot = document.createElement('span');
      dot.className = node.online
        ? 'jp-OrbitNodesDialog-dot jp-mod-online'
        : 'jp-OrbitNodesDialog-dot jp-mod-offline';
      const nameSpan = document.createElement('span');
      nameSpan.textContent = `${node.name} (${node.id})`;
      const transportPill = document.createElement('span');
      const transport =
        node.transport ?? (node.online ? 'http' : 'offline');
      transportPill.className = `jp-OrbitNodesDialog-transport jp-mod-${transport}`;
      transportPill.textContent =
        transport === 'ws-tunnel'
          ? this._trans.__('WS-TUNNEL')
          : transport === 'ws-forward'
            ? this._trans.__('WS')
            : transport === 'http'
              ? this._trans.__('HTTP')
              : this._trans.__('OFFLINE');
      const metaSpan = document.createElement('span');
      metaSpan.className = 'jp-OrbitNodesDialog-cardMeta';
      metaSpan.textContent = node.online
        ? `${node.latencyMs}ms · ${node.terminalCount} term(s)`
        : node.error || this._trans.__('Offline');
      titleLine.appendChild(dot);
      titleLine.appendChild(nameSpan);
      titleLine.appendChild(transportPill);
      titleLine.appendChild(metaSpan);
      info.appendChild(titleLine);

      const subLine = document.createElement('div');
      subLine.className = 'jp-OrbitNodesDialog-cardSub';
      const hwParts: string[] = [node.url];
      if (node.stats?.cpuPercent !== null && node.stats?.cpuPercent !== undefined) {
        hwParts.push(`CPU ${Math.round(node.stats.cpuPercent)}%`);
      }
      if (node.stats?.gpu) {
        hwParts.push(
          `GPU ${node.stats.gpu.vramUsedGb.toFixed(1)}/${Math.round(node.stats.gpu.vramTotalGb)}G`
        );
      }
      subLine.textContent = hwParts.join(' · ');
      info.appendChild(subLine);

      const btns = document.createElement('div');
      btns.className = 'jp-OrbitNodesDialog-cardActions';

      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'jp-OrbitAlertDialog-inlineBtn jp-mod-primary';
      openBtn.textContent = this._trans.__('+ Terminal');
      openBtn.disabled = !node.online;
      openBtn.addEventListener('click', () => {
        openBtn.disabled = true;
        void this._callbacks
          .onOpenRemoteTerminal(node)
          .then(opened => {
            if (opened) {
              this._closeDialog();
            }
          })
          .finally(() => {
            openBtn.disabled = false;
          });
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'jp-OrbitAlertDialog-inlineBtn';
      delBtn.textContent =
        node.transport === 'ws-tunnel'
          ? this._trans.__('Disconnect')
          : this._trans.__('Remove');
      delBtn.addEventListener('click', () => {
        delBtn.disabled = true;
        void deleteRemoteNode(this._settings, node.id)
          .then(() => {
            this._callbacks.onNodesChanged();
            return this._refreshList();
          })
          .catch(err => {
            this._setStatus(
              err instanceof Error
                ? err.message
                : this._trans.__('Failed to remove node.'),
              true
            );
          })
          .finally(() => {
            delBtn.disabled = false;
          });
      });

      btns.appendChild(openBtn);
      btns.appendChild(delBtn);

      card.appendChild(info);
      card.appendChild(btns);
      this._listContainer.appendChild(card);
    }
  }

  private async _handleTest(btn: HTMLButtonElement): Promise<void> {
    const url = this._urlInput.value.trim();
    if (!url) {
      this._setStatus(this._trans.__('Enter a remote URL first.'), true);
      return;
    }
    btn.disabled = true;
    this._setStatus(this._trans.__('Testing…'), false);
    try {
      const res = await testRemoteNode(this._settings, {
        id: this._idInput.value.trim() || undefined,
        url,
        token: this._tokenInput.value.trim()
      });
      if (res.online) {
        const gpu = res.stats?.gpu ? ` · ${res.stats.gpu.name}` : '';
        this._setStatus(
          this._trans.__('Online ✓ (%1ms%2)', res.latencyMs, gpu),
          false,
          true
        );
      } else {
        this._setStatus(
          res.error || this._trans.__('Connection failed'),
          true
        );
      }
    } catch (err) {
      this._setStatus(
        err instanceof Error ? err.message : this._trans.__('Test failed'),
        true
      );
    } finally {
      btn.disabled = false;
    }
  }

  private async _handleAdd(btn: HTMLButtonElement): Promise<void> {
    const url = this._urlInput.value.trim();
    const id = this._idInput.value.trim();
    const name = this._nameInput.value.trim() || id;
    if (!id || !url) {
      this._setStatus(this._trans.__('Node ID and URL are required.'), true);
      return;
    }
    btn.disabled = true;
    this._setStatus(this._trans.__('Saving…'), false);
    try {
      const res = await saveRemoteNode(this._settings, {
        id,
        name,
        url,
        token: this._tokenInput.value.trim(),
        enabled: true
      });
      if (res.ok && res.node) {
        this._idInput.value = '';
        this._nameInput.value = '';
        this._urlInput.value = '';
        this._tokenInput.value = '';
        this._setStatus(
          res.node.online
            ? this._trans.__('Added %1 ✓', res.node.name)
            : this._trans.__('Saved %1 (currently offline)', res.node.name),
          false,
          res.node.online
        );
        this._callbacks.onNodesChanged();
        await this._refreshList();
      } else {
        this._setStatus(
          res.error || this._trans.__('Failed to add machine'),
          true
        );
      }
    } catch (err) {
      this._setStatus(
        err instanceof Error ? err.message : this._trans.__('Save failed'),
        true
      );
    } finally {
      btn.disabled = false;
    }
  }

  private async _handleDiscoverRay(btn: HTMLButtonElement): Promise<void> {
    const dashUrl = this._rayInput.value.trim();
    if (!dashUrl) {
      return;
    }
    btn.disabled = true;
    this._rayResults.textContent = this._trans.__('Querying Ray Dashboard…');
    try {
      const res = await discoverRayNodes(this._settings, dashUrl);
      this._rayResults.textContent = '';
      if (!res.ok) {
        this._rayResults.textContent =
          res.error || this._trans.__('Ray Dashboard unreachable.');
        return;
      }
      if (res.nodes.length === 0) {
        this._rayResults.textContent = this._trans.__('No alive Ray nodes found.');
        return;
      }
      for (const item of res.nodes) {
        const pill = document.createElement('button');
        pill.type = 'button';
        pill.className = 'jp-OrbitAlertDialog-presetBtn';
        const gpuLabel = item.gpuCount > 0 ? ` · ${item.gpuCount} GPU` : '';
        pill.textContent = `${item.id} (${item.ip}${gpuLabel})`;
        pill.title = this._trans.__('Click to fill form with %1', item.suggestedUrl);
        pill.addEventListener('click', () => {
          this._idInput.value = item.id;
          this._nameInput.value = item.name;
          this._urlInput.value = item.suggestedUrl;
        });
        this._rayResults.appendChild(pill);
      }
    } catch (err) {
      this._rayResults.textContent =
        err instanceof Error ? err.message : this._trans.__('Ray query failed');
    } finally {
      btn.disabled = false;
    }
  }

  private async _handleSshDeploy(btn: HTMLButtonElement): Promise<void> {
    const target = this._sshTargetInput.value.trim();
    if (!target) {
      this._sshStatusEl.textContent = this._trans.__(
        'Enter an SSH target such as ubuntu@10.0.0.5.'
      );
      this._sshStatusEl.className = 'jp-OrbitAlertDialog-status jp-mod-error';
      return;
    }
    btn.disabled = true;
    this._sshStatusEl.textContent = this._sshInstallFull.checked
      ? this._trans.__('Installing full OrbitTerm on %1 via SSH…', target)
      : this._trans.__('Pushing zero-install worker to %1 via SSH…', target);
    this._sshStatusEl.className = 'jp-OrbitAlertDialog-status';
    try {
      const nodeId = this._sshNodeIdInput.value.trim();
      const res = await sshDeployRemoteNode(this._settings, {
        target,
        nodeId: nodeId || undefined,
        name: nodeId || undefined,
        hubUrl: this._joinHubInput.value.trim() || undefined,
        installFull: this._sshInstallFull.checked
      });
      if (res.ok) {
        this._sshStatusEl.textContent = res.installFull
          ? this._trans.__('Installed full OrbitTerm on %1!', target)
          : res.online
            ? this._trans.__(
                'Connected! Remote worker "%1" is now ONLINE in OrbitTerm.',
                res.nodeId || target
              )
            : this._trans.__(
                'Deployed worker "%1" (PID %2) — connecting to Hub…',
                res.nodeId || target,
                res.pid || '?'
              );
        this._sshStatusEl.className = 'jp-OrbitAlertDialog-status jp-mod-ok';
        await this._refreshList();
        this._callbacks.onNodesChanged();
      } else {
        this._sshStatusEl.textContent =
          res.error || this._trans.__('SSH deploy failed.');
        this._sshStatusEl.className = 'jp-OrbitAlertDialog-status jp-mod-error';
      }
    } catch (err) {
      this._sshStatusEl.textContent =
        err instanceof Error ? err.message : String(err);
      this._sshStatusEl.className = 'jp-OrbitAlertDialog-status jp-mod-error';
    } finally {
      btn.disabled = false;
    }
  }

  private _setStatus(msg: string, isError: boolean, isOk = false): void {
    this._statusEl.textContent = msg;
    this._statusEl.className = isError
      ? 'jp-OrbitAlertDialog-status jp-mod-error'
      : isOk
        ? 'jp-OrbitAlertDialog-status jp-mod-ok'
        : 'jp-OrbitAlertDialog-status';
  }

  private _settings: ServerConnection.ISettings;
  private _trans: TranslationBundle;
  private _callbacks: IRemoteMachinesCallbacks;
  private _closeDialog: () => void;
  private _listContainer: HTMLDivElement;
  private _idInput: HTMLInputElement;
  private _nameInput: HTMLInputElement;
  private _urlInput: HTMLInputElement;
  private _tokenInput: HTMLInputElement;
  private _statusEl: HTMLSpanElement;
  private _rayInput: HTMLInputElement;
  private _rayResults: HTMLDivElement;
  private _joinHubInput: HTMLInputElement;
  private _joinIdInput: HTMLInputElement;
  private _joinCmdCode: HTMLElement;
  private _joinHintEl: HTMLDivElement;
  private _sshTargetInput: HTMLInputElement;
  private _sshNodeIdInput: HTMLInputElement;
  private _sshInstallFull: HTMLInputElement;
  private _sshStatusEl: HTMLDivElement;
  private _joinToken = '';
  private _joinMode: 'bootstrap' | 'jlab' = 'bootstrap';
  private _joinCmdText = '';
}

/**
 * Show the Multi-Host Remote Machines (HTTP Hub) dialog.
 */
export async function showRemoteMachinesDialog(
  serverSettings: ServerConnection.ISettings,
  trans: TranslationBundle,
  callbacks: IRemoteMachinesCallbacks
): Promise<void> {
  let activeDialog: Dialog<unknown> | null = null;
  const body = new RemoteMachinesDialogBody(
    serverSettings,
    trans,
    callbacks,
    () => {
      activeDialog?.resolve(0);
    }
  );
  activeDialog = new Dialog({
    title: trans.__('Remote Machines (HTTP Hub)'),
    body,
    buttons: [Dialog.okButton({ label: trans.__('Done') })]
  });
  await activeDialog.launch();
}
