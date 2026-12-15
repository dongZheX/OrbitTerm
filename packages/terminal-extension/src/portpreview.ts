// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import type { ServerConnection } from '@jupyterlab/services';
import type { TranslationBundle } from '@jupyterlab/translation';
import { Widget } from '@lumino/widgets';

/**
 * Split-pane inline live preview for localhost:<port> services running on
 * local or remote Reverse-WS-Tunnel OrbitTerm nodes (Vite, TensorBoard, FastAPI, etc.).
 */
export class RemotePortPreviewWidget extends Widget {
  constructor(options: {
    serverSettings: ServerConnection.ISettings;
    trans: TranslationBundle;
    nodeId: string;
    nodeLabel: string;
    port: number;
    path?: string;
  }) {
    super();
    this._settings = options.serverSettings;
    this._nodeId = options.nodeId;
    this._port = options.port;
    this._path = options.path && options.path.startsWith('/') ? options.path : '/';

    this.id = `orbit-port-preview-${this._nodeId}-${this._port}-${Date.now()}`;
    this.addClass('jp-OrbitPortPreview');
    this.title.label = `${options.nodeLabel}:${this._port}`;
    this.title.caption = options.trans.__(
      'Live Port Preview (%1 — localhost:%2)',
      options.nodeLabel,
      this._port
    );
    this.title.closable = true;

    const toolbar = document.createElement('div');
    toolbar.className = 'jp-OrbitPortPreview-bar';

    const badge = document.createElement('span');
    badge.className = 'jp-OrbitPortPreview-badge';
    badge.textContent = `${options.nodeLabel} :${this._port}`;

    this._urlInput = document.createElement('input');
    this._urlInput.type = 'text';
    this._urlInput.className = 'jp-OrbitPortPreview-url';
    this._urlInput.value = this._path;
    this._urlInput.setAttribute(
      'aria-label',
      options.trans.__('Preview Path')
    );
    this._urlInput.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        const v = this._urlInput.value.trim();
        this._path = v.startsWith('/') ? v : `/${v}`;
        this.reload();
      }
    });

    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'jp-OrbitPortPreview-btn';
    refreshBtn.title = options.trans.__('Reload Preview');
    refreshBtn.textContent = '↻';
    refreshBtn.addEventListener('click', () => this.reload());

    const openTabBtn = document.createElement('button');
    openTabBtn.type = 'button';
    openTabBtn.className = 'jp-OrbitPortPreview-btn';
    openTabBtn.title = options.trans.__('Open in New Browser Tab');
    openTabBtn.textContent = '↗';
    openTabBtn.addEventListener('click', () => {
      window.open(this._buildProxyUrl(), '_blank', 'noopener,noreferrer');
    });

    toolbar.appendChild(badge);
    toolbar.appendChild(this._urlInput);
    toolbar.appendChild(refreshBtn);
    toolbar.appendChild(openTabBtn);

    this._iframe = document.createElement('iframe');
    this._iframe.className = 'jp-OrbitPortPreview-frame';
    this._iframe.setAttribute(
      'sandbox',
      'allow-scripts allow-same-origin allow-forms allow-popups allow-downloads'
    );
    this._iframe.src = this._buildProxyUrl();

    this.node.appendChild(toolbar);
    this.node.appendChild(this._iframe);
  }

  private _buildProxyUrl(): string {
    const base = this._settings.baseUrl.replace(/\/+$/, '');
    const prefix = `${base}/lab/api/port-proxy/${encodeURIComponent(this._nodeId)}/${this._port}`;
    const cleanPath = this._path.startsWith('/') ? this._path : `/${this._path}`;
    const url = `${prefix}${cleanPath}`;
    if (this._settings.token && this._settings.appendToken) {
      const sep = url.includes('?') ? '&' : '?';
      return `${url}${sep}token=${encodeURIComponent(this._settings.token)}`;
    }
    return url;
  }

  reload(): void {
    this._iframe.src = this._buildProxyUrl();
  }

  private _settings: ServerConnection.ISettings;
  private _nodeId: string;
  private _port: number;
  private _path: string;
  private _urlInput: HTMLInputElement;
  private _iframe: HTMLIFrameElement;
}
