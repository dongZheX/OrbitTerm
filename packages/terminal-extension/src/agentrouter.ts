// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { Dialog } from '@jupyterlab/apputils';
import type { ServerConnection } from '@jupyterlab/services';
import type { TranslationBundle } from '@jupyterlab/translation';
import { Widget } from '@lumino/widgets';
import type { IRouterAgentRoute, IRouterPeerInfo } from './agentapi';
import {
  deleteRouterPeer,
  fetchRouterAgents,
  fetchRouterPeers,
  upsertRouterPeer
} from './agentapi';

class AgentRouterDialogBody extends Widget {
  constructor(
    serverSettings: ServerConnection.ISettings,
    trans: TranslationBundle,
    onFocusTerminal?: (terminalName: string) => void
  ) {
    super();
    this._settings = serverSettings;
    this._trans = trans;
    this._onFocusTerminal = onFocusTerminal;
    this.addClass('jp-OrbitAlertDialog');
    this.addClass('jp-OrbitRouterDialog');

    const intro = document.createElement('div');
    intro.className = 'jp-OrbitAlertDialog-status';
    intro.textContent = trans.__(
      'OrbitSwitch Agent Router (`orbitterm-router/1.0`): discover every ready Agent across local terminals, connected worker nodes, federated peer Hubs, and STAP share links, and operate them via one unified protocol (MCP / HTTP / `jlab router`).'
    );
    this.node.appendChild(intro);

    const toolbar = document.createElement('div');
    toolbar.className = 'jp-OrbitRouterDialog-toolbar';

    this._summaryEl = document.createElement('div');
    this._summaryEl.className = 'jp-OrbitRouterDialog-summary';
    this._summaryEl.textContent = trans.__('Scanning OrbitSwitch routes…');

    const controls = document.createElement('div');
    controls.className = 'jp-OrbitRouterDialog-controls';

    const readyLabel = document.createElement('label');
    readyLabel.className = 'jp-OrbitHarnessDialog-skillToggle';
    this._readyOnlyCb = document.createElement('input');
    this._readyOnlyCb.type = 'checkbox';
    this._readyOnlyCb.addEventListener('change', () => {
      void this._refresh();
    });
    const readyText = document.createElement('span');
    readyText.textContent = trans.__('Ready only');
    readyLabel.appendChild(this._readyOnlyCb);
    readyLabel.appendChild(readyText);

    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'jp-OrbitAlertDialog-inlineBtn';
    refreshBtn.textContent = trans.__('Refresh');
    refreshBtn.addEventListener('click', () => {
      void this._refresh();
    });

    controls.appendChild(readyLabel);
    controls.appendChild(refreshBtn);
    toolbar.appendChild(this._summaryEl);
    toolbar.appendChild(controls);
    this.node.appendChild(toolbar);

    this._routesEl = document.createElement('div');
    this._routesEl.className = 'jp-OrbitHarnessDialog-list';
    this._routesEl.textContent = trans.__('Loading routes…');
    this.node.appendChild(this._routesEl);

    // Federated Peer section (Peer Hub or STAP Share Link)
    const peerBox = document.createElement('div');
    peerBox.className = 'jp-OrbitNodesDialog-tunnelBox';

    const peerTitle = document.createElement('div');
    peerTitle.className = 'jp-OrbitAlertDialog-sectionTitle';
    peerTitle.textContent = trans.__(
      'Federated Peers (Peer OrbitTerm Hub or STAP Share URL)'
    );
    peerBox.appendChild(peerTitle);

    this._peersListEl = document.createElement('div');
    this._peersListEl.className = 'jp-OrbitRouterDialog-peerList';
    peerBox.appendChild(this._peersListEl);

    const addPeerDetails = document.createElement('details');
    addPeerDetails.className = 'jp-OrbitRouterDialog-peerDetails';
    const addPeerSummary = document.createElement('summary');
    addPeerSummary.className = 'jp-OrbitRouterDialog-peerSummary';
    addPeerSummary.textContent = trans.__(
      '+ Add Federated Peer Hub or STAP Share Link'
    );
    addPeerDetails.appendChild(addPeerSummary);

    const peerRow = document.createElement('div');
    peerRow.className = 'jp-OrbitNodesDialog-row';

    const idField = document.createElement('label');
    idField.className = 'jp-OrbitAlertDialog-field';
    idField.textContent = trans.__('Peer ID:');
    this._peerIdInput = document.createElement('input');
    this._peerIdInput.type = 'text';
    this._peerIdInput.placeholder = trans.__('partner_a100');
    idField.appendChild(this._peerIdInput);

    const urlField = document.createElement('label');
    urlField.className = 'jp-OrbitAlertDialog-field';
    urlField.textContent = trans.__('Hub URL or STAP Share URL:');
    this._peerUrlInput = document.createElement('input');
    this._peerUrlInput.type = 'url';
    this._peerUrlInput.placeholder = trans.__(
      'https://hub:8888 or .../lab/share/t/<token>'
    );
    urlField.appendChild(this._peerUrlInput);

    peerRow.appendChild(idField);
    peerRow.appendChild(urlField);
    addPeerDetails.appendChild(peerRow);

    const peerRow2 = document.createElement('div');
    peerRow2.className = 'jp-OrbitNodesDialog-row';

    const tokenField = document.createElement('label');
    tokenField.className = 'jp-OrbitAlertDialog-field';
    tokenField.textContent = trans.__('Hub Token (blank for STAP URL):');
    this._peerTokenInput = document.createElement('input');
    this._peerTokenInput.type = 'password';
    this._peerTokenInput.placeholder = trans.__('Optional for peer Hub');
    tokenField.appendChild(this._peerTokenInput);

    const tagsField = document.createElement('label');
    tagsField.className = 'jp-OrbitAlertDialog-field';
    tagsField.textContent = trans.__('Tags (comma-separated):');
    this._peerTagsInput = document.createElement('input');
    this._peerTagsInput.type = 'text';
    this._peerTagsInput.placeholder = trans.__('gpu, coder');
    tagsField.appendChild(this._peerTagsInput);

    peerRow2.appendChild(tokenField);
    peerRow2.appendChild(tagsField);
    addPeerDetails.appendChild(peerRow2);

    const peerActions = document.createElement('div');
    peerActions.className = 'jp-OrbitHarnessDialog-actions';
    const addPeerBtn = document.createElement('button');
    addPeerBtn.type = 'button';
    addPeerBtn.className = 'jp-OrbitAlertDialog-inlineBtn jp-mod-primary';
    addPeerBtn.textContent = trans.__('Add Federated Peer');
    addPeerBtn.addEventListener('click', () => {
      void this._handleAddPeer(addPeerBtn);
    });
    peerActions.appendChild(addPeerBtn);
    addPeerDetails.appendChild(peerActions);
    peerBox.appendChild(addPeerDetails);
    this.node.appendChild(peerBox);

    const cliHint = document.createElement('code');
    cliHint.className = 'jp-OrbitNodesDialog-tunnelCmd';
    cliHint.textContent = trans.__(
      'jlab router ls --ready  |  MCP: orbitterm_router_discover / orbitterm_router_operate'
    );
    this.node.appendChild(cliHint);

    this._statusEl = document.createElement('div');
    this._statusEl.className = 'jp-OrbitAlertDialog-status';
    this.node.appendChild(this._statusEl);

    void this._refresh();
  }

