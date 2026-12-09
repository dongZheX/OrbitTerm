// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { URLExt } from '@jupyterlab/coreutils';
import { ServerConnection } from '@jupyterlab/services';
import type { ITranslator, TranslationBundle } from '@jupyterlab/translation';
import { nullTranslator } from '@jupyterlab/translation';
import { ReactWidget } from '@jupyterlab/ui-components';
import * as React from 'react';
import { getLatestSystemStats, isAgentEventsConnected } from './agentapi';

interface IGpuStats {
  name: string;
  utilPercent: number;
  vramUsedGb: number;
  vramTotalGb: number;
}

interface ISystemStats {
  cpuPercent: number | null;
  memUsedGb: number | null;
  memTotalGb: number | null;
  memPercent: number | null;
  gpu: IGpuStats | null;
}

interface IAgentSummary {
  total: number;
  running: number;
  waiting: number;
  error: number;
  done: number;
}

interface ISystemStatusProps {
  serverSettings: ServerConnection.ISettings;
  onJumpAttention: () => void;
  trans: TranslationBundle;
}

const SystemStatusComponent: React.FC<ISystemStatusProps> = ({
  serverSettings,
  onJumpAttention,
  trans
}) => {
  const [stats, setStats] = React.useState<ISystemStats | null>(
    () => (getLatestSystemStats() as ISystemStats | null) ?? null
  );
  const [agents, setAgents] = React.useState<IAgentSummary>({
    total: 0,
    running: 0,
    waiting: 0,
    error: 0,
    done: 0
  });

  React.useEffect(() => {
    let active = true;

    const latest = getLatestSystemStats() as ISystemStats | null;
    if (latest) {
      setStats(latest);
    }

    const onSseStats = (event: Event) => {
      const detail = (event as CustomEvent<ISystemStats>).detail;
      if (detail && active) {
        setStats(detail);
      }
    };
    window.addEventListener('orbitterm:system-stats', onSseStats);

    const poll = async () => {
      // Skip HTTP polling whenever the unified SSE stream is connected.
      if (document.hidden || isAgentEventsConnected()) {
        return;
      }
      try {
        const url = URLExt.join(serverSettings.baseUrl, 'lab/api/system-stats');
        const res = await ServerConnection.makeRequest(url, {}, serverSettings);
        if (res.ok && active) {
          const data = (await res.json()) as ISystemStats;
          setStats(data);
        }
      } catch {
        // Ignore transient telemetry errors.
      }
    };

    const onSseStatus = (event: Event) => {
      const detail = (event as CustomEvent<{ connected: boolean }>).detail;
      if (detail && !detail.connected) {
        void poll();
      }
    };
    window.addEventListener('orbitterm:sse-status', onSseStatus);

    // Give SSE 1.5s to deliver the initial snapshot before firing a fallback HTTP fetch.
    const initTimer = window.setTimeout(() => {
      if (!isAgentEventsConnected() && !getLatestSystemStats()) {
        void poll();
      }
    }, 1500);
    const timer = window.setInterval(() => {
      void poll();
    }, 5000);
    return () => {
      active = false;
      window.removeEventListener('orbitterm:system-stats', onSseStats);
      window.removeEventListener('orbitterm:sse-status', onSseStatus);
      window.clearTimeout(initTimer);
      window.clearInterval(timer);
    };
  }, [serverSettings]);

  React.useEffect(() => {
    const onSummary = (event: Event) => {
      const detail = (event as CustomEvent<IAgentSummary>).detail;
      if (detail) {
        setAgents(detail);
      }
    };
    window.addEventListener('jlab-agent-summary', onSummary);
    return () => {
      window.removeEventListener('jlab-agent-summary', onSummary);
    };
  }, []);

  const hasAlerts = agents.waiting > 0 || agents.error > 0;

  return (
    <div
      className="jp-SystemStatus"
      aria-label={trans.__('Hardware and Agent Status')}
    >
      {stats && stats.cpuPercent !== null && (
        <span className="jp-SystemStatus-metric">
          {trans.__('CPU %1%', Math.round(stats.cpuPercent))}
        </span>
      )}
      {stats && stats.memUsedGb !== null && stats.memTotalGb !== null && (
        <span className="jp-SystemStatus-metric">
          {trans.__(
            'RAM %1/%2G',
            stats.memUsedGb.toFixed(1),
            stats.memTotalGb.toFixed(0)
          )}
        </span>
      )}
      {stats?.gpu && (
        <span className="jp-SystemStatus-metric" title={stats.gpu.name}>
          {trans.__(
            'GPU %1% (%2/%3G)',
            Math.round(stats.gpu.utilPercent),
            stats.gpu.vramUsedGb.toFixed(1),
            stats.gpu.vramTotalGb.toFixed(0)
          )}
        </span>
      )}
      {agents.running > 0 && (
        <span className="jp-SystemStatus-agentRunning">
          {trans.__('%1 active', agents.running)}
        </span>
      )}
      {hasAlerts && (
        <button
          type="button"
          className={[
            'jp-SystemStatus-alertBtn',
            agents.waiting === 0 && agents.error > 0 ? 'jp-mod-error' : ''
          ]
            .filter(Boolean)
            .join(' ')}
          onClick={onJumpAttention}
          title={trans.__('Jump to next Agent needing attention (⌥⌘A)')}
        >
          {agents.waiting > 0
            ? trans.__('%1 waiting', agents.waiting)
            : trans.__('%1 error', agents.error)}
        </button>
      )}
    </div>
  );
};

export class SystemStatusWidget extends ReactWidget {
  constructor(
    serverSettings: ServerConnection.ISettings,
    onJumpAttention: () => void,
    translator?: ITranslator
  ) {
    super();
    this._serverSettings = serverSettings;
    this._onJumpAttention = onJumpAttention;
    this._trans = (translator ?? nullTranslator).load('jupyterlab');
    this.addClass('jp-SystemStatus-widget');
  }

  protected render(): React.ReactElement {
    return (
      <SystemStatusComponent
        serverSettings={this._serverSettings}
        onJumpAttention={this._onJumpAttention}
        trans={this._trans}
      />
    );
  }

  private _serverSettings: ServerConnection.ISettings;
  private _onJumpAttention: () => void;
  private _trans: TranslationBundle;
}
