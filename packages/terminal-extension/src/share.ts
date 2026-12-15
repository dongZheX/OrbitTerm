// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { Dialog } from '@jupyterlab/apputils';
import type { ServerConnection } from '@jupyterlab/services';
import type { TranslationBundle } from '@jupyterlab/translation';
import { Widget } from '@lumino/widgets';
import type { ITerminalShareInfo } from './agentapi';
import {
  createTerminalShare,
  fetchTerminalShares,
  revokeTerminalShare
} from './agentapi';

function buildShareUrl(
  settings: ServerConnection.ISettings,
  path: string
): string {
  const cleanPath = path.replace(/^\/+/, '');
  const rawBase = (settings.baseUrl || '').replace(/\/+$/, '');
  const originBase = rawBase.startsWith('http')
    ? rawBase
    : typeof window !== 'undefined' && window.location?.origin
      ? `${window.location.origin}${rawBase}`
      : '';
  return originBase ? `${originBase}/${cleanPath}` : `/${cleanPath}`;
}

function buildAgentPrompt(url: string, mode: 'rw' | 'ro'): string {
  const apiBase = url.replace('/lab/share/t/', '/lab/share/api/');
  if (mode === 'ro') {
    return [
      `You have VIEW-ONLY access to a shared OrbitTerm terminal (STAP v1): ${url}`,
      `Read structured inner agent context (CWD, Git diff, transcript, screen — zero PTY writes): curl -s "${apiBase}/context"`,
      `Inspect state/process/cwd/git/output: curl -s "${apiBase}/status"`,
      `Read latest lines: curl -s "${apiBase}/read?lines=60"`,
      `Wait until idle/pattern: curl -s -X POST "${apiBase}/wait" -H "Content-Type: application/json" -d '{"until":"idle","idleSeconds":2.5,"timeout":30}'`,
      `Or with jlab CLI: jlab guest context "${url}" | jlab guest wait "${url}" --idle 2.5`
    ].join('\n');
  }
  return [
    `You have INTERACTIVE access to a single shared OrbitTerm terminal (STAP v1): ${url}`,
    `1. Read structured context (CWD, Git diff, transcript — read-only): curl -s "${apiBase}/context"`,
    `2. Inspect inner agent/shell state & output: curl -s "${apiBase}/status"`,
    `3. Send prompt/command (optional "targetMode":"shell" blocks interactive agents; "agent" requires one): curl -s -X POST "${apiBase}/input" -H "Content-Type: application/json" -d '{"text":"<prompt>","enter":true}'`,
    `4. Send control keys (ctrl+c/esc/tab/shift+tab/up/down/enter): curl -s -X POST "${apiBase}/input" -H "Content-Type: application/json" -d '{"keys":["down","enter"]}'`,
    `5. Wait for inner agent to finish/pause: curl -s -X POST "${apiBase}/wait" -H "Content-Type: application/json" -d '{"until":"idle","idleSeconds":2.5,"timeout":30}'`,
    `6. Or with jlab CLI: jlab guest context/status/send/key/wait "${url}"`
  ].join('\n');
}

function copyTextInContainer(
  container: HTMLElement,
  text: string,
  onSuccess: () => void,
  onFail?: () => void
): void {
  // Mount fallback textarea INSIDE the dialog container so JupyterLab Dialog's
  // focus trap (`_evtFocus`) does not steal focus before execCommand('copy').
  const fallbackSync = (): boolean => {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', 'true');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.top = '0';
    ta.style.opacity = '0';
    container.appendChild(ta);
    ta.focus({ preventScroll: true });
    ta.select();
    ta.setSelectionRange(0, text.length);
    let copied: boolean;
    try {
      copied = document.execCommand('copy');
    } catch {
      copied = false;
    } finally {
      ta.remove();
    }
    return copied;
  };

  if (
    typeof window !== 'undefined' &&
    window.isSecureContext &&
    navigator.clipboard?.writeText
  ) {
    void navigator.clipboard
      .writeText(text)
      .then(() => {
        onSuccess();
      })
      .catch(() => {
        if (fallbackSync()) {
          onSuccess();
        } else {
          onFail?.();
        }
      });
    return;
  }

  if (fallbackSync()) {
    onSuccess();
  } else {
    onFail?.();
  }
}

