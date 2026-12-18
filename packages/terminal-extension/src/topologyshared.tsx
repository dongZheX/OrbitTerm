// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import type { ServerConnection } from '@jupyterlab/services';
import type { TranslationBundle } from '@jupyterlab/translation';
import { LabIcon } from '@jupyterlab/ui-components';
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState
} from 'react';
import type {
  ILocalSystemStats,
  IRemoteNodeInfo,
  IRouterAgentRoute,
  IRouterPeerInfo
} from './agentapi';
import {
  fetchLocalSystemStats,
  fetchRemoteNodes,
  fetchRouterAgents,
  fetchRouterPeers
} from './agentapi';

const TOPOLOGY_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" class="jp-icon3">
  <circle cx="5.5" cy="12" r="2.75"/>
  <circle cx="18.5" cy="5.5" r="2.25"/>
  <circle cx="18.5" cy="12" r="2.25"/>
  <circle cx="18.5" cy="18.5" r="2.25"/>
  <path d="M8.1 10.9L16.3 6.5M8.25 12H16.25M8.1 13.1L16.3 17.5"/>
</svg>`;

export const orbitTopologyIcon = new LabIcon({
  name: 'orbitterm:topology',
  svgstr: TOPOLOGY_ICON_SVG
});

export interface ITopologyActions {
  openTerminal: (name: string) => void;
  openFullCanvas?: (focusNodeId?: string | null) => Promise<void>;
  openRemoteMachines?: () => Promise<void>;
  openAgentRouter?: () => Promise<void>;
  openHarnessSetup?: () => Promise<void>;
}

export interface INodeStats {
  cpuPercent?: number | null;
  memUsedGb?: number | null;
  memTotalGb?: number | null;
  gpu?: {
    name?: string;
    utilPercent?: number;
    vramUsedGb?: number;
    vramTotalGb?: number;
  } | null;
}

export interface ITopologyNodeItem {
  id: string;
  name: string;
  cluster: string;
  kind: 'local' | 'remote' | 'peer';
  url?: string;
  online: boolean;
  transport: string;
  flavor?: string;
  latencyMs: number;
  stats: INodeStats | null;
  error?: string | null;
  routes: IRouterAgentRoute[];
  peerInfo?: IRouterPeerInfo;
}

export interface ITopologyClusterGroup {
  id: string;
  label: string;
  kind: 'local' | 'remote' | 'peer';
  nodes: ITopologyNodeItem[];
  onlineCount: number;
  agentCount: number;
  termCount: number;
  waitingCount: number;
  avgLatencyMs: number;
  avgGpuPct: number | null;
  avgCpuPct: number | null;
}

export interface ITopologySummary {
  onlineNodes: number;
  totalNodes: number;
  totalAgents: number;
  totalTerms: number;
  readyCount: number;
  waitingCount: number;
  avgGpuPct: number | null;
}

export interface IInspectSnapshot {
  address: string;
  loading: boolean;
  error?: string;
  cwd?: string | null;
  branch?: string | null;
  tail: string[];
}

export type TopologyFilter =
  | 'all'
  | 'agents'
  | 'ready'
  | 'waiting'
  | 'remote'
  | 'gpu'
  | 'offline';

export function inferClusterKey(
  id: string,
  name: string,
  kind: 'local' | 'remote' | 'peer',
  url?: string
): string {
  if (kind === 'local') {
    return 'local';
  }
  if (kind === 'peer') {
    return 'peers';
  }
  const source = (name || id).trim().toLowerCase();
  const sepMatch = /^([a-z][a-z0-9]{1,18})[-_./]/.exec(source);
  if (sepMatch && sepMatch[1]) {
    return sepMatch[1];
  }
  const numMatch = /^([a-z]{2,16})\d+$/.exec(source);
  if (numMatch && numMatch[1]) {
    return numMatch[1];
  }
  if (url) {
    const ipMatch = /https?:\/\/(\d+\.\d+)\.\d+\.\d+/.exec(url);
    if (ipMatch && ipMatch[1]) {
      return `net-${ipMatch[1]}`;
    }
  }
  return 'cluster';
}

export function getGpuPercent(stats: INodeStats | null): number | null {
  const gpu = stats?.gpu;
  if (
    gpu &&
    typeof gpu.vramUsedGb === 'number' &&
    typeof gpu.vramTotalGb === 'number' &&
    gpu.vramTotalGb > 0
  ) {
    return Math.min(100, Math.round((gpu.vramUsedGb / gpu.vramTotalGb) * 100));
  }
  if (gpu && typeof gpu.utilPercent === 'number') {
    return Math.min(100, Math.round(gpu.utilPercent));
  }
  return null;
}

export function getMemPercent(stats: INodeStats | null): number | null {
  if (
    stats &&
    typeof stats.memUsedGb === 'number' &&
    typeof stats.memTotalGb === 'number' &&
    stats.memTotalGb > 0
  ) {
    return Math.min(
      100,
      Math.round((stats.memUsedGb / stats.memTotalGb) * 100)
    );
  }
  return null;
}

export function formatTransportBadge(
  node: ITopologyNodeItem,
  trans: TranslationBundle
): string {
  if (node.kind === 'local') {
    return trans.__('LOCAL HUB');
  }
  if (node.kind === 'peer') {
    return node.peerInfo?.kind === 'stap'
      ? trans.__('STAP LINK')
      : trans.__('PEER HUB');
  }
  if (!node.online) {
    return trans.__('OFFLINE');
  }
  if (node.transport === 'ws-forward') {
    return trans.__('WS-FWD');
  }
  if (node.transport === 'ws-tunnel') {
    return trans.__('WS-TUN');
  }
  if (node.flavor === 'vanilla') {
    return trans.__('VANILLA');
  }
  return trans.__('HTTP');
}

export function getTransportClass(node: ITopologyNodeItem): string {
  if (!node.online) {
    return 'is-offline';
  }
  if (node.kind === 'local') {
    return 'is-local';
  }
  if (node.transport === 'ws-forward' || node.transport === 'ws-tunnel') {
    return 'is-ws';
  }
  if (node.kind === 'peer') {
    return 'is-peer';
  }
  return 'is-http';
}

export function readinessClass(
  readiness: IRouterAgentRoute['readiness']
): string {
  switch (readiness) {
    case 'ready':
      return 'is-ready';
    case 'waiting':
      return 'is-waiting';
    case 'busy':
      return 'is-busy';
    case 'leased':
      return 'is-leased';
    case 'error':
    case 'offline':
      return 'is-error';
    case 'readonly':
      return 'is-muted';
  }
}

export function shortNodeLabel(id: string, maxLen = 14): string {
  if (id.length <= maxLen) {
    return id;
  }
  return `${id.slice(0, Math.max(4, maxLen - 2))}…`;
}

export function buildClusterGroups(
  nodes: ITopologyNodeItem[],
  trans: TranslationBundle
): ITopologyClusterGroup[] {
  const map = new Map<string, ITopologyNodeItem[]>();
  for (const node of nodes) {
    const existing = map.get(node.cluster);
    if (existing) {
      existing.push(node);
    } else {
      map.set(node.cluster, [node]);
    }
  }
  const groups: ITopologyClusterGroup[] = [];
  for (const [clusterId, items] of map.entries()) {
    const first = items[0];
    const kind = first ? first.kind : 'remote';
    const label =
      clusterId === 'local'
        ? trans.__('Local Hub')
        : clusterId === 'peers'
          ? trans.__('Federated Peers')
          : clusterId;
    const onlineNodes = items.filter(n => n.online);
    const agentCount = items.reduce(
      (sum, n) => sum + n.routes.filter(r => r.isAgent).length,
      0
    );
    const termCount = items.reduce((sum, n) => sum + n.routes.length, 0);
    const waitingCount = items.reduce(
      (sum, n) => sum + n.routes.filter(r => r.readiness === 'waiting').length,
      0
    );
    const latencies = onlineNodes.map(n => n.latencyMs).filter(ms => ms > 0);
    const avgLatencyMs =
      latencies.length > 0
        ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)
        : 0;
    const gpus = items
      .map(n => getGpuPercent(n.stats))
      .filter((v): v is number => v !== null);
    const avgGpuPct =
      gpus.length > 0
        ? Math.round(gpus.reduce((a, b) => a + b, 0) / gpus.length)
        : null;
    const cpus = items
      .map(n => n.stats?.cpuPercent)
      .filter((v): v is number => typeof v === 'number');
    const avgCpuPct =
      cpus.length > 0
        ? Math.round(cpus.reduce((a, b) => a + b, 0) / cpus.length)
        : null;

    groups.push({
      id: clusterId,
      label,
      kind,
      nodes: items,
      onlineCount: onlineNodes.length,
      agentCount,
      termCount,
      waitingCount,
      avgLatencyMs,
      avgGpuPct,
      avgCpuPct
    });
  }
  groups.sort((a, b) => {
    if (a.kind === 'local') {
      return -1;
    }
    if (b.kind === 'local') {
      return 1;
    }
    if (b.waitingCount !== a.waitingCount) {
      return b.waitingCount - a.waitingCount;
    }
    if (b.nodes.length !== a.nodes.length) {
      return b.nodes.length - a.nodes.length;
    }
    return a.label.localeCompare(b.label);
  });
  return groups;
}

export function nodeMatchesSearch(
  node: ITopologyNodeItem,
  query: string
): boolean {
  const q = query.trim().toLowerCase();
  if (!q) {
    return true;
  }
  if (
    node.name.toLowerCase().includes(q) ||
    node.id.toLowerCase().includes(q) ||
    node.cluster.toLowerCase().includes(q) ||
    (node.url ?? '').toLowerCase().includes(q) ||
    node.transport.toLowerCase().includes(q)
  ) {
    return true;
  }
  return node.routes.some(r => routeMatchesSearch(r, q));
}

export function routeMatchesSearch(
  route: IRouterAgentRoute,
  query: string
): boolean {
  const q = query.trim().toLowerCase();
  if (!q) {
    return true;
  }
  const haystack = [
    route.address,
    route.terminal,
    route.nodeId,
    route.nodeName,
    route.alias ?? '',
    route.agentKind ?? '',
    route.cwd ?? '',
    route.foregroundProcess ?? '',
    ...route.tags
  ]
    .join(' ')
    .toLowerCase();
  return haystack.includes(q);
}

export interface IUseTopologyDataResult {
  nodes: ITopologyNodeItem[];
  routes: IRouterAgentRoute[];
  clusters: ITopologyClusterGroup[];
  summary: ITopologySummary;
  loading: boolean;
  errorMsg: string | null;
  setErrorMsg: (msg: string | null) => void;
  refreshAll: (silent?: boolean) => Promise<void>;
}

export function useTopologyData(
  serverSettings: ServerConnection.ISettings,
  trans: TranslationBundle,
  isVisibleRef: React.MutableRefObject<boolean>,
  refreshToken: number,
  pollMs = 3500
): IUseTopologyDataResult {
  const [localStats, setLocalStats] = useState<ILocalSystemStats | null>(null);
  const [remoteNodes, setRemoteNodes] = useState<IRemoteNodeInfo[]>([]);
  const [routes, setRoutes] = useState<IRouterAgentRoute[]>([]);
  const [peers, setPeers] = useState<IRouterPeerInfo[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const refreshInFlight = useRef<boolean>(false);

  const refreshAll = useCallback(
    async (silent = false) => {
      if (refreshInFlight.current) {
        return;
      }
      refreshInFlight.current = true;
      if (!silent) {
        setLoading(true);
      }
      try {
        const [statsRes, nodesRes, routerRes, peersRes] = await Promise.all([
          fetchLocalSystemStats(serverSettings),
          fetchRemoteNodes(serverSettings).catch(() => [] as IRemoteNodeInfo[]),
          fetchRouterAgents(serverSettings).catch(() => null),
          fetchRouterPeers(serverSettings).catch(() => [] as IRouterPeerInfo[])
        ]);
        setLocalStats(statsRes);
        setRemoteNodes(nodesRes);
        setRoutes(routerRes?.agents ?? []);
        setPeers(peersRes);
        setErrorMsg(null);
      } catch (err) {
        setErrorMsg(
          err instanceof Error
            ? err.message
            : trans.__('Failed to load topology')
        );
      } finally {
        refreshInFlight.current = false;
        setLoading(false);
      }
    },
    [serverSettings, trans]
  );

  useEffect(() => {
    void refreshAll(false);
  }, [refreshAll, refreshToken]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (isVisibleRef.current && !document.hidden) {
        void refreshAll(true);
      }
    }, pollMs);
    return () => {
      window.clearInterval(timer);
    };
  }, [refreshAll, isVisibleRef, pollMs]);

  const nodes = useMemo<ITopologyNodeItem[]>(() => {
    const localRoutes = routes.filter(r => r.source === 'local');
    const items: ITopologyNodeItem[] = [
      {
        id: 'local',
        name: trans.__('Local Hub'),
        cluster: 'local',
        kind: 'local',
        online: true,
        transport: 'local',
        flavor: 'orbitterm',
        latencyMs: 0,
        stats: localStats,
        routes: localRoutes
      }
    ];

    for (const rn of remoteNodes) {
      const nodeRoutes = routes.filter(
        r => r.source === 'node' && r.nodeId === rn.id
      );
      const displayName = rn.name || rn.id;
      items.push({
        id: rn.id,
        name: displayName,
        cluster: inferClusterKey(rn.id, displayName, 'remote', rn.url),
        kind: 'remote',
        url: rn.url,
        online: rn.online,
        transport: rn.transport ?? (rn.online ? 'http' : 'offline'),
        flavor: rn.flavor,
        latencyMs: rn.latencyMs ?? 0,
        stats: rn.stats,
        error: rn.error,
        routes: nodeRoutes
      });
    }

    for (const p of peers) {
      const peerKey = `peer:${p.id}`;
      const peerRoutes = routes.filter(
        r =>
          (r.source === 'peer' &&
            r.address.startsWith(`agent://peer:${p.id}/`)) ||
          (r.source === 'stap' && r.address === `agent://stap/${p.id}`)
      );
      const anyOnline = peerRoutes.some(r => r.readiness !== 'offline');
      items.push({
        id: peerKey,
        name: p.name || p.id,
        cluster: 'peers',
        kind: 'peer',
        url: p.url ?? p.shareUrl,
        online: peerRoutes.length === 0 ? true : anyOnline,
        transport: p.kind,
        latencyMs: 0,
        stats: null,
        routes: peerRoutes,
        peerInfo: p
      });
    }

    return items;
  }, [localStats, remoteNodes, routes, peers, trans]);

  const clusters = useMemo(
    () => buildClusterGroups(nodes, trans),
    [nodes, trans]
  );

  const summary = useMemo<ITopologySummary>(() => {
    const onlineNodes = nodes.filter(n => n.online).length;
    const totalAgents = routes.filter(r => r.isAgent).length;
    const readyCount = routes.filter(r => r.ready).length;
    const waitingCount = routes.filter(r => r.readiness === 'waiting').length;
    const gpus = nodes
      .map(n => getGpuPercent(n.stats))
      .filter((v): v is number => v !== null);
    const avgGpuPct =
      gpus.length > 0
        ? Math.round(gpus.reduce((a, b) => a + b, 0) / gpus.length)
        : null;
    return {
      onlineNodes,
      totalNodes: nodes.length,
      totalAgents,
      totalTerms: routes.length,
      readyCount,
      waitingCount,
      avgGpuPct
    };
  }, [nodes, routes]);

  return {
    nodes,
    routes,
    clusters,
    summary,
    loading,
    errorMsg,
    setErrorMsg,
    refreshAll
  };
}

