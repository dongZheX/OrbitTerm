// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { Dialog, showDialog } from '@jupyterlab/apputils';
import type { ServerConnection } from '@jupyterlab/services';
import type { ITerminal } from '@jupyterlab/terminal';
import type { TranslationBundle } from '@jupyterlab/translation';
import { Widget } from '@lumino/widgets';
import type { AlertWebhookType, IAlertConfig } from './agentapi';
import { sendAlertWebhook } from './agentapi';

export type WindowAlertKind =
  | 'needs_attention'
  | 'error'
  | 'done'
  | 'watch'
  | 'notify';

let sharedAudioContext: AudioContext | null = null;

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') {
    return null;
  }
  const Ctor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext;
  if (!Ctor) {
    return null;
  }
  if (!sharedAudioContext || sharedAudioContext.state === 'closed') {
    sharedAudioContext = new Ctor();
  }
  return sharedAudioContext;
}

/**
 * Play a short synthesized chime via Web Audio API (no external audio assets).
 */
export function playAlertChime(kind: WindowAlertKind): void {
  try {
    const ctx = getAudioContext();
    if (!ctx) {
      return;
    }
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => {
        // Autoplay policy may block until first user gesture.
      });
    }
    const now = ctx.currentTime + 0.01;
    const notes: Array<{ freq: number; offset: number; dur: number; type: OscillatorType }> =
      kind === 'error'
        ? [
            { freq: 370, offset: 0, dur: 0.14, type: 'triangle' },
            { freq: 277, offset: 0.16, dur: 0.22, type: 'triangle' }
          ]
        : kind === 'done' || kind === 'watch'
          ? [
              { freq: 784, offset: 0, dur: 0.11, type: 'sine' },
              { freq: 988, offset: 0.1, dur: 0.11, type: 'sine' },
              { freq: 1175, offset: 0.2, dur: 0.22, type: 'sine' }
            ]
          : [
              { freq: 880, offset: 0, dur: 0.12, type: 'sine' },
              { freq: 1175, offset: 0.14, dur: 0.2, type: 'sine' }
            ];

    for (const n of notes) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = n.type;
      osc.frequency.setValueAtTime(n.freq, now + n.offset);
      gain.gain.setValueAtTime(0.0001, now + n.offset);
      gain.gain.exponentialRampToValueAtTime(0.11, now + n.offset + 0.015);
      gain.gain.exponentialRampToValueAtTime(
        0.0001,
        now + n.offset + n.dur
      );
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + n.offset);
      osc.stop(now + n.offset + n.dur + 0.02);
    }
  } catch {
    // Ignore audio errors on headless/restricted browsers.
  }
}

/**
 * Manages browser tab title unread badges and flashing when background panes need attention.
 */
export class TabTitleAlertController {
  constructor() {
    if (typeof document !== 'undefined') {
      this._baseTitle = this._stripPrefix(document.title || 'OrbitTerm');
      document.addEventListener('visibilitychange', this._onVisibilityChange);
      window.addEventListener('focus', this._onWindowFocus);
      const titleEl = document.querySelector('title');
      if (titleEl && typeof MutationObserver !== 'undefined') {
        this._titleObserver = new MutationObserver(() => {
          if (this._updatingTitle || this._unread.size === 0) {
            return;
          }
          const raw = document.title || '';
          if (!raw.startsWith('🔔 ') && !raw.startsWith('👀 ')) {
            this._baseTitle = this._stripPrefix(raw);
            this._renderTitle();
          }
        });
        this._titleObserver.observe(titleEl, {
          childList: true,
          characterData: true,
          subtree: true
        });
      }
    }
  }

  setFlashEnabled(enabled: boolean): void {
    this._flashEnabled = enabled;
    if (!enabled) {
      this._stopFlash();
    }
    this._renderTitle();
  }

  markAlert(terminalName: string, paneTitle: string, summary: string): void {
    this._unread.set(terminalName, { paneTitle, summary });
    this._lastTerminal = terminalName;
    this._renderTitle();
    this._syncFlashTimer();
  }

  clearAlert(terminalName: string): void {
    if (!this._unread.delete(terminalName)) {
      return;
    }
    if (this._lastTerminal === terminalName) {
      const keys = Array.from(this._unread.keys());
      this._lastTerminal = keys.length > 0 ? keys[keys.length - 1] : null;
    }
    this._renderTitle();
    this._syncFlashTimer();
  }