class ShareTerminalDialogBody extends Widget {
  constructor(
    serverSettings: ServerConnection.ISettings,
    trans: TranslationBundle,
    terminalName: string,
    label: string
  ) {
    super();
    this._settings = serverSettings;
    this._trans = trans;
    this._terminalName = terminalName;
    this._label = label;
    this.addClass('jp-OrbitAlertDialog');
    this.addClass('jp-OrbitNodesDialog');

    const intro = document.createElement('div');
    intro.className = 'jp-OrbitAlertDialog-status';
    intro.textContent = trans.__(
      'Anyone with this scoped link can ONLY access this single terminal (%1). They cannot view other terminals, files, kernels, or server settings.',
      label
    );
    this.node.appendChild(intro);

    const row = document.createElement('div');
    row.className = 'jp-OrbitNodesDialog-row';

    const modeField = document.createElement('label');
    modeField.className = 'jp-OrbitAlertDialog-field';
    modeField.textContent = trans.__('Permission:');
    this._modeSelect = document.createElement('select');
    const rwOpt = document.createElement('option');
    rwOpt.value = 'rw';
    rwOpt.textContent = trans.__('Interactive (Read & Write)');
    const roOpt = document.createElement('option');
    roOpt.value = 'ro';
    roOpt.textContent = trans.__('View-Only (Spectator)');
    this._modeSelect.appendChild(rwOpt);
    this._modeSelect.appendChild(roOpt);
    modeField.appendChild(this._modeSelect);
    row.appendChild(modeField);

    const ttlField = document.createElement('label');
    ttlField.className = 'jp-OrbitAlertDialog-field';
    ttlField.textContent = trans.__('Expires In:');
    this._ttlSelect = document.createElement('select');
    const ttlOptions: Array<[string, string]> = [
      ['3600', trans.__('1 hour')],
      ['21600', trans.__('6 hours')],
      ['86400', trans.__('24 hours')],
      ['604800', trans.__('7 days')],
      ['0', trans.__('Never (until revoked)')]
    ];
    for (const [val, text] of ttlOptions) {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = text;
      if (val === '86400') {
        opt.selected = true;
      }
      this._ttlSelect.appendChild(opt);
    }
    ttlField.appendChild(this._ttlSelect);
    row.appendChild(ttlField);
    this.node.appendChild(row);

    const actionRow = document.createElement('div');
    actionRow.className = 'jp-OrbitAlertDialog-testRow';
    const createBtn = document.createElement('button');
    createBtn.type = 'button';
    createBtn.className = 'jp-OrbitAlertDialog-inlineBtn jp-mod-primary';
    createBtn.textContent = trans.__('Create Share Link');
    createBtn.addEventListener('click', () => {
      void this._handleCreate(createBtn);
    });
    this._statusEl = document.createElement('span');
    this._statusEl.className = 'jp-OrbitAlertDialog-status';
    actionRow.appendChild(createBtn);
    actionRow.appendChild(this._statusEl);
    this.node.appendChild(actionRow);

    this._latestBox = document.createElement('div');
    this._latestBox.className = 'jp-OrbitNodesDialog-tunnelBox';
    this._latestBox.style.display = 'none';
    this.node.appendChild(this._latestBox);

    const divider = document.createElement('hr');
    divider.className = 'jp-OrbitAlertDialog-divider';
    this.node.appendChild(divider);

    const listTitle = document.createElement('div');
    listTitle.className = 'jp-OrbitAlertDialog-sectionTitle';
    listTitle.textContent = trans.__('Active Share Links for This Terminal');
    this.node.appendChild(listTitle);

    this._listContainer = document.createElement('div');
    this._listContainer.className = 'jp-OrbitNodesDialog-list';
    this._listContainer.textContent = trans.__('Loading share links…');
    this.node.appendChild(this._listContainer);

    void this._refreshList();
  }

  private async _refreshList(): Promise<void> {
    try {
      const shares = await fetchTerminalShares(
        this._settings,
        this._terminalName
      );
      this._renderList(shares);
    } catch (err) {
      this._listContainer.textContent =
        err instanceof Error
          ? err.message
          : this._trans.__('Failed to load share links.');
    }
  }