export function TelemetryBar(props: {
  stats: INodeStats | null;
  trans: TranslationBundle;
  compact?: boolean;
}): React.ReactElement | null {
  const { stats, trans, compact = false } = props;
  if (!stats) {
    return null;
  }
  const hasCpu = typeof stats.cpuPercent === 'number';
  const hasMem =
    typeof stats.memUsedGb === 'number' &&
    typeof stats.memTotalGb === 'number' &&
    stats.memTotalGb > 0;
  const gpu = stats.gpu;
  const hasGpu =
    gpu != null &&
    typeof gpu.vramUsedGb === 'number' &&
    typeof gpu.vramTotalGb === 'number' &&
    gpu.vramTotalGb > 0;

  if (!hasCpu && !hasMem && !hasGpu) {
    return null;
  }

  const memPct = getMemPercent(stats) ?? 0;
  const gpuPct = getGpuPercent(stats) ?? 0;

  return (
    <div className={`jp-OrbitTopo-telemetry ${compact ? 'is-compact' : ''}`}>
      {hasCpu && (
        <div className="jp-OrbitTopo-metric">
          <span className="jp-OrbitTopo-metricLabel">{trans.__('CPU')}</span>
          <span className="jp-OrbitTopo-metricVal">
            {`${Math.round(stats.cpuPercent ?? 0)}%`}
          </span>
        </div>
      )}
      {hasMem && (
        <div className="jp-OrbitTopo-metric">
          <span className="jp-OrbitTopo-metricLabel">{trans.__('RAM')}</span>
          <span className="jp-OrbitTopo-metricVal">
            {`${(stats.memUsedGb ?? 0).toFixed(0)}/${(stats.memTotalGb ?? 0).toFixed(0)}G`}
          </span>
          <span className="jp-OrbitTopo-miniTrack">
            <span
              className="jp-OrbitTopo-miniFill is-ram"
              style={{ width: `${memPct}%` }}
            />
          </span>
        </div>
      )}
      {hasGpu && (
        <div className="jp-OrbitTopo-metric">
          <span className="jp-OrbitTopo-metricLabel">{trans.__('GPU')}</span>
          <span className="jp-OrbitTopo-metricVal">
            {`${(gpu?.vramUsedGb ?? 0).toFixed(1)}/${(gpu?.vramTotalGb ?? 0).toFixed(0)}G`}
          </span>
          <span className="jp-OrbitTopo-miniTrack">
            <span
              className="jp-OrbitTopo-miniFill is-gpu"
              style={{ width: `${gpuPct}%` }}
            />
          </span>
        </div>
      )}
    </div>
  );
}

