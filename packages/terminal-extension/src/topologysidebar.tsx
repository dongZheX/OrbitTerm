// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import type { ServerConnection } from '@jupyterlab/services';
import type { ITranslator, TranslationBundle } from '@jupyterlab/translation';
import { nullTranslator } from '@jupyterlab/translation';
import { ReactWidget, refreshIcon } from '@jupyterlab/ui-components';
import type { Message } from '@lumino/messaging';
import React, { useCallback, useMemo, useState } from 'react';
import type { IAgentDoctorItem, IRouterAgentRoute } from './agentapi';
import {
  closeJupyterTerminal,
  connectJupyterNode,
  createJupyterTerminal,
  deleteRemoteNode,
  deleteRouterPeer,
  operateRouterRoute
} from './agentapi';
import {
  ProgramIconCapsule,
  resolveProgramIconKind
} from './programicons';
import type {
  IInspectSnapshot,
  ITopologyActions,
  ITopologyClusterGroup,
  ITopologyNodeItem
} from './topologyshared';
import {
  formatTransportBadge,
  getGpuPercent,
  getTransportClass,
  HarnessKeyGlyph,
  NodeHarnessesStrip,
  orbitTopologyIcon,
  QuickLaunchHarnessButtons,
  RouteItemCard,
  routeMatchesSearch,
  shortNodeLabel,
  TelemetryBar,
  useTopologyData
} from './topologyshared';

export { orbitTopologyIcon };
export type ITopologySidebarActions = ITopologyActions;

type SidebarFilter = 'all' | 'agents' | 'ready' | 'remote';