  private _showLatestUrl(
    url: string,
    mode: 'rw' | 'ro',
    autoCopy = true
  ): void {
    this._latestBox.style.display = 'flex';
    this._latestBox.textContent = '';
    const row = document.createElement('div');
    row.className = 'jp-OrbitNodesDialog-tunnelRow';
    const urlInput = document.createElement('input');
    urlInput.type = 'text';
    urlInput.readOnly = true;
    urlInput.value = url;
    urlInput.className = 'jp-OrbitNodesDialog-tunnelCmd';
    urlInput.addEventListener('click', () => {
      urlInput.select();
    });
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'jp-OrbitAlertDialog-inlineBtn jp-mod-primary';
    copyBtn.textContent = this._trans.__('Copy Link');
    const flashCopied = (): void => {
      copyBtn.textContent = this._trans.__('Copied ✓');
      window.setTimeout(() => {
        copyBtn.textContent = this._trans.__('Copy Link');
      }, 1600);
    };
    const onCopyFail = (): void => {
      urlInput.focus();
      urlInput.select();
      this._setStatus(
        this._trans.__('Selected URL — press ⌘C / Ctrl+C to copy.'),
        false
      );
    };
    copyBtn.addEventListener('click', () => {
      copyTextInContainer(this.node, url, flashCopied, onCopyFail);
    });
    const agentBtn = document.createElement('button');
    agentBtn.type = 'button';
    agentBtn.className = 'jp-OrbitAlertDialog-inlineBtn';
    agentBtn.textContent = this._trans.__('Copy Agent Prompt');
    agentBtn.addEventListener('click', () => {
      copyTextInContainer(
        this.node,
        buildAgentPrompt(url, mode),
        () => {
          agentBtn.textContent = this._trans.__('Copied ✓');
          window.setTimeout(() => {
            agentBtn.textContent = this._trans.__('Copy Agent Prompt');
          }, 1600);
        },
        () => {
          this._setStatus(
            this._trans.__(
              'Clipboard blocked by browser — please copy manually.'
            ),
            true
          );
        }
      );
    });
    row.appendChild(urlInput);
    row.appendChild(copyBtn);
    row.appendChild(agentBtn);
    this._latestBox.appendChild(row);
    if (autoCopy) {
      copyTextInContainer(this.node, url, flashCopied, onCopyFail);
    } else {
      urlInput.focus();
      urlInput.select();
    }
  }

  private _renderList(shares: ITerminalShareInfo[]): void {
    this._listContainer.textContent = '';
    if (shares.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'jp-OrbitNodesDialog-empty';
      empty.textContent = this._trans.__(
        'No active share links yet. Click "Create Share Link" above.'
      );
      this._listContainer.appendChild(empty);
      return;
    }

    for (const share of shares) {
      const url = buildShareUrl(this._settings, share.path);
      const card = document.createElement('div');
      card.className = 'jp-OrbitNodesDialog-card';

      const info = document.createElement('div');
      info.className = 'jp-OrbitNodesDialog-cardInfo';

      const titleLine = document.createElement('div');
      titleLine.className = 'jp-OrbitNodesDialog-cardTitle';

      const pill = document.createElement('span');
      pill.className =
        share.mode === 'ro'
          ? 'jp-OrbitNodesDialog-transport jp-mod-http'
          : 'jp-OrbitNodesDialog-transport jp-mod-ws-tunnel';
      pill.textContent =
        share.mode === 'ro'
          ? this._trans.__('VIEW-ONLY')
          : this._trans.__('INTERACTIVE');

      const meta = document.createElement('span');
      meta.className = 'jp-OrbitNodesDialog-cardMeta';
      const expText =
        share.expiresAt > 0
          ? new Date(share.expiresAt * 1000).toLocaleString()
          : this._trans.__('No expiry');
      meta.textContent = this._trans.__(
        '%1 online · Expires: %2',
        share.activeViewers,
        expText
      );

      titleLine.appendChild(pill);
      titleLine.appendChild(meta);
      info.appendChild(titleLine);

      const sub = document.createElement('div');
      sub.className = 'jp-OrbitNodesDialog-cardSub';
      sub.textContent = url;
      info.appendChild(sub);

      const actions = document.createElement('div');
      actions.className = 'jp-OrbitNodesDialog-cardActions';

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'jp-OrbitAlertDialog-inlineBtn';
      copyBtn.textContent = this._trans.__('Copy');
      copyBtn.addEventListener('click', () => {
        copyTextInContainer(
          this.node,
          url,
          () => {
            copyBtn.textContent = this._trans.__('Copied');
            window.setTimeout(() => {
              copyBtn.textContent = this._trans.__('Copy');
            }, 1400);
          },
          () => {
            this._showLatestUrl(url, share.mode, false);
            this._setStatus(
              this._trans.__('Selected URL above — press ⌘C / Ctrl+C to copy.'),
              false
            );
          }
        );
      });

      const agentBtn = document.createElement('button');
      agentBtn.type = 'button';
      agentBtn.className = 'jp-OrbitAlertDialog-inlineBtn';
      agentBtn.textContent = this._trans.__('Agent');
      agentBtn.title = this._trans.__(
        'Copy ready-to-paste Agent Protocol (STAP v1) instructions for agy / Claude / Codex'
      );
      agentBtn.addEventListener('click', () => {
        copyTextInContainer(
          this.node,
          buildAgentPrompt(url, share.mode),
          () => {
            agentBtn.textContent = this._trans.__('Copied');
            window.setTimeout(() => {
              agentBtn.textContent = this._trans.__('Agent');
            }, 1400);
          },
          () => {
            this._setStatus(
              this._trans.__(
                'Clipboard blocked by browser — please copy manually.'
              ),
              true
            );
          }
        );
      });

      const revokeBtn = document.createElement('button');
      revokeBtn.type = 'button';
      revokeBtn.className = 'jp-OrbitAlertDialog-inlineBtn';
      revokeBtn.textContent = this._trans.__('Revoke');
      revokeBtn.addEventListener('click', () => {
        revokeBtn.disabled = true;
        void revokeTerminalShare(this._settings, share.id)
          .then(() => {
            this._setStatus(
              this._trans.__('Share link revoked and guests disconnected.'),
              false,
              true
            );
            return this._refreshList();
          })
          .catch(err => {
            this._setStatus(
              err instanceof Error
                ? err.message
                : this._trans.__('Failed to revoke share link.'),
              true
            );
          })
          .finally(() => {
            revokeBtn.disabled = false;
          });
      });

      actions.appendChild(copyBtn);
      actions.appendChild(agentBtn);
      actions.appendChild(revokeBtn);
      card.appendChild(info);
      card.appendChild(actions);
      this._listContainer.appendChild(card);
    }
  }