  clearAll(): void {
    if (this._unread.size === 0) {
      return;
    }
    this._unread.clear();
    this._lastTerminal = null;
    this._stopFlash();
    this._renderTitle();
  }

  dispose(): void {
    this._stopFlash();
    this._titleObserver?.disconnect();
    this._titleObserver = null;
    if (typeof document !== 'undefined') {
      document.removeEventListener(
        'visibilitychange',
        this._onVisibilityChange
      );
      window.removeEventListener('focus', this._onWindowFocus);
      this._setDocumentTitle(this._baseTitle);
    }
  }

  private _stripPrefix(title: string): string {
    return (
      title.replace(/^(?:🔔\s*\(\d+\)\s*|👀 [^·]+·\s*)/, '').trim() ||
      'OrbitTerm'
    );
  }

  private _onVisibilityChange = (): void => {
    if (typeof document !== 'undefined' && !document.hidden) {
      this._stopFlash();
      this._flashPhase = false;
      this._renderTitle();
    } else {
      this._syncFlashTimer();
    }
  };

  private _onWindowFocus = (): void => {
    this._stopFlash();
    this._flashPhase = false;
    this._renderTitle();
  };

  private _syncFlashTimer(): void {
    if (typeof document === 'undefined' || typeof window === 'undefined') {
      return;
    }
    const shouldFlash =
      this._flashEnabled &&
      this._unread.size > 0 &&
      (document.hidden || !document.hasFocus());
    if (!shouldFlash) {
      this._stopFlash();
      return;
    }
    if (this._flashTimer === null) {
      this._flashPhase = false;
      this._flashTimer = window.setInterval(() => {
        this._flashPhase = !this._flashPhase;
        this._renderTitle();
      }, 1200);
    }
  }

  private _stopFlash(): void {
    if (this._flashTimer !== null && typeof window !== 'undefined') {
      window.clearInterval(this._flashTimer);
      this._flashTimer = null;
    }
  }

  private _setDocumentTitle(nextTitle: string): void {
    if (typeof document === 'undefined' || document.title === nextTitle) {
      return;
    }
    this._updatingTitle = true;
    try {
      document.title = nextTitle;
    } finally {
      this._updatingTitle = false;
    }
  }

  private _renderTitle(): void {
    if (typeof document === 'undefined') {
      return;
    }
    const currentClean = this._stripPrefix(document.title);
    if (currentClean && currentClean !== this._baseTitle) {
      this._baseTitle = currentClean;
    }
    const count = this._unread.size;
    if (count === 0) {
      this._setDocumentTitle(this._baseTitle);
      return;
    }
    const latest = this._lastTerminal ? this._unread.get(this._lastTerminal) : null;
    if (this._flashEnabled && this._flashPhase && latest) {
      const shortName = latest.paneTitle.slice(0, 22);
      this._setDocumentTitle(`👀 ${shortName} · ${this._baseTitle}`);
    } else {
      this._setDocumentTitle(`🔔 (${count}) ${this._baseTitle}`);
    }
  }

  private _baseTitle = 'OrbitTerm';
  private _flashEnabled = true;
  private _unread = new Map<string, { paneTitle: string; summary: string }>();
  private _lastTerminal: string | null = null;
  private _flashTimer: number | null = null;
  private _flashPhase = false;
  private _updatingTitle = false;
  private _titleObserver: MutationObserver | null = null;
}

