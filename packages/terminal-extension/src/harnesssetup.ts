// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { Dialog } from '@jupyterlab/apputils';
import type { ServerConnection } from '@jupyterlab/services';
import type { TranslationBundle } from '@jupyterlab/translation';
import { Widget } from '@lumino/widgets';
import type { IHarnessStatusItem } from './agentapi';
import { applyHarnessSetup, fetchHarnessSetupStatus } from './agentapi';

class HarnessSetupDialogBody extends Widget {
  constructor(
    serverSettings: ServerConnection.ISettings,
    trans: TranslationBundle
  ) {
    super();
    this._settings = serverSettings;
    this._trans = trans;
    this.addClass('jp-OrbitAlertDialog');
    this.addClass('jp-OrbitHarnessDialog');

    const intro = document.createElement('div');
    intro.className = 'jp-OrbitAlertDialog-status';
    intro.textContent = trans.__(
      'One-click configure OrbitTerm MCP (13 native tools including OrbitSwitch Agent Router) and the built-in Agent Skill so Claude Code, Codex, Antigravity (agy), Cursor, Gemini CLI, and OpenCode can discover and orchestrate ready Agents across servers with zero extra prompting.'
    );
    this.node.appendChild(intro);

    this._cmdEl = document.createElement('code');
    this._cmdEl.className = 'jp-OrbitNodesDialog-tunnelCmd';
    this._cmdEl.textContent = trans.__('Detecting jlab MCP binary…');
    this.node.appendChild(this._cmdEl);

    this._listEl = document.createElement('div');
    this._listEl.className = 'jp-OrbitHarnessDialog-list';
    this._listEl.textContent = trans.__('Scanning installed Agent harnesses…');
    this.node.appendChild(this._listEl);

    const skillRow = document.createElement('label');
    skillRow.className = 'jp-OrbitHarnessDialog-skillToggle';
    this._skillCheckbox = document.createElement('input');
    this._skillCheckbox.type = 'checkbox';
    this._skillCheckbox.checked = true;
    const skillText = document.createElement('span');
    skillText.textContent = trans.__(
      'Also install orbitterm Skill (SKILL.md) so agents know Read-Only Context + Sibling Shell rules automatically'
    );
    skillRow.appendChild(this._skillCheckbox);
    skillRow.appendChild(skillText);
    this.node.appendChild(skillRow);

    const actionsRow = document.createElement('div');
    actionsRow.className = 'jp-OrbitHarnessDialog-actions';

    this._configureBtn = document.createElement('button');
    this._configureBtn.type = 'button';
    this._configureBtn.className =
      'jp-OrbitAlertDialog-inlineBtn jp-mod-primary';
    this._configureBtn.textContent = trans.__('Configure Selected Harnesses');
    this._configureBtn.addEventListener('click', () => {
      void this._handleApply('configure');
    });

    this._removeBtn = document.createElement('button');
    this._removeBtn.type = 'button';
    this._removeBtn.className = 'jp-OrbitAlertDialog-inlineBtn';
    this._removeBtn.textContent = trans.__('Remove Selected');
    this._removeBtn.addEventListener('click', () => {
      void this._handleApply('uninstall');
    });

    actionsRow.appendChild(this._configureBtn);
    actionsRow.appendChild(this._removeBtn);
    this.node.appendChild(actionsRow);

    this._statusEl = document.createElement('div');
    this._statusEl.className = 'jp-OrbitAlertDialog-status';
    this.node.appendChild(this._statusEl);

    void this._refresh();
  }

  private async _refresh(): Promise<void> {
    try {
      const data = await fetchHarnessSetupStatus(this._settings);
      this._cmdEl.textContent = `MCP: ${data.jlabCommand.join(' ')}`;
      this._renderHarnesses(data.harnesses, true);
    } catch (err) {
      this._statusEl.textContent =
        err instanceof Error ? err.message : String(err);
      this._statusEl.className = 'jp-OrbitAlertDialog-status jp-mod-error';
    }
  }