  private async _handleCreate(btn: HTMLButtonElement): Promise<void> {
    btn.disabled = true;
    this._setStatus(this._trans.__('Creating link…'), false);
    try {
      const mode = this._modeSelect.value === 'ro' ? 'ro' : 'rw';
      const ttlSeconds = Number(this._ttlSelect.value) || 0;
      const res = await createTerminalShare(this._settings, {
        terminal: this._terminalName,
        mode,
        ttlSeconds,
        label: this._label
      });
      if (res.ok && res.share) {
        const url = buildShareUrl(this._settings, res.share.path);
        this._showLatestUrl(url, res.share.mode);
        this._setStatus(
          this._trans.__('Scoped share link created ✓'),
          false,
          true
        );
        await this._refreshList();
      } else {
        this._setStatus(
          res.error || this._trans.__('Failed to create share link.'),
          true
        );
      }
    } catch (err) {
      this._setStatus(
        err instanceof Error
          ? err.message
          : this._trans.__('Failed to create share link.'),
        true
      );
    } finally {
      btn.disabled = false;
    }
  }

  private _setStatus(msg: string, isError: boolean, isOk = false): void {
    this._statusEl.textContent = msg;
    this._statusEl.classList.toggle('jp-mod-error', isError);
    this._statusEl.classList.toggle('jp-mod-ok', isOk);
  }

  private _settings: ServerConnection.ISettings;
  private _trans: TranslationBundle;
  private _terminalName: string;
  private _label: string;
  private _modeSelect: HTMLSelectElement;
  private _ttlSelect: HTMLSelectElement;
  private _statusEl: HTMLSpanElement;
  private _latestBox: HTMLDivElement;
  private _listContainer: HTMLDivElement;
}

export async function showShareTerminalDialog(
  serverSettings: ServerConnection.ISettings,
  trans: TranslationBundle,
  terminalName: string,
  label: string
): Promise<void> {
  const body = new ShareTerminalDialogBody(
    serverSettings,
    trans,
    terminalName,
    label
  );
  const dialog = new Dialog({
    title: trans.__('Share Single Terminal: %1', label),
    body,
    buttons: [Dialog.okButton({ label: trans.__('Close') })]
  });
  await dialog.launch();
}
