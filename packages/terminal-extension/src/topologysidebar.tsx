// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import type { ServerConnection } from '@jupyterlab/services';
import type { ITranslator, TranslationBundle } from '@jupyterlab/translation';
import { nullTranslator } from '@jupyterlab/translation';
import { LabIcon, ReactWidget, refreshIcon } from '@jupyterlab/ui-components';
import type { Message } from '@lumino/messaging';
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
  closeJupyterTerminal,
  connectJupyterNode,
  createJupyterTerminal,
  deleteRemoteNode,
  deleteRouterPeer,
  fetchLocalSystemStats,
  fetchRemoteNodes,
  fetchRouterAgents,
  fetchRouterPeers,
  operateRouterRoute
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

export interface ITopologySidebarActions {
  openTerminal: (name: string) => void;
  openRemoteMachines?: () => Promise<void>;
  openAgentRouter?: () => Promise<void>;
  openHarnessSetup?: () => Promise<void>;
}

interface INodeStats {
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

interface ITopologyNodeItem {
  id: string;
  name: string;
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

type TopologyFilter = 'all' | 'agents' | 'ready' | 'remote';

interface IInspectSnapshot {
  address: string;
  loading: boolean;
  error?: string;
  cwd?: string | null;
  branch?: string | null;
  tail: string[];
}

function formatTransportBadge(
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

function readinessClass(readiness: IRouterAgentRoute['readiness']): string {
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

function shortNodeLabel(id: string): string {
  if (id.length <= 14) {
    return id;
  }
  return `${id.slice(0, 12)}…`;
}

function TelemetryBar(props: {
  stats: INodeStats | null;
  trans: TranslationBundle;
}): React.ReactElement | null {
  const { stats, trans } = props;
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

  const memPct =
    hasMem && stats.memUsedGb != null && stats.memTotalGb != null
      ? Math.min(100, Math.round((stats.memUsedGb / stats.memTotalGb) * 100))
      : 0;
  const gpuPct =
    hasGpu && gpu?.vramUsedGb != null && gpu?.vramTotalGb != null
      ? Math.min(100, Math.round((gpu.vramUsedGb / gpu.vramTotalGb) * 100))
      : 0;

  return (
    <div className="jp-OrbitTopo-telemetry">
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

function TopologySvgMap(props: {
  nodes: ITopologyNodeItem[];
  selectedNodeId: string | null;
  onSelectNode: (nodeId: string | null) => void;
  trans: TranslationBundle;
}): React.ReactElement {
  const { nodes, selectedNodeId, onSelectNode, trans } = props;
  const localNode = nodes.find(n => n.kind === 'local');
  const satellites = nodes.filter(n => n.kind !== 'local');
  const visibleSats = satellites.slice(0, 5);
  const extraCount = Math.max(0, satellites.length - visibleSats.length);

  const svgW = 300;
  const rowGap = 32;
  const svgH = Math.max(118, visibleSats.length * rowGap + 34);
  const hubX = 56;
  const hubY = Math.round(svgH / 2);
  const satX = 216;

  const localAgents = localNode?.routes.filter(r => r.isAgent).length ?? 0;
  const localTerms = localNode?.routes.length ?? 0;

  return (
    <div className="jp-OrbitTopo-mapWrap">
      <svg
        className="jp-OrbitTopo-svg"
        viewBox={`0 0 ${svgW} ${svgH}`}
        role="img"
        aria-label={trans.__('OrbitSwitch live network topology')}
      >
        <defs>
          <radialGradient id="orbitTopoHubGlow" cx="50%" cy="50%" r="55%">
            <stop offset="0%" stopColor="rgba(59,130,246,0.28)" />
            <stop offset="100%" stopColor="rgba(59,130,246,0)" />
          </radialGradient>
        </defs>

        <circle cx={hubX} cy={hubY} r="44" fill="url(#orbitTopoHubGlow)" />

        {/* Edges from Local Hub to satellite child nodes */}
        {visibleSats.map((sat, idx) => {
          const totalH = (visibleSats.length - 1) * rowGap;
          const sy = hubY - totalH / 2 + idx * rowGap;
          const midX = (hubX + satX) / 2;
          const d = `M ${hubX + 34} ${hubY} C ${midX} ${hubY}, ${midX} ${sy}, ${satX - 58} ${sy}`;
          const isSel = selectedNodeId === sat.id;
          const edgeClass = [
            'jp-OrbitTopo-edge',
            sat.online ? 'is-online' : 'is-offline',
            sat.transport === 'ws-forward' || sat.transport === 'ws-tunnel'
              ? 'is-ws'
              : sat.kind === 'peer'
                ? 'is-peer'
                : 'is-http',
            isSel ? 'is-selected' : ''
          ]
            .filter(Boolean)
            .join(' ');
          return <path key={`edge-${sat.id}`} d={d} className={edgeClass} />;
        })}

        {/* Local Hub node */}
        <g
          className={`jp-OrbitTopo-svgNode is-hub ${selectedNodeId === 'local' ? 'is-selected' : ''}`}
          onClick={() =>
            onSelectNode(selectedNodeId === 'local' ? null : 'local')
          }
        >
          <rect
            x={hubX - 38}
            y={hubY - 22}
            width="76"
            height="44"
            rx="10"
            className="jp-OrbitTopo-svgBox"
          />
          <circle
            cx={hubX - 24}
            cy={hubY - 7}
            r="3.5"
            className="jp-OrbitTopo-svgDot is-online"
          />
          <text x={hubX - 15} y={hubY - 3} className="jp-OrbitTopo-svgTitle">
            {trans.__('HUB')}
          </text>
          <text x={hubX - 26} y={hubY + 12} className="jp-OrbitTopo-svgSub">
            {`${localAgents}A · ${localTerms}T`}
          </text>
        </g>

        {/* Satellite child nodes */}
        {visibleSats.length === 0 ? (
          <text x="132" y={hubY + 4} className="jp-OrbitTopo-svgEmpty">
            {trans.__('No remote nodes connected yet')}
          </text>
        ) : (
          visibleSats.map((sat, idx) => {
            const totalH = (visibleSats.length - 1) * rowGap;
            const sy = hubY - totalH / 2 + idx * rowGap;
            const isSel = selectedNodeId === sat.id;
            const agCount = sat.routes.filter(r => r.isAgent).length;
            const tCount = sat.routes.length;
            const hasWaiting = sat.routes.some(r => r.readiness === 'waiting');
            const dotClass = !sat.online
              ? 'is-offline'
              : hasWaiting
                ? 'is-waiting'
                : 'is-online';
            return (
              <g
                key={`node-${sat.id}`}
                className={`jp-OrbitTopo-svgNode ${sat.online ? 'is-online' : 'is-offline'} ${isSel ? 'is-selected' : ''}`}
                onClick={() => onSelectNode(isSel ? null : sat.id)}
              >
                <rect
                  x={satX - 58}
                  y={sy - 13}
                  width="136"
                  height="26"
                  rx="7"
                  className="jp-OrbitTopo-svgBox"
                />
                <circle
                  cx={satX - 47}
                  cy={sy}
                  r="3.2"
                  className={`jp-OrbitTopo-svgDot ${dotClass}`}
                />
                <text
                  x={satX - 38}
                  y={sy + 3.5}
                  className="jp-OrbitTopo-svgTitle"
                >
                  {shortNodeLabel(sat.name)}
                </text>
                <text
                  x={satX + 70}
                  y={sy + 3.5}
                  textAnchor="end"
                  className="jp-OrbitTopo-svgSub"
                >
                  {`${agCount}A/${tCount}T`}
                </text>
              </g>
            );
          })
        )}

        {extraCount > 0 && (
          <text
            x={satX + 10}
            y={svgH - 4}
            textAnchor="middle"
            className="jp-OrbitTopo-svgSub"
          >
            {trans.__('+%1 more nodes', extraCount)}
          </text>
        )}
      </svg>
    </div>
  );
}

interface ITopologyPanelProps {
  serverSettings: ServerConnection.ISettings;
  actions: ITopologySidebarActions;
  trans: TranslationBundle;
  isVisibleRef: React.MutableRefObject<boolean>;
  refreshToken: number;
}

function TopologySidebarPanel(props: ITopologyPanelProps): React.ReactElement {
  const { serverSettings, actions, trans, isVisibleRef, refreshToken } = props;

  const [localStats, setLocalStats] = useState<ILocalSystemStats | null>(null);
  const [remoteNodes, setRemoteNodes] = useState<IRemoteNodeInfo[]>([]);
  const [routes, setRoutes] = useState<IRouterAgentRoute[]>([]);
  const [peers, setPeers] = useState<IRouterPeerInfo[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);

  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [filter, setFilter] = useState<TopologyFilter>('all');
  const [search, setSearch] = useState<string>('');
  const [collapsedNodes, setCollapsedNodes] = useState<Record<string, boolean>>(
    {}
  );

  // Quick-connect inline panel state
  const [showConnectForm, setShowConnectForm] = useState<boolean>(false);
  const [connectUrl, setConnectUrl] = useState<string>('');
  const [connectId, setConnectId] = useState<string>('');
  const [connectToken, setConnectToken] = useState<string>('');
  const [connecting, setConnecting] = useState<boolean>(false);

  // Child-node custom terminal launch form state
  const [newTermCwd, setNewTermCwd] = useState<string>('');
  const [newTermCmd, setNewTermCmd] = useState<string>('');
  const [newTermAlias, setNewTermAlias] = useState<string>('');
  const [spawningNode, setSpawningNode] = useState<string | null>(null);
  const [busyRoute, setBusyRoute] = useState<string | null>(null);
  const [inspectData, setInspectData] = useState<IInspectSnapshot | null>(null);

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
    }, 3500);
    return () => {
      window.clearInterval(timer);
    };
  }, [refreshAll, isVisibleRef]);

  const showTransientNotice = useCallback((msg: string) => {
    setNoticeMsg(msg);
    window.setTimeout(() => {
      setNoticeMsg(prev => (prev === msg ? null : prev));
    }, 3200);
  }, []);

  const topologyNodes = useMemo<ITopologyNodeItem[]>(() => {
    const localRoutes = routes.filter(r => r.source === 'local');
    const items: ITopologyNodeItem[] = [
      {
        id: 'local',
        name: trans.__('Local Hub'),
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
      items.push({
        id: rn.id,
        name: rn.name || rn.id,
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

  const summary = useMemo(() => {
    const onlineNodes = topologyNodes.filter(n => n.online).length;
    const totalAgents = routes.filter(r => r.isAgent).length;
    const readyCount = routes.filter(r => r.ready).length;
    const waitingCount = routes.filter(r => r.readiness === 'waiting').length;
    return {
      onlineNodes,
      totalNodes: topologyNodes.length,
      totalAgents,
      totalTerms: routes.length,
      readyCount,
      waitingCount
    };
  }, [topologyNodes, routes]);

  const filterRoute = useCallback(
    (route: IRouterAgentRoute): boolean => {
      if (filter === 'agents' && !route.isAgent) {
        return false;
      }
      if (filter === 'ready' && !route.ready) {
        return false;
      }
      if (filter === 'remote' && route.source === 'local') {
        return false;
      }
      const q = search.trim().toLowerCase();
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
    },
    [filter, search]
  );

  const visibleNodes = useMemo(() => {
    if (selectedNodeId) {
      return topologyNodes.filter(n => n.id === selectedNodeId);
    }
    const q = search.trim().toLowerCase();
    return topologyNodes.filter(node => {
      if (filter === 'remote' && node.kind === 'local') {
        return false;
      }
      if (!q && filter === 'all') {
        return true;
      }
      const nodeMatch =
        q.length > 0 &&
        (node.name.toLowerCase().includes(q) ||
          node.id.toLowerCase().includes(q) ||
          (node.url ?? '').toLowerCase().includes(q));
      if (nodeMatch && filter === 'all') {
        return true;
      }
      const matchedRoutes = node.routes.filter(filterRoute);
      if (filter === 'remote') {
        return !q || nodeMatch || matchedRoutes.length > 0;
      }
      return matchedRoutes.length > 0;
    });
  }, [topologyNodes, selectedNodeId, filter, search, filterRoute]);

  const selectedNode = useMemo(
    () =>
      selectedNodeId
        ? (topologyNodes.find(n => n.id === selectedNodeId) ?? null)
        : null,
    [topologyNodes, selectedNodeId]
  );

  const handleCreateTerminalOnNode = useCallback(
    async (
      nodeId: string,
      opts?: { cwd?: string; command?: string; alias?: string }
    ) => {
      setSpawningNode(nodeId);
      setErrorMsg(null);
      try {
        const res = await createJupyterTerminal(serverSettings, {
          node: nodeId,
          cwd: opts?.cwd?.trim() || undefined,
          command: opts?.command?.trim() || undefined,
          alias: opts?.alias?.trim() || undefined
        });
        if (res.terminal) {
          actions.openTerminal(res.terminal);
          showTransientNotice(
            trans.__('Opened terminal %1 on %2', res.terminal, nodeId)
          );
        }
        setNewTermCmd('');
        setNewTermAlias('');
        await refreshAll(true);
      } catch (err) {
        setErrorMsg(
          err instanceof Error
            ? err.message
            : trans.__('Failed to create terminal')
        );
      } finally {
        setSpawningNode(null);
      }
    },
    [serverSettings, actions, showTransientNotice, trans, refreshAll]
  );

  const handleConnectJupyter = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (!connectUrl.trim()) {
        return;
      }
      setConnecting(true);
      setErrorMsg(null);
      try {
        const res = await connectJupyterNode(serverSettings, {
          url: connectUrl.trim(),
          id: connectId.trim() || undefined,
          token: connectToken.trim() || undefined
        });
        if (!res.ok) {
          setErrorMsg(
            res.error ?? trans.__('Server registered but is currently offline')
          );
        } else {
          showTransientNotice(
            trans.__('Connected %1 (%2)', res.nodeId, res.flavor)
          );
          setConnectUrl('');
          setConnectId('');
          setConnectToken('');
          setShowConnectForm(false);
          setSelectedNodeId(res.nodeId);
        }
        await refreshAll(true);
      } catch (err) {
        setErrorMsg(
          err instanceof Error
            ? err.message
            : trans.__('Failed to connect Jupyter server')
        );
      } finally {
        setConnecting(false);
      }
    },
    [
      connectUrl,
      connectId,
      connectToken,
      serverSettings,
      showTransientNotice,
      trans,
      refreshAll
    ]
  );

  const handleRouteAction = useCallback(
    async (
      route: IRouterAgentRoute,
      action: 'sibling' | 'inspect' | 'approve' | 'interrupt' | 'close'
    ) => {
      setBusyRoute(route.address);
      setErrorMsg(null);
      try {
        if (action === 'close') {
          await closeJupyterTerminal(serverSettings, route.terminal);
          showTransientNotice(trans.__('Closed %1', route.terminal));
          if (inspectData?.address === route.address) {
            setInspectData(null);
          }
          await refreshAll(true);
          return;
        }
        if (action === 'inspect') {
          setInspectData({
            address: route.address,
            loading: true,
            tail: []
          });
          const res = await operateRouterRoute(serverSettings, {
            op: 'inspect',
            target: route.address,
            lines: 25,
            turns: 4
          });
          const detail = (res.result ?? {}) as {
            cwd?: string | null;
            git?: { branch?: string | null };
            recentOutput?: string;
            screenTail?: string[];
          };
          const tail = Array.isArray(detail.screenTail)
            ? detail.screenTail
            : typeof detail.recentOutput === 'string'
              ? detail.recentOutput
                  .split('\n')
                  .map(s => s.replace(/\s+$/, ''))
                  .filter(Boolean)
                  .slice(-20)
              : [];
          setInspectData({
            address: route.address,
            loading: false,
            cwd: detail.cwd ?? route.cwd,
            branch: detail.git?.branch ?? null,
            tail
          });
          return;
        }
        if (action === 'sibling') {
          const res = await operateRouterRoute(serverSettings, {
            op: 'exec_sibling',
            target: route.address
          });
          const created = (res.result as { terminal?: string } | undefined)
            ?.terminal;
          if (created) {
            actions.openTerminal(created);
            showTransientNotice(trans.__('Opened sibling shell %1', created));
          }
          await refreshAll(true);
          return;
        }
        if (action === 'approve' || action === 'interrupt') {
          await operateRouterRoute(serverSettings, {
            op: action,
            target: route.address
          });
          showTransientNotice(
            action === 'approve'
              ? trans.__('Approved %1', route.address)
              : trans.__('Sent Ctrl+C to %1', route.address)
          );
          await refreshAll(true);
        }
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : trans.__('Operation failed');
        if (action === 'inspect') {
          setInspectData({
            address: route.address,
            loading: false,
            error: msg,
            tail: []
          });
        } else {
          setErrorMsg(msg);
        }
      } finally {
        setBusyRoute(null);
      }
    },
    [
      serverSettings,
      actions,
      showTransientNotice,
      trans,
      refreshAll,
      inspectData
    ]
  );

  const handleDisconnectNode = useCallback(
    async (node: ITopologyNodeItem) => {
      try {
        if (node.kind === 'remote') {
          await deleteRemoteNode(serverSettings, node.id);
        } else if (node.kind === 'peer' && node.peerInfo) {
          await deleteRouterPeer(serverSettings, node.peerInfo.id);
        }
        if (selectedNodeId === node.id) {
          setSelectedNodeId(null);
        }
        showTransientNotice(trans.__('Disconnected %1', node.name));
        await refreshAll(true);
      } catch (err) {
        setErrorMsg(
          err instanceof Error
            ? err.message
            : trans.__('Failed to disconnect node')
        );
      }
    },
    [serverSettings, selectedNodeId, showTransientNotice, trans, refreshAll]
  );

  const renderRouteCard = (route: IRouterAgentRoute): React.ReactElement => {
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
        key={route.address}
        className={`jp-OrbitTopo-route ${route.isAgent ? 'is-agent' : 'is-shell'} ${readinessClass(route.readiness)}`}
      >
        <div
          className="jp-OrbitTopo-routeMain"
          onClick={() => {
            if (canOpenLocalOrNode && route.terminal) {
              actions.openTerminal(route.terminal);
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
              onClick={() => actions.openTerminal(route.terminal)}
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
              onClick={() => void handleRouteAction(route, 'sibling')}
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
                setInspectData(null);
              } else {
                void handleRouteAction(route, 'inspect');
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
              onClick={() => void handleRouteAction(route, 'approve')}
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
                onClick={() => void handleRouteAction(route, 'interrupt')}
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
              onClick={() => void handleRouteAction(route, 'close')}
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
  };

  return (
    <div className="jp-OrbitTopo">
      {/* Header */}
      <div className="jp-OrbitTopo-header">
        <div className="jp-OrbitTopo-titleBlock">
          <span className="jp-OrbitTopo-title">{trans.__('Topology')}</span>
          <span className="jp-OrbitTopo-summary">
            {trans.__(
              '%1/%2 nodes · %3A · %4T',
              summary.onlineNodes,
              summary.totalNodes,
              summary.totalAgents,
              summary.totalTerms
            )}
          </span>
        </div>
        <div className="jp-OrbitTopo-headerBtns">
          <button
            type="button"
            className={`jp-OrbitTopo-topBtn ${showConnectForm ? 'is-active' : ''}`}
            onClick={() => setShowConnectForm(v => !v)}
            title={trans.__(
              'Connect any OrbitTerm or stock Vanilla Jupyter server by URL + Token'
            )}
          >
            {trans.__('+ Connect')}
          </button>
          <button
            type="button"
            className="jp-OrbitTopo-iconBtn"
            onClick={() => void refreshAll(false)}
            title={trans.__('Refresh live topology')}
          >
            <refreshIcon.react tag="span" className="jp-OrbitTopo-svgIcon" />
          </button>
        </div>
      </div>

      {/* Inline Quick Connect Form */}
      {showConnectForm && (
        <form
          className="jp-OrbitTopo-connectBox"
          onSubmit={e => void handleConnectJupyter(e)}
        >
          <div className="jp-OrbitTopo-connectTitle">
            {trans.__('Connect Any Jupyter / OrbitTerm Server')}
          </div>
          <input
            type="text"
            className="jp-OrbitTopo-input"
            placeholder={trans.__('http://host:8888/lab?token=...')}
            value={connectUrl}
            onChange={e => setConnectUrl(e.target.value)}
            required
          />
          <div className="jp-OrbitTopo-connectRow">
            <input
              type="text"
              className="jp-OrbitTopo-input"
              placeholder={trans.__('Node ID (optional)')}
              value={connectId}
              onChange={e => setConnectId(e.target.value)}
            />
            <input
              type="password"
              className="jp-OrbitTopo-input"
              placeholder={trans.__('Token (if not in URL)')}
              value={connectToken}
              onChange={e => setConnectToken(e.target.value)}
            />
          </div>
          <div className="jp-OrbitTopo-connectActions">
            <button
              type="submit"
              className="jp-OrbitTopo-actBtn is-primary"
              disabled={connecting}
            >
              {connecting ? trans.__('Connecting…') : trans.__('Connect Node')}
            </button>
            {actions.openRemoteMachines && (
              <button
                type="button"
                className="jp-OrbitTopo-actBtn"
                onClick={() => void actions.openRemoteMachines?.()}
              >
                {trans.__('Join Cmd / SSH…')}
              </button>
            )}
            <button
              type="button"
              className="jp-OrbitTopo-actBtn"
              onClick={() => setShowConnectForm(false)}
            >
              {trans.__('Cancel')}
            </button>
          </div>
        </form>
      )}

      {/* Visual SVG Topology Map */}
      <TopologySvgMap
        nodes={topologyNodes}
        selectedNodeId={selectedNodeId}
        onSelectNode={setSelectedNodeId}
        trans={trans}
      />

      {/* Breadcrumb when drilled into a specific child node */}
      {selectedNode ? (
        <div className="jp-OrbitTopo-breadcrumb">
          <button
            type="button"
            className="jp-OrbitTopo-backBtn"
            onClick={() => setSelectedNodeId(null)}
          >
            {trans.__('← All Nodes')}
          </button>
          <span className="jp-OrbitTopo-crumbSep">/</span>
          <span className="jp-OrbitTopo-crumbCur">{selectedNode.name}</span>
        </div>
      ) : (
        <div className="jp-OrbitTopo-controls">
          <input
            type="search"
            className="jp-OrbitTopo-search"
            placeholder={trans.__('Filter nodes, agents, aliases, tags…')}
            value={search}
            onChange={e => setSearch(e.target.value)}
          />
          <div className="jp-OrbitTopo-pills">
            {(
              [
                ['all', trans.__('All')],
                ['agents', trans.__('Agents (%1)', summary.totalAgents)],
                ['ready', trans.__('Ready (%1)', summary.readyCount)],
                ['remote', trans.__('Remote')]
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={`jp-OrbitTopo-pill ${filter === key ? 'is-active' : ''}`}
                onClick={() => setFilter(key)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      )}

      {noticeMsg && <div className="jp-OrbitTopo-notice">{noticeMsg}</div>}
      {errorMsg && <div className="jp-OrbitTopo-errorBanner">{errorMsg}</div>}

      {/* Main Scrollable Node / Child-Node List */}
      <div className="jp-OrbitTopo-body">
        {loading && topologyNodes.length <= 1 ? (
          <div className="jp-OrbitTopo-empty">
            {trans.__('Scanning network topology…')}
          </div>
        ) : visibleNodes.length === 0 ? (
          <div className="jp-OrbitTopo-empty">
            {trans.__('No matching nodes or live sessions.')}
          </div>
        ) : (
          visibleNodes.map(node => {
            const isDrilled = selectedNodeId === node.id;
            const isCollapsed = !isDrilled && Boolean(collapsedNodes[node.id]);
            const nodeRoutes = isDrilled
              ? node.routes
              : node.routes.filter(filterRoute);
            const canSpawn = node.kind === 'local' || node.kind === 'remote';
            const isSpawning = spawningNode === node.id;

            const agentCount = node.routes.filter(r => r.isAgent).length;
            const termCount = node.routes.length;
            const transportClass = !node.online
              ? 'is-offline'
              : node.kind === 'local'
                ? 'is-local'
                : node.transport === 'ws-forward' ||
                    node.transport === 'ws-tunnel'
                  ? 'is-ws'
                  : node.kind === 'peer'
                    ? 'is-peer'
                    : 'is-http';

            return (
              <div
                key={node.id}
                className={`jp-OrbitTopo-nodeCard ${node.online ? 'is-online' : 'is-offline'} ${isDrilled ? 'is-drilled' : ''}`}
              >
                <div className="jp-OrbitTopo-nodeHead">
                  <div className="jp-OrbitTopo-nodeHeadTop">
                    <button
                      type="button"
                      className="jp-OrbitTopo-nodeTitleBtn"
                      onClick={() => {
                        if (!isDrilled) {
                          setCollapsedNodes(prev => ({
                            ...prev,
                            [node.id]: !prev[node.id]
                          }));
                        }
                      }}
                      title={node.name}
                    >
                      <span
                        className={`jp-OrbitTopo-dot ${node.online ? 'is-online' : 'is-offline'}`}
                      />
                      <span className="jp-OrbitTopo-nodeName">{node.name}</span>
                      {!isDrilled && (
                        <span
                          className="jp-OrbitTopo-chevron"
                          aria-hidden="true"
                        >
                          {isCollapsed ? '▸' : '▾'}
                        </span>
                      )}
                    </button>

                    {!isDrilled && (
                      <button
                        type="button"
                        className="jp-OrbitTopo-miniBtn"
                        title={trans.__('Enter child node %1', node.name)}
                        onClick={() => setSelectedNodeId(node.id)}
                      >
                        {trans.__('Enter →')}
                      </button>
                    )}
                  </div>

                  <div className="jp-OrbitTopo-nodeHeadSub">
                    <div className="jp-OrbitTopo-nodeBadges">
                      <span
                        className={`jp-OrbitTopo-transportBadge ${transportClass}`}
                      >
                        {formatTransportBadge(node, trans)}
                        {node.online && node.latencyMs > 0
                          ? ` · ${node.latencyMs}ms`
                          : ''}
                      </span>
                      <span className="jp-OrbitTopo-nodeCounts">
                        {`${agentCount}A · ${termCount}T`}
                      </span>
                    </div>

                    {canSpawn && node.online && (
                      <button
                        type="button"
                        className="jp-OrbitTopo-miniBtn is-primary"
                        disabled={isSpawning}
                        title={trans.__(
                          'Create a new terminal on %1',
                          node.name
                        )}
                        onClick={() => void handleCreateTerminalOnNode(node.id)}
                      >
                        {isSpawning ? trans.__('…') : trans.__('+ Term')}
                      </button>
                    )}
                  </div>
                </div>

                {node.url && (
                  <div className="jp-OrbitTopo-nodeUrl" title={node.url}>
                    {node.url}
                  </div>
                )}

                {!node.online && node.error && (
                  <div className="jp-OrbitTopo-errorText">{node.error}</div>
                )}

                <TelemetryBar stats={node.stats} trans={trans} />

                {/* Child-node Drill-Down: Rich Create Terminal Bar + Quick Agent Launchers */}
                {isDrilled && canSpawn && node.online && (
                  <div className="jp-OrbitTopo-spawnPanel">
                    <div className="jp-OrbitTopo-spawnHead">
                      <span>{trans.__('New Terminal on %1', node.name)}</span>
                      <div className="jp-OrbitTopo-quickLaunch">
                        {(['claude', 'agy', 'codex'] as const).map(agentCmd => (
                          <button
                            key={agentCmd}
                            type="button"
                            className="jp-OrbitTopo-presetBtn"
                            disabled={isSpawning}
                            title={trans.__(
                              'Open a new terminal on %1 and start %2',
                              node.name,
                              agentCmd
                            )}
                            onClick={() =>
                              void handleCreateTerminalOnNode(node.id, {
                                cwd: newTermCwd,
                                command: agentCmd,
                                alias: newTermAlias || undefined
                              })
                            }
                          >
                            {`+ ${agentCmd}`}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="jp-OrbitTopo-spawnFields">
                      <input
                        type="text"
                        className="jp-OrbitTopo-input"
                        placeholder={trans.__('Working dir / CWD (optional)')}
                        value={newTermCwd}
                        onChange={e => setNewTermCwd(e.target.value)}
                      />
                      <input
                        type="text"
                        className="jp-OrbitTopo-input"
                        placeholder={trans.__(
                          'Initial command (optional, e.g. nvidia-smi)'
                        )}
                        value={newTermCmd}
                        onChange={e => setNewTermCmd(e.target.value)}
                      />
                      <input
                        type="text"
                        className="jp-OrbitTopo-input"
                        placeholder={trans.__(
                          'Alias (optional, e.g. @gpu/train)'
                        )}
                        value={newTermAlias}
                        onChange={e => setNewTermAlias(e.target.value)}
                      />
                      <button
                        type="button"
                        className="jp-OrbitTopo-actBtn is-primary jp-OrbitTopo-spawnSubmit"
                        disabled={isSpawning}
                        onClick={() =>
                          void handleCreateTerminalOnNode(node.id, {
                            cwd: newTermCwd,
                            command: newTermCmd,
                            alias: newTermAlias
                          })
                        }
                      >
                        {isSpawning
                          ? trans.__('Creating…')
                          : trans.__('Create & Open Terminal')}
                      </button>
                    </div>
                  </div>
                )}

                {!isCollapsed && (
                  <div className="jp-OrbitTopo-routesList">
                    {nodeRoutes.length === 0 ? (
                      <div className="jp-OrbitTopo-nodeEmpty">
                        <span>
                          {trans.__('No active terminals on this node.')}
                        </span>
                        {canSpawn && node.online && (
                          <button
                            type="button"
                            className="jp-OrbitTopo-linkBtn"
                            onClick={() =>
                              void handleCreateTerminalOnNode(node.id)
                            }
                          >
                            {trans.__('+ Create first terminal')}
                          </button>
                        )}
                      </div>
                    ) : (
                      nodeRoutes.map(renderRouteCard)
                    )}
                  </div>
                )}

                {isDrilled && node.kind !== 'local' && (
                  <div className="jp-OrbitTopo-nodeFooter">
                    <button
                      type="button"
                      className="jp-OrbitTopo-actBtn is-danger"
                      onClick={() => void handleDisconnectNode(node)}
                    >
                      {trans.__('Disconnect Node')}
                    </button>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Footer Quick Shortcuts */}
      <div className="jp-OrbitTopo-footer">
        {actions.openRemoteMachines && (
          <button
            type="button"
            className="jp-OrbitTopo-footBtn"
            onClick={() => void actions.openRemoteMachines?.()}
          >
            {trans.__('Cluster / Join')}
          </button>
        )}
        {actions.openAgentRouter && (
          <button
            type="button"
            className="jp-OrbitTopo-footBtn"
            onClick={() => void actions.openAgentRouter?.()}
          >
            {trans.__('Peers / STAP')}
          </button>
        )}
        {actions.openHarnessSetup && (
          <button
            type="button"
            className="jp-OrbitTopo-footBtn"
            onClick={() => void actions.openHarnessSetup?.()}
          >
            {trans.__('MCP Setup')}
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * Dedicated left-sidebar widget for live OrbitSwitch network topology,
 * agent/terminal observability, child-node drill-down, and remote terminal creation.
 */
export class TopologySidebarWidget extends ReactWidget {
  constructor(
    serverSettings: ServerConnection.ISettings,
    actions: ITopologySidebarActions,
    translator?: ITranslator
  ) {
    super();
    this._serverSettings = serverSettings;
    this._actions = actions;
    this._trans = (translator ?? nullTranslator).load('jupyterlab');
    this.id = 'jp-orbit-topology-sidebar';
    this.title.icon = orbitTopologyIcon;
    this.title.caption = this._trans.__('OrbitSwitch Topology & Agent Mesh');
    this.addClass('jp-OrbitTopo-widget');
  }

  protected onAfterShow(msg: Message): void {
    super.onAfterShow(msg);
    this._isVisibleRef.current = true;
    this._refreshToken += 1;
    this.update();
  }

  protected onAfterHide(msg: Message): void {
    super.onAfterHide(msg);
    this._isVisibleRef.current = false;
  }

  render(): React.ReactElement {
    return (
      <TopologySidebarPanel
        serverSettings={this._serverSettings}
        actions={this._actions}
        trans={this._trans}
        isVisibleRef={this._isVisibleRef}
        refreshToken={this._refreshToken}
      />
    );
  }

  private _serverSettings: ServerConnection.ISettings;
  private _actions: ITopologySidebarActions;
  private _trans: TranslationBundle;
  private _isVisibleRef: React.MutableRefObject<boolean> = { current: false };
  private _refreshToken = 0;
}