  private _renderHarnesses(
    items: IHarnessStatusItem[],
    initSelection: boolean
  ): void {
    this._listEl.textContent = '';
    if (initSelection) {
      this._selected.clear();
      for (const it of items) {
        if (it.detected || it.mcpConfigured) {
          this._selected.add(it.id);
        }
      }
      if (this._selected.size === 0) {
        for (const it of items.slice(0, 3)) {
          this._selected.add(it.id);
        }
      }
    }

    for (const item of items) {
      const row = document.createElement('label');
      row.className = 'jp-OrbitHarnessDialog-row';

      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = this._selected.has(item.id);
      cb.addEventListener('change', () => {
        if (cb.checked) {
          this._selected.add(item.id);
        } else {
          this._selected.delete(item.id);
        }
      });

      const info = document.createElement('div');
      info.className = 'jp-OrbitHarnessDialog-info';

      const top = document.createElement('div');
      top.className = 'jp-OrbitHarnessDialog-top';
      const nameEl = document.createElement('span');
      nameEl.className = 'jp-OrbitHarnessDialog-name';
      nameEl.textContent = item.name;
      top.appendChild(nameEl);

      const badges = document.createElement('span');
      badges.className = 'jp-OrbitHarnessDialog-badges';
      if (item.mcpConfigured) {
        const b = document.createElement('span');
        b.className = 'jp-OrbitHarnessDialog-badge jp-mod-ok';
        b.textContent = this._trans.__('MCP Ready');
        badges.appendChild(b);
      } else if (item.detected) {
        const b = document.createElement('span');
        b.className = 'jp-OrbitHarnessDialog-badge jp-mod-detected';
        b.textContent = this._trans.__('Detected');
        badges.appendChild(b);
      } else {
        const b = document.createElement('span');
        b.className = 'jp-OrbitHarnessDialog-badge';
        b.textContent = this._trans.__('Not Installed');
        badges.appendChild(b);
      }
      if (item.skillInstalled) {
        const sk = document.createElement('span');
        sk.className = 'jp-OrbitHarnessDialog-badge jp-mod-skill';
        sk.textContent = this._trans.__('Skill');
        badges.appendChild(sk);
      }
      top.appendChild(badges);

      const pathEl = document.createElement('div');
      pathEl.className = 'jp-OrbitHarnessDialog-path';
      pathEl.textContent = item.configPath;

      info.appendChild(top);
      info.appendChild(pathEl);
      row.appendChild(cb);
      row.appendChild(info);
      this._listEl.appendChild(row);
    }
  }

  private async _handleApply(action: 'configure' | 'uninstall'): Promise<void> {
    const selected = Array.from(this._selected);
    if (selected.length === 0) {
      this._statusEl.textContent = this._trans.__(
        'Select at least one Agent harness.'
      );
      this._statusEl.className = 'jp-OrbitAlertDialog-status jp-mod-error';
      return;
    }
    this._configureBtn.disabled = true;
    this._removeBtn.disabled = true;
    this._statusEl.textContent =
      action === 'configure'
        ? this._trans.__('Writing MCP & Skill configuration…')
        : this._trans.__('Removing OrbitTerm MCP configuration…');
    this._statusEl.className = 'jp-OrbitAlertDialog-status';
    try {
      const res = await applyHarnessSetup(this._settings, {
        action,
        harnesses: selected,
        installSkill: this._skillCheckbox.checked,
        removeSkill: this._skillCheckbox.checked
      });
      this._renderHarnesses(res.harnesses, false);
      if (res.ok) {
        this._statusEl.textContent =
          action === 'configure'
            ? this._trans.__(
                'Configured %1 harness(es)! Restart your Agent CLI/app once to load the 13 orbitterm_* tools.',
                selected.length
              )
            : this._trans.__(
                'Removed OrbitTerm configuration from %1 harness(es).',
                selected.length
              );
        this._statusEl.className = 'jp-OrbitAlertDialog-status jp-mod-ok';
      } else {
        const firstErr = res.configured?.find(r => !r.ok)?.error;
        this._statusEl.textContent =
          firstErr || this._trans.__('Some harnesses failed to configure.');
        this._statusEl.className = 'jp-OrbitAlertDialog-status jp-mod-error';
      }
    } catch (err) {
      this._statusEl.textContent =
        err instanceof Error ? err.message : String(err);
      this._statusEl.className = 'jp-OrbitAlertDialog-status jp-mod-error';
    } finally {
      this._configureBtn.disabled = false;
      this._removeBtn.disabled = false;
    }
  }

  private _settings: ServerConnection.ISettings;
  private _trans: TranslationBundle;
  private _cmdEl: HTMLElement;
  private _listEl: HTMLDivElement;
  private _skillCheckbox: HTMLInputElement;
  private _configureBtn: HTMLButtonElement;
  private _removeBtn: HTMLButtonElement;
  private _statusEl: HTMLDivElement;
  private _selected = new Set<string>();
}

/**
 * Show the One-Click Multi-Harness Agent Setup (MCP + Skill) dialog.
 */
export async function showHarnessSetupDialog(
  serverSettings: ServerConnection.ISettings,
  trans: TranslationBundle
): Promise<void> {
  const body = new HarnessSetupDialogBody(serverSettings, trans);
  const dialog = new Dialog({
    title: trans.__('One-Click Agent Harness Setup (MCP + Skill)'),
    body,
    buttons: [Dialog.okButton({ label: trans.__('Done') })]
  });
  await dialog.launch();
}