  private async _refresh(): Promise<void> {
    try {
      const [discover, peers] = await Promise.all([
        fetchRouterAgents(this._settings, {
          readyOnly: this._readyOnlyCb.checked
        }),
        fetchRouterPeers(this._settings)
      ]);
      this._summaryEl.textContent = this._trans.__(
        '%1 ready agent(s) · %2 ready shell(s) · %3 total routes',
        String(discover.readyAgentsCount),
        String(discover.readyShellsCount),
        String(discover.totalCount)
      );
      this._renderRoutes(discover.agents);
      this._renderPeers(peers);
    } catch (err) {
      this._statusEl.textContent =
        err instanceof Error ? err.message : String(err);
      this._statusEl.className = 'jp-OrbitAlertDialog-status jp-mod-error';
    }
  }

  private _renderRoutes(routes: IRouterAgentRoute[]): void {
    this._routesEl.textContent = '';
    if (routes.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'jp-OrbitAlertDialog-status';
      empty.textContent = this._trans.__('No matching Agent routes found.');
      this._routesEl.appendChild(empty);
      return;
    }

    for (const r of routes) {
      const row = document.createElement('div');
      row.className = 'jp-OrbitHarnessDialog-row jp-OrbitRouterDialog-row';

      const info = document.createElement('div');
      info.className = 'jp-OrbitHarnessDialog-info';

      const top = document.createElement('div');
      top.className = 'jp-OrbitHarnessDialog-top';

      const addrEl = document.createElement('span');
      addrEl.className = 'jp-OrbitHarnessDialog-name';
      addrEl.textContent = r.alias ? `${r.address} (${r.alias})` : r.address;
      top.appendChild(addrEl);

      const badges = document.createElement('span');
      badges.className = 'jp-OrbitHarnessDialog-badges';

      const statusBadge = document.createElement('span');
      statusBadge.className =
        r.readiness === 'ready'
          ? 'jp-OrbitHarnessDialog-badge jp-mod-ok'
          : r.readiness === 'waiting' || r.readiness === 'leased'
            ? 'jp-OrbitHarnessDialog-badge jp-mod-detected'
            : 'jp-OrbitHarnessDialog-badge';
      statusBadge.textContent = r.readiness.toUpperCase();
      badges.appendChild(statusBadge);

      const kindBadge = document.createElement('span');
      kindBadge.className = r.isAgent
        ? 'jp-OrbitHarnessDialog-badge jp-mod-skill'
        : 'jp-OrbitHarnessDialog-badge';
      kindBadge.textContent = r.agentKind ?? this._trans.__('shell');
      badges.appendChild(kindBadge);

      top.appendChild(badges);

      const meta = document.createElement('div');
      meta.className = 'jp-OrbitHarnessDialog-path';
      const parts: string[] = [];
      if (r.cwd) {
        parts.push(r.cwd);
      }
      if (r.tags.length > 0) {
        parts.push(`#${r.tags.slice(0, 5).join(' #')}`);
      }
      if (r.lease) {
        parts.push(`leased:${r.lease.owner}`);
      }
      meta.textContent = parts.join(' · ') || r.nodeName;

      info.appendChild(top);
      info.appendChild(meta);
      row.appendChild(info);

      const actions = document.createElement('div');
      actions.className = 'jp-OrbitRouterDialog-rowActions';

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'jp-OrbitAlertDialog-inlineBtn';
      copyBtn.textContent = this._trans.__('Copy');
      copyBtn.addEventListener('click', () => {
        if (navigator.clipboard?.writeText) {
          void navigator.clipboard.writeText(r.address).then(() => {
            copyBtn.textContent = this._trans.__('Copied');
            window.setTimeout(() => {
              copyBtn.textContent = this._trans.__('Copy');
            }, 1400);
          });
        }
      });
      actions.appendChild(copyBtn);

      if (
        this._onFocusTerminal &&
        (r.source === 'local' || r.source === 'node')
      ) {
        const focusBtn = document.createElement('button');
        focusBtn.type = 'button';
        focusBtn.className = 'jp-OrbitAlertDialog-inlineBtn';
        focusBtn.textContent = this._trans.__('Open');
        focusBtn.addEventListener('click', () => {
          this._onFocusTerminal?.(r.terminal);
        });
        actions.appendChild(focusBtn);
      }

      row.appendChild(actions);
      this._routesEl.appendChild(row);
    }
  }