class WatchConfigDialogBody
  extends Widget
  implements Dialog.IBodyWidget<ITerminal.IWatchConfig>
{
  constructor(
    current: ITerminal.IWatchConfig,
    trans: TranslationBundle
  ) {
    super();
    this.addClass('jp-OrbitAlertDialog');

    const enableRow = document.createElement('label');
    enableRow.className = 'jp-OrbitAlertDialog-checkRow';
    this._enabledInput = document.createElement('input');
    this._enabledInput.type = 'checkbox';
    this._enabledInput.checked = true;
    const enableText = document.createElement('span');
    enableText.textContent = trans.__(
      'Enable Watch Mode (remind me to check this pane)'
    );
    enableRow.appendChild(this._enabledInput);
    enableRow.appendChild(enableText);
    this.node.appendChild(enableRow);

    // Quick presets row
    const presetRow = document.createElement('div');
    presetRow.className = 'jp-OrbitAlertDialog-presets';
    const addPreset = (
      label: string,
      idle: number,
      keywords: string,
      oneShot: boolean
    ) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'jp-OrbitAlertDialog-presetBtn';
      btn.textContent = label;
      btn.addEventListener('click', () => {
        this._enabledInput.checked = true;
        this._idleInput.value = String(idle);
        this._keywordsInput.value = keywords;
        this._oneShotInput.checked = oneShot;
      });
      presetRow.appendChild(btn);
    };
    addPreset(trans.__('10s Idle Done'), 10, '', true);
    addPreset(trans.__('30s Long Run'), 30, '', true);
    addPreset(trans.__('Errors / OOM'), 0, 'Error, Traceback, OOM, CUDA out of memory', false);
    this.node.appendChild(presetRow);

    const idleLabel = document.createElement('label');
    idleLabel.className = 'jp-OrbitAlertDialog-field';
    idleLabel.textContent = trans.__(
      'Remind when output stops for N seconds (0 = disable idle watch):'
    );
    this._idleInput = document.createElement('input');
    this._idleInput.type = 'number';
    this._idleInput.min = '0';
    this._idleInput.max = '3600';
    this._idleInput.className = 'jp-mod-styled';
    this._idleInput.value = String(current.idleSeconds ?? 10);
    idleLabel.appendChild(this._idleInput);
    this.node.appendChild(idleLabel);

    const kwLabel = document.createElement('label');
    kwLabel.className = 'jp-OrbitAlertDialog-field';
    kwLabel.textContent = trans.__(
      'Remind immediately on keywords or /regex/ (comma-separated):'
    );
    this._keywordsInput = document.createElement('input');
    this._keywordsInput.type = 'text';
    this._keywordsInput.className = 'jp-mod-styled';
    this._keywordsInput.placeholder = trans.__(
      'Done, Epoch 100, Error, /loss=0\\.0/i'
    );
    this._keywordsInput.value = current.keywords ?? '';
    kwLabel.appendChild(this._keywordsInput);
    this.node.appendChild(kwLabel);

    const oneShotRow = document.createElement('label');
    oneShotRow.className = 'jp-OrbitAlertDialog-checkRow';
    this._oneShotInput = document.createElement('input');
    this._oneShotInput.type = 'checkbox';
    this._oneShotInput.checked = current.oneShot !== false;
    const oneShotText = document.createElement('span');
    oneShotText.textContent = trans.__(
      'One-shot (auto-disarm after firing once)'
    );
    oneShotRow.appendChild(this._oneShotInput);
    oneShotRow.appendChild(oneShotText);
    this.node.appendChild(oneShotRow);
  }

  getValue(): ITerminal.IWatchConfig {
    const parsedIdle = parseInt(this._idleInput.value, 10);
    return {
      enabled: this._enabledInput.checked,
      idleSeconds: Number.isFinite(parsedIdle) ? Math.max(0, parsedIdle) : 0,
      keywords: this._keywordsInput.value.trim(),
      oneShot: this._oneShotInput.checked
    };
  }

  private _enabledInput: HTMLInputElement;
  private _idleInput: HTMLInputElement;
  private _keywordsInput: HTMLInputElement;
  private _oneShotInput: HTMLInputElement;
}

/**
 * Show the per-pane Watch Mode configuration dialog.
 */
export async function showWatchPaneDialog(
  paneTitle: string,
  current: ITerminal.IWatchConfig,
  trans: TranslationBundle
): Promise<ITerminal.IWatchConfig | null> {
  const body = new WatchConfigDialogBody(current, trans);
  const buttons = current.enabled
    ? [
        Dialog.cancelButton({ label: trans.__('Cancel') }),
        Dialog.warnButton({ label: trans.__('Stop Watching') }),
        Dialog.okButton({ label: trans.__('Save Watch') })
      ]
    : [
        Dialog.cancelButton({ label: trans.__('Cancel') }),
        Dialog.okButton({ label: trans.__('Start Watching') })
      ];

  const result = await showDialog({
    title: trans.__('Watch Pane: %1', paneTitle),
    body,
    buttons
  });

  if (result.button.label === trans.__('Stop Watching')) {
    return { ...current, enabled: false };
  }
  if (!result.button.accept) {
    return null;
  }
  return result.value ?? body.getValue();
}