export function RouteItemCard(props: {
  route: IRouterAgentRoute;
  trans: TranslationBundle;
  busyRoute: string | null;
  inspectData: IInspectSnapshot | null;
  onOpenTerminal: (name: string) => void;
  onAction: (
    route: IRouterAgentRoute,
    action: 'sibling' | 'inspect' | 'approve' | 'interrupt' | 'close'
  ) => void;
  onClearInspect: () => void;
}): React.ReactElement {
  const {
    route,
    trans,
    busyRoute,
    inspectData,
    onOpenTerminal,
    onAction,
    onClearInspect
  } = props;
  const canOpenLocalOrNode =
    route.source === 'local' || route.source === 'node';
  const isBusy = busyRoute === route.address;
  const isInspecting = inspectData?.address === route.address;
  const kindLabel = route.agentKind
    ? route.agentKind.toUpperCase()
    : route.isAgent
      ? trans.__('AGENT')
      : trans.__('SHELL');

  return (
    <div
      className={`jp-OrbitTopo-route ${route.isAgent ? 'is-agent' : 'is-shell'} ${readinessClass(route.readiness)}`}
    >
      <div
        className="jp-OrbitTopo-routeMain"
        onClick={() => {
          if (canOpenLocalOrNode && route.terminal) {
            onOpenTerminal(route.terminal);
          }
        }}
        title={
          canOpenLocalOrNode
            ? trans.__('Click to open terminal %1', route.terminal)
            : route.address
        }
      >
        <div className="jp-OrbitTopo-routeTop">
          <span
            className={`jp-OrbitTopo-readiness ${readinessClass(route.readiness)}`}
          >
            {route.readiness.toUpperCase()}
          </span>
          <span
            className={`jp-OrbitTopo-kindBadge ${route.isAgent ? 'is-agent' : ''}`}
          >
            {kindLabel}
          </span>
          <span className="jp-OrbitTopo-routeTitle">
            {route.alias ?? route.address.replace(/^agent:\/\//, '')}
          </span>
        </div>

        <div className="jp-OrbitTopo-routeMeta">
          <span className="jp-OrbitTopo-mono">{route.address}</span>
          {route.foregroundProcess && (
            <span className="jp-OrbitTopo-proc">
              {`· ${route.foregroundProcess}`}
            </span>
          )}
        </div>

        {route.cwd && (
          <div className="jp-OrbitTopo-cwd" title={route.cwd}>
            {route.cwd}
          </div>
        )}

        {route.lease && (
          <div className="jp-OrbitTopo-lease">
            {trans.__(
              'Leased by %1 (%2s left)',
              route.lease.owner,
              Math.round(route.lease.remainingSeconds)
            )}
          </div>
        )}

        {route.tags.length > 0 && (
          <div className="jp-OrbitTopo-tags">
            {route.tags.slice(0, 6).map(tag => (
              <span key={tag} className="jp-OrbitTopo-tag">
                {`#${tag}`}
              </span>
            ))}
          </div>
        )}
      </div>

      <div className="jp-OrbitTopo-routeActions">
        {canOpenLocalOrNode && route.terminal && (
          <button
            type="button"
            className="jp-OrbitTopo-actBtn is-primary"
            disabled={isBusy}
            onClick={() => onOpenTerminal(route.terminal)}
          >
            {trans.__('Open')}
          </button>
        )}
        {canOpenLocalOrNode && (
          <button
            type="button"
            className="jp-OrbitTopo-actBtn"
            disabled={isBusy}
            title={trans.__(
              'Spawn a clean sibling shell in the same host and directory without touching this PTY'
            )}
            onClick={() => onAction(route, 'sibling')}
          >
            {trans.__('+ Sibling')}
          </button>
        )}
        <button
          type="button"
          className={`jp-OrbitTopo-actBtn ${isInspecting ? 'is-active' : ''}`}
          disabled={isBusy}
          title={trans.__('Read-only inspect context (zero PTY writes)')}
          onClick={() => {
            if (isInspecting) {
              onClearInspect();
            } else {
              onAction(route, 'inspect');
            }
          }}
        >
          {trans.__('Inspect')}
        </button>
        {route.readiness === 'waiting' && (
          <button
            type="button"
            className="jp-OrbitTopo-actBtn is-warn"
            disabled={isBusy}
            onClick={() => onAction(route, 'approve')}
          >
            {trans.__('Approve')}
          </button>
        )}
        {(route.readiness === 'busy' || route.isAgent) &&
          route.readiness !== 'readonly' && (
            <button
              type="button"
              className="jp-OrbitTopo-actBtn"
              disabled={isBusy}
              onClick={() => onAction(route, 'interrupt')}
            >
              {trans.__('Ctrl+C')}
            </button>
          )}
        {canOpenLocalOrNode && route.terminal && (
          <button
            type="button"
            className="jp-OrbitTopo-actBtn is-danger"
            disabled={isBusy}
            title={trans.__('Terminate this terminal session')}
            onClick={() => onAction(route, 'close')}
          >
            {trans.__('Close')}
          </button>
        )}
      </div>

      {isInspecting && inspectData && (
        <div className="jp-OrbitTopo-inspectBox">
          {inspectData.loading ? (
            <div className="jp-OrbitTopo-muted">
              {trans.__('Reading read-only context…')}
            </div>
          ) : inspectData.error ? (
            <div className="jp-OrbitTopo-errorText">{inspectData.error}</div>
          ) : (
            <>
              <div className="jp-OrbitTopo-inspectMeta">
                <span>{inspectData.cwd ?? trans.__('Unknown CWD')}</span>
                {inspectData.branch && (
                  <span className="jp-OrbitTopo-tag">
                    {`git:${inspectData.branch}`}
                  </span>
                )}
              </div>
              <pre className="jp-OrbitTopo-inspectPre">
                {inspectData.tail.length > 0
                  ? inspectData.tail.join('\n')
                  : trans.__('(No recent screen output)')}
              </pre>
            </>
          )}
        </div>
      )}
    </div>
  );
}