function TopologyMiniRadar(props: {
  nodes: ITopologyNodeItem[];
  clusters: ITopologyClusterGroup[];
  selectedNodeId: string | null;
  onSelectNode: (nodeId: string | null) => void;
  onOpenFullMap?: (focusNodeId?: string | null) => void;
  trans: TranslationBundle;
}): React.ReactElement {
  const {
    nodes,
    clusters,
    selectedNodeId,
    onSelectNode,
    onOpenFullMap,
    trans
  } = props;
  const localNode = nodes.find(n => n.kind === 'local');
  const satellites = nodes.filter(n => n.kind !== 'local');

  // When managing > 6 remote machines, switch to a compact Fleet Health Matrix
  // so 50-500 nodes stay scannable without bloating sidebar height.
  if (satellites.length > 6) {
    const remoteClusters = clusters.filter(c => c.kind !== 'local');
    return (
      <div
        className="jp-OrbitTopo-mapWrap is-fleetStrip"
        onDoubleClick={() => onOpenFullMap?.(selectedNodeId)}
      >
        <div className="jp-OrbitTopo-stripHead">
          <span className="jp-OrbitTopo-stripTitle">
            {trans.__(
              '%1 clusters · %2 hosts',
              remoteClusters.length,
              satellites.length
            )}
          </span>
          {onOpenFullMap && (
            <button
              type="button"
              className="jp-OrbitTopo-expandPill"
              onClick={() => onOpenFullMap(selectedNodeId)}
              title={trans.__('Open interactive full-screen Topology Canvas')}
            >
              {trans.__('⤢ Full Map')}
            </button>
          )}
        </div>
        <div className="jp-OrbitTopo-stripClusters">
          {remoteClusters.map(cl => (
            <div key={cl.id} className="jp-OrbitTopo-stripCluster">
              <div className="jp-OrbitTopo-stripClusterMeta">
                <span className="jp-OrbitTopo-stripClusterName">
                  {cl.label}
                </span>
                <span className="jp-OrbitTopo-stripClusterStat">
                  {`${cl.onlineCount}/${cl.nodes.length}`}
                </span>
              </div>
              <div className="jp-OrbitTopo-stripDots">
                {cl.nodes.map(n => {
                  const hasWait = n.routes.some(r => r.readiness === 'waiting');
                  const hasAgent = n.routes.some(r => r.isAgent);
                  const gpuPct = getGpuPercent(n.stats);
                  const dotState = !n.online
                    ? 'is-offline'
                    : hasWait
                      ? 'is-waiting'
                      : hasAgent
                        ? 'is-agent'
                        : 'is-online';
                  const tip = [
                    n.name,
                    n.online
                      ? `${formatTransportBadge(n, trans)}${n.latencyMs > 0 ? ` ${n.latencyMs}ms` : ''}`
                      : trans.__('Offline'),
                    `${n.routes.filter(r => r.isAgent).length}A / ${n.routes.length}T`,
                    gpuPct !== null ? `GPU ${gpuPct}%` : ''
                  ]
                    .filter(Boolean)
                    .join(' · ');
                  return (
                    <button
                      key={n.id}
                      type="button"
                      className={`jp-OrbitTopo-stripDot ${dotState} ${selectedNodeId === n.id ? 'is-selected' : ''}`}
                      title={tip}
                      aria-label={tip}
                      onClick={() =>
                        onSelectNode(selectedNodeId === n.id ? null : n.id)
                      }
                    />
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  }

  const svgW = 300;
  const rowGap = 28;
  const svgH = Math.max(92, Math.min(186, satellites.length * rowGap + 30));
  const hubX = 56;
  const hubY = Math.round(svgH / 2);
  const satX = 216;
  const localAgents = localNode?.routes.filter(r => r.isAgent).length ?? 0;
  const localTerms = localNode?.routes.length ?? 0;

  return (
    <div
      className="jp-OrbitTopo-mapWrap"
      onDoubleClick={() => onOpenFullMap?.(selectedNodeId)}
    >
      {onOpenFullMap && (
        <button
          type="button"
          className="jp-OrbitTopo-mapExpandBtn"
          onClick={() => onOpenFullMap(selectedNodeId)}
          title={trans.__(
            'Open interactive full-screen Topology Canvas (zoom, pan, clusters & fleet view)'
          )}
        >
          {trans.__('⤢ Full Map')}
        </button>
      )}
      <div className="jp-OrbitTopo-svgFrame">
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

          <circle cx={hubX} cy={hubY} r="38" fill="url(#orbitTopoHubGlow)" />

          {satellites.map((sat, idx) => {
            const totalH = (satellites.length - 1) * rowGap;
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

          <g
            className={`jp-OrbitTopo-svgNode is-hub ${selectedNodeId === 'local' ? 'is-selected' : ''}`}
            onClick={() =>
              onSelectNode(selectedNodeId === 'local' ? null : 'local')
            }
          >
            <rect
              x={hubX - 36}
              y={hubY - 20}
              width="72"
              height="40"
              rx="9"
              className="jp-OrbitTopo-svgBox"
            />
            <circle
              cx={hubX - 22}
              cy={hubY - 6}
              r="3.2"
              className="jp-OrbitTopo-svgDot is-online"
            />
            <text
              x={hubX - 13}
              y={hubY - 2.5}
              className="jp-OrbitTopo-svgTitle"
            >
              {trans.__('HUB')}
            </text>
            <text x={hubX - 24} y={hubY + 11} className="jp-OrbitTopo-svgSub">
              {`${localAgents}A · ${localTerms}T`}
            </text>
          </g>

          {satellites.length === 0 ? (
            <text x="128" y={hubY + 4} className="jp-OrbitTopo-svgEmpty">
              {trans.__('No remote nodes connected')}
            </text>
          ) : (
            satellites.map((sat, idx) => {
              const totalH = (satellites.length - 1) * rowGap;
              const sy = hubY - totalH / 2 + idx * rowGap;
              const isSel = selectedNodeId === sat.id;
              const agCount = sat.routes.filter(r => r.isAgent).length;
              const tCount = sat.routes.length;
              const hasWaiting = sat.routes.some(
                r => r.readiness === 'waiting'
              );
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
                    y={sy - 12}
                    width="136"
                    height="24"
                    rx="7"
                    className="jp-OrbitTopo-svgBox"
                  />
                  <circle
                    cx={satX - 47}
                    cy={sy}
                    r="3"
                    className={`jp-OrbitTopo-svgDot ${dotClass}`}
                  />
                  <text
                    x={satX - 38}
                    y={sy + 3.5}
                    className="jp-OrbitTopo-svgTitle"
                  >
                    {shortNodeLabel(sat.name, 13)}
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
        </svg>
      </div>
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

  const {
    nodes: topologyNodes,
    clusters,
    summary,
    loading,
    errorMsg,
    setErrorMsg,
    refreshAll
  } = useTopologyData(serverSettings, trans, isVisibleRef, refreshToken);

  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [filter, setFilter] = useState<SidebarFilter>('all');
  const [search, setSearch] = useState<string>('');
  const [collapsedNodes, setCollapsedNodes] = useState<Record<string, boolean>>(
    {}
  );
  const [expandedRoutes, setExpandedRoutes] = useState<Record<string, boolean>>(
    {}
  );
  const [expandAllRoutes, setExpandAllRoutes] = useState<boolean>(false);
  const [nodeAgentsMap, setNodeAgentsMap] = useState<
    Record<string, IAgentDoctorItem[]>
  >({});
  const [showCustomSpawn, setShowCustomSpawn] = useState<boolean>(false);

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

  const showTransientNotice = useCallback((msg: string) => {
    setNoticeMsg(msg);
    window.setTimeout(() => {
      setNoticeMsg(prev => (prev === msg ? null : prev));
    }, 3200);
  }, []);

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
      return routeMatchesSearch(route, search);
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
          node.cluster.toLowerCase().includes(q) ||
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

  // Auto-collapse route lists in overview when managing > 8 nodes to keep scrolling snappy.
  const isLargeFleet = topologyNodes.length > 8;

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
    [
      serverSettings,
      actions,
      showTransientNotice,
      trans,
      refreshAll,
      setErrorMsg
    ]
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
      refreshAll,
      setErrorMsg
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
      inspectData,
      setErrorMsg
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
    [
      serverSettings,
      selectedNodeId,
      showTransientNotice,
      trans,
      refreshAll,
      setErrorMsg
    ]
  );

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

      {/* Compact Mini Radar (capped scale) or High-Density Fleet Strip (>6 nodes) */}
      <TopologyMiniRadar
        nodes={topologyNodes}
        clusters={clusters}
        selectedNodeId={selectedNodeId}
        onSelectNode={setSelectedNodeId}
        onOpenFullMap={
          actions.openFullCanvas
            ? focusId => void actions.openFullCanvas?.(focusId)
            : undefined
        }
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
          <button
            type="button"
            className={`jp-OrbitTopo-densityBtn ${expandAllRoutes ? 'is-active' : ''}`}
            onClick={() => {
              setExpandAllRoutes(prev => !prev);
              setExpandedRoutes({});
            }}
            title={
              expandAllRoutes
                ? trans.__('Switch all items back to compact tree rows')
                : trans.__('Expand all terminal cards')
            }
          >
            {expandAllRoutes ? trans.__('Compact') : trans.__('Expand')}
          </button>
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
            <button
              type="button"
              className={`jp-OrbitTopo-densityBtn ${expandAllRoutes ? 'is-active' : ''}`}
              onClick={() => {
                setExpandAllRoutes(prev => !prev);
                setExpandedRoutes({});
              }}
              title={
                expandAllRoutes
                  ? trans.__('Switch all items back to compact tree rows')
                  : trans.__('Expand all terminal cards')
              }
            >
              {expandAllRoutes ? trans.__('Compact') : trans.__('Expand')}
            </button>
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
            const defaultCollapsed =
              isLargeFleet &&
              !isDrilled &&
              !node.routes.some(r => r.readiness === 'waiting');
            const isCollapsed = isDrilled
              ? false
              : (collapsedNodes[node.id] ?? defaultCollapsed);
            const nodeRoutes = isDrilled
              ? node.routes
              : node.routes.filter(filterRoute);
            const canSpawn = node.kind === 'local' || node.kind === 'remote';
            const isSpawning = spawningNode === node.id;
            const agentCount = node.routes.filter(r => r.isAgent).length;
            const termCount = node.routes.length;
            const transportClass = getTransportClass(node);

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
                            [node.id]: !(prev[node.id] ?? defaultCollapsed)
                          }));
                        }
                      }}
                      title={node.name}
                    >
                      {!isDrilled && (
                        <span
                          className={`jp-OrbitTopo-chevron ${isCollapsed ? '' : 'is-open'}`}
                          aria-hidden="true"
                        >
                          <svg
                            viewBox="0 0 12 12"
                            width="11"
                            height="11"
                            fill="none"
                          >
                            <path
                              d="M4.2 2.7L7.8 6L4.2 9.3"
                              stroke="currentColor"
                              strokeWidth="1.55"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            />
                          </svg>
                        </span>
                      )}
                      <span
                        className={`jp-OrbitTopo-dot ${node.online ? 'is-online' : 'is-offline'}`}
                      />
                      <span className="jp-OrbitTopo-nodeName">{node.name}</span>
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
                      {agentCount > 0 && (
                        <span className="jp-OrbitTopo-liveHarnessIcons">
                          {Array.from(
                            new Set(
                              node.routes
                                .filter(r => r.isAgent)
                                .map(r =>
                                  resolveProgramIconKind({
                                    agentKind: r.agentKind,
                                    foregroundProcess: r.foregroundProcess
                                  })
                                )
                            )
                          )
                            .slice(0, 4)
                            .map(kind => (
                              <ProgramIconCapsule
                                key={kind}
                                kind={kind}
                                size="xs"
                              />
                            ))}
                        </span>
                      )}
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

                {isDrilled && (
                  <NodeHarnessesStrip
                    node={node}
                    serverSettings={serverSettings}
                    trans={trans}
                    disabled={isSpawning}
                    onLaunchAgent={agentCmd =>
                      void handleCreateTerminalOnNode(node.id, {
                        cwd: newTermCwd,
                        command: agentCmd,
                        alias: newTermAlias || undefined
                      })
                    }
                    onOpenHarnessSetup={actions.openHarnessSetup}
                    onLoaded={agents =>
                      setNodeAgentsMap(prev => ({ ...prev, [node.id]: agents }))
                    }
                  />
                )}

                {/* Child-node Drill-Down: Compact 1-Click Agent Launchers (Custom fields collapsed by default) */}
                {isDrilled && canSpawn && node.online && (
                  <div className="jp-OrbitTopo-spawnPanel is-compact">
                    <div className="jp-OrbitTopo-spawnHead">
                      <span>{trans.__('Quick Launch')}</span>
                      <button
                        type="button"
                        className={`jp-OrbitTopo-harnessCfgBtn ${showCustomSpawn ? 'is-accent' : ''}`}
                        onClick={() => setShowCustomSpawn(v => !v)}
                        title={trans.__(
                          'Specify custom working directory, initial command, or alias'
                        )}
                      >
                        {showCustomSpawn
                          ? trans.__('Hide Custom')
                          : trans.__('Custom…')}
                      </button>
                    </div>

                    <QuickLaunchHarnessButtons
                      nodeName={node.name}
                      serverSettings={serverSettings}
                      disabled={isSpawning}
                      installedAgents={nodeAgentsMap[node.id]}
                      trans={trans}
                      onLaunch={agentCmd =>
                        void handleCreateTerminalOnNode(node.id, {
                          cwd: newTermCwd,
                          command: agentCmd,
                          alias: newTermAlias || undefined
                        })
                      }
                    />

                    {showCustomSpawn && (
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
                    )}
                  </div>
                )}

                {!isCollapsed && (
                  <div className="jp-OrbitTopo-routesList is-tree" role="group">
                    {nodeRoutes.length === 0 ? (
                      <div className="jp-OrbitTopo-treeLeaf is-empty">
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
                      </div>
                    ) : (
                      nodeRoutes.map(route => {
                        const isRouteExpanded =
                          expandedRoutes[route.address] ?? expandAllRoutes;
                        return (
                          <div
                            key={route.address}
                            className={`jp-OrbitTopo-treeLeaf ${
                              isRouteExpanded ? 'is-expanded' : ''
                            }`}
                          >
                            <RouteItemCard
                              route={route}
                              trans={trans}
                              busyRoute={busyRoute}
                              inspectData={inspectData}
                              expanded={isRouteExpanded}
                              onToggleExpand={() =>
                                setExpandedRoutes(prev => ({
                                  ...prev,
                                  [route.address]: !(
                                    prev[route.address] ?? expandAllRoutes
                                  )
                                }))
                              }
                              onOpenTerminal={actions.openTerminal}
                              onAction={(r, act) =>
                                void handleRouteAction(r, act)
                              }
                              onClearInspect={() => setInspectData(null)}
                            />
                          </div>
                        );
                      })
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
                      {trans.__('Disconnect')}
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
            title={trans.__(
              'Open full-screen Agent Studio (Accounts, Proxy, Base URL & Harnesses)'
            )}
            onClick={() =>
              void actions.openHarnessSetup?.(
                selectedNodeId ?? undefined,
                'harnesses'
              )
            }
          >
            <HarnessKeyGlyph />
            <span>{trans.__('Studio')}</span>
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