class AlertSettingsDialogBody
  extends Widget
  implements Dialog.IBodyWidget<IAlertConfig>
{
  constructor(
    current: IAlertConfig,
    serverSettings: ServerConnection.ISettings,
    trans: TranslationBundle,
    onRequestBrowserPermission: () => Promise<void>
  ) {
    super();
    this.addClass('jp-OrbitAlertDialog');

    const makeToggle = (
      label: string,
      checked: boolean,
      extraBtn?: HTMLButtonElement
    ): HTMLInputElement => {
      const row = document.createElement('div');
      row.className = 'jp-OrbitAlertDialog-toggleRow';
      const lbl = document.createElement('label');
      lbl.className = 'jp-OrbitAlertDialog-checkRow';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = checked;
      const span = document.createElement('span');
      span.textContent = label;
      lbl.appendChild(input);
      lbl.appendChild(span);
      row.appendChild(lbl);
      if (extraBtn) {
        row.appendChild(extraBtn);
      }
      this.node.appendChild(row);
      return input;
    };

    const testSoundBtn = document.createElement('button');
    testSoundBtn.type = 'button';
    testSoundBtn.className = 'jp-OrbitAlertDialog-inlineBtn';
    testSoundBtn.textContent = trans.__('Test Sound');
    testSoundBtn.addEventListener('click', () => {
      playAlertChime('done');
    });

    this._soundInput = makeToggle(
      trans.__('Play audio chime on alerts'),
      current.soundEnabled,
      testSoundBtn
    );

    this._tabFlashInput = makeToggle(
      trans.__('Flash browser tab title when background pane alerts'),
      current.tabFlashEnabled
    );

    this._doneInput = makeToggle(
      trans.__('Notify when an Agent finishes a task (Done)'),
      current.notifyOnDone
    );

    const permBtn = document.createElement('button');
    permBtn.type = 'button';
    permBtn.className = 'jp-OrbitAlertDialog-inlineBtn';
    const currentPerm =
      typeof window !== 'undefined' && 'Notification' in window
        ? window.Notification.permission
        : 'unsupported';
    permBtn.textContent =
      currentPerm === 'granted'
        ? trans.__('OS Permitted ✓')
        : trans.__('Grant OS Permission');
    permBtn.addEventListener('click', () => {
      void onRequestBrowserPermission().then(() => {
        if (
          typeof window !== 'undefined' &&
          'Notification' in window &&
          window.Notification.permission === 'granted'
        ) {
          permBtn.textContent = trans.__('OS Permitted ✓');
        }
      });
    });

    this._browserInput = makeToggle(
      trans.__('Show OS desktop notifications when tab is inactive'),
      current.browserNotifyEnabled,
      permBtn
    );

    const divider = document.createElement('hr');
    divider.className = 'jp-OrbitAlertDialog-divider';
    this.node.appendChild(divider);

    const sectionTitle = document.createElement('div');
    sectionTitle.className = 'jp-OrbitAlertDialog-sectionTitle';
    sectionTitle.textContent = trans.__(
      'Webhook Push (Feishu / WeCom / Slack / Custom)'
    );
    this.node.appendChild(sectionTitle);

    this._webhookEnabledInput = makeToggle(
      trans.__('Forward alerts + recent terminal lines to Webhook'),
      current.webhookEnabled
    );

    const typeLabel = document.createElement('label');
    typeLabel.className = 'jp-OrbitAlertDialog-field';
    typeLabel.textContent = trans.__('Webhook Format:');
    this._webhookTypeSelect = document.createElement('select');
    this._webhookTypeSelect.className = 'jp-mod-styled';
    const options: Array<[AlertWebhookType, string]> = [
      ['auto', trans.__('Auto-detect from URL (Recommended)')],
      ['feishu', trans.__('Feishu / Lark Bot (Interactive Card)')],
      ['wecom', trans.__('WeCom / 企微 Bot (Markdown)')],
      ['slack', trans.__('Slack / Discord')],
      ['generic', trans.__('Generic JSON')]
    ];
    for (const [val, text] of options) {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = text;
      if (current.webhookType === val) {
        opt.selected = true;
      }
      this._webhookTypeSelect.appendChild(opt);
    }
    typeLabel.appendChild(this._webhookTypeSelect);
    this.node.appendChild(typeLabel);

    const urlLabel = document.createElement('label');
    urlLabel.className = 'jp-OrbitAlertDialog-field';
    urlLabel.textContent = trans.__('Webhook URL:');
    this._webhookUrlInput = document.createElement('input');
    this._webhookUrlInput.type = 'url';
    this._webhookUrlInput.className = 'jp-mod-styled';
    this._webhookUrlInput.placeholder = trans.__(
      'https://open.feishu.cn/open-apis/bot/v2/hook/...'
    );
    this._webhookUrlInput.value = current.webhookUrl;
    urlLabel.appendChild(this._webhookUrlInput);
    this.node.appendChild(urlLabel);

    const secretLabel = document.createElement('label');
    secretLabel.className = 'jp-OrbitAlertDialog-field';
    secretLabel.textContent = trans.__(
      'Signing Secret (optional, for Feishu signature verification):'
    );
    this._webhookSecretInput = document.createElement('input');
    this._webhookSecretInput.type = 'password';
    this._webhookSecretInput.className = 'jp-mod-styled';
    this._webhookSecretInput.placeholder = trans.__('Optional');
    this._webhookSecretInput.value = current.webhookSecret;
    secretLabel.appendChild(this._webhookSecretInput);
    this.node.appendChild(secretLabel);

    const testRow = document.createElement('div');
    testRow.className = 'jp-OrbitAlertDialog-testRow';
    const testWebhookBtn = document.createElement('button');
    testWebhookBtn.type = 'button';
    testWebhookBtn.className = 'jp-OrbitAlertDialog-inlineBtn';
    testWebhookBtn.textContent = trans.__('Send Test Push');
    const statusEl = document.createElement('span');
    statusEl.className = 'jp-OrbitAlertDialog-status';
    testWebhookBtn.addEventListener('click', () => {
      const url = this._webhookUrlInput.value.trim();
      if (!url) {
        statusEl.textContent = trans.__('Please enter a Webhook URL first.');
        statusEl.className = 'jp-OrbitAlertDialog-status jp-mod-error';
        return;
      }
      testWebhookBtn.disabled = true;
      statusEl.textContent = trans.__('Sending…');
      statusEl.className = 'jp-OrbitAlertDialog-status';
      void sendAlertWebhook(serverSettings, {
        event: 'test',
        terminal: 'test',
        title: trans.__('OrbitTerm Test'),
        summary: trans.__('Test window alert from OrbitTerm'),
        snippet: 'Epoch 100/100 · loss=0.042 · Status: READY',
        overrideUrl: url,
        overrideType: this._webhookTypeSelect.value as AlertWebhookType,
        overrideSecret: this._webhookSecretInput.value.trim()
      }).then(res => {
        testWebhookBtn.disabled = false;
        if (res.ok) {
          statusEl.textContent = trans.__(
            'Delivered ✓ (%1)',
            res.provider ?? 'webhook'
          );
          statusEl.className = 'jp-OrbitAlertDialog-status jp-mod-ok';
        } else {
          statusEl.textContent = res.error ?? trans.__('Delivery failed');
          statusEl.className = 'jp-OrbitAlertDialog-status jp-mod-error';
        }
      });
    });
    testRow.appendChild(testWebhookBtn);
    testRow.appendChild(statusEl);
    this.node.appendChild(testRow);
  }

  getValue(): IAlertConfig {
    return {
      soundEnabled: this._soundInput.checked,
      tabFlashEnabled: this._tabFlashInput.checked,
      notifyOnDone: this._doneInput.checked,
      browserNotifyEnabled: this._browserInput.checked,
      webhookEnabled: this._webhookEnabledInput.checked,
      webhookUrl: this._webhookUrlInput.value.trim(),
      webhookType: this._webhookTypeSelect.value as AlertWebhookType,
      webhookSecret: this._webhookSecretInput.value.trim()
    };
  }

  private _soundInput: HTMLInputElement;
  private _tabFlashInput: HTMLInputElement;
  private _doneInput: HTMLInputElement;
  private _browserInput: HTMLInputElement;
  private _webhookEnabledInput: HTMLInputElement;
  private _webhookTypeSelect: HTMLSelectElement;
  private _webhookUrlInput: HTMLInputElement;
  private _webhookSecretInput: HTMLInputElement;
}

/**
 * Show the OrbitTerm Alert & Webhook Settings dialog.
 */
export async function showAlertSettingsDialog(
  current: IAlertConfig,
  serverSettings: ServerConnection.ISettings,
  trans: TranslationBundle,
  onRequestBrowserPermission: () => Promise<void>
): Promise<IAlertConfig | null> {
  const body = new AlertSettingsDialogBody(
    current,
    serverSettings,
    trans,
    onRequestBrowserPermission
  );
  const result = await showDialog({
    title: trans.__('Window Alerts & Webhook Settings'),
    body,
    buttons: [
      Dialog.cancelButton({ label: trans.__('Cancel') }),
      Dialog.okButton({ label: trans.__('Save Settings') })
    ]
  });
  if (!result.button.accept) {
    return null;
  }
  return result.value ?? body.getValue();
}