  private _renderPeers(peers: IRouterPeerInfo[]): void {
    this._peersListEl.textContent = '';
    if (peers.length === 0) {
      const hint = document.createElement('div');
      hint.className = 'jp-OrbitAlertDialog-status';
      hint.textContent = this._trans.__(
        'No federated peers yet. Add a remote OrbitTerm Hub or STAP share link below.'
      );
      this._peersListEl.appendChild(hint);
      return;
    }
    for (const p of peers) {
      const chip = document.createElement('div');
      chip.className = 'jp-OrbitRouterDialog-peerRow';
      const label = document.createElement('span');
      label.className = 'jp-OrbitHarnessDialog-path';
      label.textContent = `${p.id} [${p.kind.toUpperCase()}] ${p.url ?? p.shareUrl ?? ''}`;
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'jp-OrbitAlertDialog-inlineBtn';
      del.textContent = this._trans.__('Remove');
      del.addEventListener('click', () => {
        del.disabled = true;
        void deleteRouterPeer(this._settings, p.id)
          .then(() => this._refresh())
          .finally(() => {
            del.disabled = false;
          });
      });
      chip.appendChild(label);
      chip.appendChild(del);
      this._peersListEl.appendChild(chip);
    }
  }

  private async _handleAddPeer(btn: HTMLButtonElement): Promise<void> {
    const id = this._peerIdInput.value.trim();
    const url = this._peerUrlInput.value.trim();
    if (!id || !url) {
      this._statusEl.textContent = this._trans.__(
        'Enter both Peer ID and Hub/STAP URL.'
      );
      this._statusEl.className = 'jp-OrbitAlertDialog-status jp-mod-error';
      return;
    }
    const isStap = url.includes('/lab/share/t/');
    const tags = this._peerTagsInput.value
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
    btn.disabled = true;
    try {
      await upsertRouterPeer(this._settings, {
        id,
        kind: isStap ? 'stap' : 'hub',
        url: isStap ? undefined : url,
        shareUrl: isStap ? url : undefined,
        token: isStap ? undefined : this._peerTokenInput.value.trim(),
        tags
      });
      this._peerIdInput.value = '';
      this._peerUrlInput.value = '';
      this._peerTokenInput.value = '';
      this._peerTagsInput.value = '';
      this._statusEl.textContent = this._trans.__(
        'Added federated peer "%1".',
        id
      );
      this._statusEl.className = 'jp-OrbitAlertDialog-status jp-mod-ok';
      await this._refresh();
    } catch (err) {
      this._statusEl.textContent =
        err instanceof Error ? err.message : String(err);
      this._statusEl.className = 'jp-OrbitAlertDialog-status jp-mod-error';
    } finally {
      btn.disabled = false;
    }
  }

  private _settings: ServerConnection.ISettings;
  private _trans: TranslationBundle;
  private _onFocusTerminal?: (terminalName: string) => void;
  private _summaryEl: HTMLDivElement;
  private _readyOnlyCb: HTMLInputElement;
  private _routesEl: HTMLDivElement;
  private _peersListEl: HTMLDivElement;
  private _peerIdInput: HTMLInputElement;
  private _peerUrlInput: HTMLInputElement;
  private _peerTokenInput: HTMLInputElement;
  private _peerTagsInput: HTMLInputElement;
  private _statusEl: HTMLDivElement;
}

export async function showAgentRouterDialog(
  serverSettings: ServerConnection.ISettings,
  trans: TranslationBundle,
  onFocusTerminal?: (terminalName: string) => void
): Promise<void> {
  const body = new AgentRouterDialogBody(
    serverSettings,
    trans,
    onFocusTerminal
  );
  const dialog = new Dialog({
    title: trans.__('OrbitSwitch — Agent Router'),
    body,
    buttons: [Dialog.okButton({ label: trans.__('Close') })]
  });
  await dialog.launch();
}
