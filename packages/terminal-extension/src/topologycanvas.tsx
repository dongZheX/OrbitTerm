// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import type { ServerConnection } from '@jupyterlab/services';
import type { ITranslator, TranslationBundle } from '@jupyterlab/translation';
import { nullTranslator } from '@jupyterlab/translation';
import { ReactWidget, refreshIcon } from '@jupyterlab/ui-components';
import type { Message } from '@lumino/messaging';
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState
} from 'react';
import type {
  IAgentDoctorItem,
  IAgentDoctorResponse,
  ILaunchProfile,
  IProxyInspectResponse,
  IRouterAgentRoute
} from './agentapi';
import {
  closeJupyterTerminal,
  connectJupyterNode,
  createJupyterTerminal,
  deleteLaunchProfileApi,
  deleteRemoteNode,
  deleteRouterPeer,
  fetchAgentDoctor,
  fetchAgentProxy,
  fetchLaunchProfiles,
  fetchSharedResources,
  launchProfileOnNodeApi,
  operateRouterRoute,
  saveLaunchProfileApi
} from './agentapi';
import { ProgramIconCapsule, resolveProgramIconKind } from './programicons';
import type {
  IInspectSnapshot,
  ITopologyActions,
  ITopologyClusterGroup,
  ITopologyNodeItem,
  TopologyFilter
} from './topologyshared';
import {
  formatTransportBadge,
  getGpuPercent,
  getMemPercent,
  getTransportClass,
  HarnessKeyGlyph,
  NodeHarnessesStrip,
  nodeMatchesSearch,
  orbitTopologyIcon,
  readinessClass,
  RouteItemCard,
  TelemetryBar,
  useTopologyData
} from './topologyshared';

type CanvasMode = 'mesh' | 'clusters' | 'fleet';
type FleetSort = 'priority' | 'gpu' | 'cpu' | 'latency' | 'name';
type InspectorTab = 'launch' | 'sessions' | 'node';

const LAUNCH_HARNESS_OPTIONS = [
  'claude',
  'codex',
  'agy',
  'gemini',
  'opencode',
  'cursor',
  'aider',
  'copilot',
  'shell'
] as const;

interface IPoint {
  x: number;
  y: number;
}

const WORLD_CENTER = 2000;
const WORLD_SIZE = 4000;
const CARD_W = 296;
const CARD_H = 198;

function computeMeshPositions(
  nodes: ITopologyNodeItem[],
  overrides: Record<string, IPoint>
): Map<string, IPoint> {
  const result = new Map<string, IPoint>();
  const local = nodes.find(n => n.kind === 'local');
  const satellites = nodes
    .filter(n => n.kind !== 'local')
    .slice()
    .sort((a, b) => {
      if (a.cluster !== b.cluster) {
        return a.cluster.localeCompare(b.cluster);
      }
      return a.name.localeCompare(b.name);
    });

  if (satellites.length === 0) {
    if (local) {
      result.set(
        local.id,
        overrides[local.id] ?? { x: WORLD_CENTER, y: WORLD_CENTER }
      );
    }
    return result;
  }

  // Balanced horizontal Hub -> Satellites layout for small fleets (1-4 remote nodes)
  if (satellites.length <= 4) {
    const hubPos = { x: WORLD_CENTER - 255, y: WORLD_CENTER };
    if (local) {
      result.set(local.id, overrides[local.id] ?? hubPos);
    }
    const pitchY = 228;
    const totalH = (satellites.length - 1) * pitchY;
    satellites.forEach((sat, idx) => {
      result.set(
        sat.id,
        overrides[sat.id] ?? {
          x: WORLD_CENTER + 255,
          y: WORLD_CENTER - totalH / 2 + idx * pitchY
        }
      );
    });
    return result;
  }

  // Concentric radial rings around Hub for medium-to-large fleets (zero overlap guaranteed)
  if (local) {
    result.set(
      local.id,
      overrides[local.id] ?? { x: WORLD_CENTER, y: WORLD_CENTER }
    );
  }
  let idx = 0;
  let ring = 0;
  while (idx < satellites.length) {
    const radius = 400 + ring * 315;
    const capacity = Math.max(6, Math.floor((2 * Math.PI * radius) / 332));
    const slice = satellites.slice(idx, idx + capacity);
    const angleOffset = ring % 2 === 1 ? Math.PI / slice.length : -Math.PI / 2;
    slice.forEach((sat, i) => {
      const angle = angleOffset + (i / slice.length) * Math.PI * 2;
      result.set(
        sat.id,
        overrides[sat.id] ?? {
          x: Math.round(WORLD_CENTER + Math.cos(angle) * radius),
          y: Math.round(WORLD_CENTER + Math.sin(angle) * radius)
        }
      );
    });
    idx += slice.length;
    ring += 1;
  }

  return result;
}

function getNodeStatusPriority(node: ITopologyNodeItem): number {
  if (!node.online) {
    return 1;
  }
  if (node.routes.some(r => r.readiness === 'waiting')) {
    return 0;
  }
  if (node.routes.some(r => r.isAgent)) {
    return 2;
  }
  if (node.kind === 'local') {
    return 3;
  }
  return 4;
}

interface ITopologyCanvasPanelProps {
  serverSettings: ServerConnection.ISettings;
  actions: ITopologyActions;
  trans: TranslationBundle;
  isVisibleRef: React.MutableRefObject<boolean>;
  refreshToken: number;
  focusNodeId: string | null;
  focusNonce: number;
}

function TopologyCanvasPanel(
  props: ITopologyCanvasPanelProps
): React.ReactElement {
  const {
    serverSettings,
    actions,
    trans,
    isVisibleRef,
    refreshToken,
    focusNodeId,
    focusNonce
  } = props;

  const {
    nodes,
    clusters,
    summary,
    loading,
    errorMsg,
    setErrorMsg,
    refreshAll
  } = useTopologyData(serverSettings, trans, isVisibleRef, refreshToken, 4000);

  const [mode, setMode] = useState<CanvasMode>('mesh');
  const [userChoseMode, setUserChoseMode] = useState<boolean>(false);
  const [activeClusterId, setActiveClusterId] = useState<string | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [filter, setFilter] = useState<TopologyFilter>('all');
  const [fleetSort, setFleetSort] = useState<FleetSort>('priority');
  const [search, setSearch] = useState<string>('');
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);

  // Connect popover form
  const [showConnect, setShowConnect] = useState<boolean>(false);
  const [connectUrl, setConnectUrl] = useState<string>('');
  const [connectId, setConnectId] = useState<string>('');
  const [connectToken, setConnectToken] = useState<string>('');
  const [connecting, setConnecting] = useState<boolean>(false);

  // Inspector spawn, launch profiles & host intel state
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('launch');
  const [launchProfiles, setLaunchProfiles] = useState<ILaunchProfile[]>([]);
  const [globalProxies, setGlobalProxies] = useState<
    Array<{ id: string; name: string; displayUrl: string }>
  >([]);
  const [nodeDoctorMap, setNodeDoctorMap] = useState<
    Record<string, IAgentDoctorResponse>
  >({});
  const [nodeProxyMap, setNodeProxyMap] = useState<
    Record<string, IProxyInspectResponse>
  >({});
  const fetchedIntelRef = useRef<Set<string>>(new Set());

  const [showProfileEditor, setShowProfileEditor] = useState<boolean>(false);
  const [editProfId, setEditProfId] = useState<string>('');
  const [editProfName, setEditProfName] = useState<string>('');
  const [editProfHarness, setEditProfHarness] = useState<string>('claude');
  const [editProfCmd, setEditProfCmd] = useState<string>('');
  const [editProfCwd, setEditProfCwd] = useState<string>('');
  const [editProfAlias, setEditProfAlias] = useState<string>('');
  const [editProfProxyMode, setEditProfProxyMode] = useState<
    'inherit' | 'direct' | 'custom'
  >('inherit');
  const [editProfProxyPresetId, setEditProfProxyPresetId] =
    useState<string>('');
  const [editProfProxyUrl, setEditProfProxyUrl] = useState<string>('');
  const [editProfEnvText, setEditProfEnvText] = useState<string>('');
  const [savingProfile, setSavingProfile] = useState<boolean>(false);

  const [spawningNode, setSpawningNode] = useState<string | null>(null);
  const [busyRoute, setBusyRoute] = useState<string | null>(null);
  const [inspectData, setInspectData] = useState<IInspectSnapshot | null>(null);

  // Mesh pan/zoom/drag state
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [zoom, setZoom] = useState<number>(1);
  const [pan, setPan] = useState<IPoint>({ x: 0, y: 0 });
  const [isPanning, setIsPanning] = useState<boolean>(false);
  const [nodeOverrides, setNodeOverrides] = useState<Record<string, IPoint>>(
    {}
  );
  const panDragRef = useRef<{
    startX: number;
    startY: number;
    origPanX: number;
    origPanY: number;
  } | null>(null);
  const nodeDragRef = useRef<{
    nodeId: string;
    startClientX: number;
    startClientY: number;
    origX: number;
    origY: number;
    moved: boolean;
  } | null>(null);
  const initialFitDoneRef = useRef<boolean>(false);

  // Automatically default to Clusters mode when opening a very large fleet (> 24 nodes)
  useEffect(() => {
    if (!userChoseMode && nodes.length > 24 && mode === 'mesh') {
      setMode('clusters');
    }
  }, [nodes.length, userChoseMode, mode]);

  // Apply external focus request when opened from sidebar
  useEffect(() => {
    if (focusNodeId) {
      setSelectedNodeId(focusNodeId);
    }
  }, [focusNodeId, focusNonce]);

  // Load saved reusable launch profiles & global proxy pool once
  useEffect(() => {
    void fetchLaunchProfiles(serverSettings)
      .then(profs => setLaunchProfiles(profs))
      .catch(() => {
        // Ignore if server not yet ready
      });
    void fetchSharedResources(serverSettings)
      .then(snap => {
        if (snap.ok) {
          setGlobalProxies(snap.proxies);
        }
      })
      .catch(() => {
        // Ignore if server not yet ready
      });
  }, [serverSettings, refreshToken]);

  // Auto-load lightweight harness + proxy intel for online mesh nodes (up to 12)
  useEffect(() => {
    const inspectable = nodes
      .filter(n => n.kind === 'local' || (n.kind === 'remote' && n.online))
      .slice(0, 12);
    for (const node of inspectable) {
      if (fetchedIntelRef.current.has(node.id)) {
        continue;
      }
      fetchedIntelRef.current.add(node.id);
      void fetchAgentDoctor(serverSettings, node.id, false, false)
        .then(res => {
          if (res.ok) {
            setNodeDoctorMap(prev => ({ ...prev, [node.id]: res }));
          }
        })
        .catch(() => {
          // Best-effort enrichment
        });
      void fetchAgentProxy(serverSettings, node.id)
        .then(res => {
          if (res.ok) {
            setNodeProxyMap(prev => ({ ...prev, [node.id]: res }));
          }
        })
        .catch(() => {
          // Best-effort enrichment
        });
    }
  }, [nodes, serverSettings]);

  const showTransientNotice = useCallback((msg: string) => {
    setNoticeMsg(msg);
    window.setTimeout(() => {
      setNoticeMsg(prev => (prev === msg ? null : prev));
    }, 3200);
  }, []);

  const parseEnvLines = useCallback((raw: string): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) {
        continue;
      }
      const eq = trimmed.indexOf('=');
      if (eq > 0) {
        const k = trimmed.slice(0, eq).trim();
        const v = trimmed.slice(eq + 1).trim();
        if (/^[a-z_]\w*$/i.test(k)) {
          out[k] = v;
        }
      }
    }
    return out;
  }, []);

  const loadProfileIntoEditor = useCallback((prof: ILaunchProfile | null) => {
    if (!prof) {
      setEditProfId('');
      setEditProfName('');
      setEditProfHarness('claude');
      setEditProfCmd('claude');
      setEditProfCwd('');
      setEditProfAlias('');
      setEditProfProxyMode('inherit');
      setEditProfProxyPresetId('');
      setEditProfProxyUrl('');
      setEditProfEnvText('');
      setShowProfileEditor(true);
      return;
    }
    setEditProfId(prof.builtin ? '' : prof.id);
    setEditProfName(prof.builtin ? `${prof.name} (Custom)` : prof.name);
    setEditProfHarness(prof.harness || 'shell');
    setEditProfCmd(prof.command || '');
    setEditProfCwd(prof.cwd || '');
    setEditProfAlias(prof.alias || '');
    setEditProfProxyMode(prof.proxyMode || 'inherit');
    setEditProfProxyPresetId(prof.proxyPresetId || '');
    setEditProfProxyUrl(prof.proxyUrl || '');
    setEditProfEnvText(
      Object.entries(prof.env || {})
        .map(([k, v]) => `${k}=${v}`)
        .join('\n')
    );
    setShowProfileEditor(true);
  }, []);

  const handleSaveLaunchProfile = useCallback(async () => {
    const pname = editProfName.trim();
    if (!pname) {
      setErrorMsg(trans.__('Enter a name for this launch profile first.'));
      return;
    }
    setSavingProfile(true);
    try {
      const res = await saveLaunchProfileApi(serverSettings, {
        id: editProfId || undefined,
        name: pname,
        harness: editProfHarness,
        command: editProfCmd.trim(),
        cwd: editProfCwd.trim(),
        alias: editProfAlias.trim(),
        proxyMode: editProfProxyMode,
        proxyPresetId:
          editProfProxyMode === 'custom' ? editProfProxyPresetId : '',
        proxyUrl:
          editProfProxyMode === 'custom' && !editProfProxyPresetId
            ? editProfProxyUrl.trim()
            : '',
        env: parseEnvLines(editProfEnvText)
      });
      if (!res.ok) {
        throw new Error(trans.__('Failed to save launch profile'));
      }
      setLaunchProfiles(res.profiles);
      setShowProfileEditor(false);
      setErrorMsg(null);
      showTransientNotice(
        trans.__('Saved launch profile "%1" for reuse across all hosts.', pname)
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingProfile(false);
    }
  }, [
    editProfAlias,
    editProfCmd,
    editProfCwd,
    editProfEnvText,
    editProfHarness,
    editProfId,
    editProfName,
    editProfProxyMode,
    editProfProxyPresetId,
    editProfProxyUrl,
    parseEnvLines,
    serverSettings,
    setErrorMsg,
    showTransientNotice,
    trans
  ]);

  const handleDeleteLaunchProfile = useCallback(
    async (pid: string) => {
      try {
        const res = await deleteLaunchProfileApi(serverSettings, pid);
        setLaunchProfiles(res.profiles);
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    },
    [serverSettings, setErrorMsg]
  );

  const handleRunLaunchProfile = useCallback(
    async (nodeId: string, profile: Partial<ILaunchProfile>) => {
      setSpawningNode(nodeId);
      setErrorMsg(null);
      try {
        const res = await launchProfileOnNodeApi(serverSettings, {
          node: nodeId,
          id: profile.id,
          profile: profile.id ? undefined : profile
        });
        if (!res.ok || !res.terminal) {
          throw new Error(res.error || trans.__('Failed to launch profile'));
        }
        actions.openTerminal(res.terminal);
        showTransientNotice(
          trans.__(
            'Launched "%1" on %2 → %3',
            profile.name || profile.command || 'shell',
            nodeId,
            res.terminal
          )
        );
        void refreshAll(true);
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        setSpawningNode(null);
      }
    },
    [actions, refreshAll, serverSettings, setErrorMsg, showTransientNotice, trans]
  );

  const nodePassesFilter = useCallback(
    (node: ITopologyNodeItem): boolean => {
      if (activeClusterId && node.kind !== 'local') {
        if (node.cluster !== activeClusterId) {
          return false;
        }
      }
      if (filter === 'remote' && node.kind === 'local') {
        return false;
      }
      if (filter === 'offline' && node.online) {
        return false;
      }
      if (filter === 'agents' && !node.routes.some(r => r.isAgent)) {
        return false;
      }
      if (filter === 'ready' && !node.routes.some(r => r.ready)) {
        return false;
      }
      if (
        filter === 'waiting' &&
        !node.routes.some(r => r.readiness === 'waiting')
      ) {
        return false;
      }
      if (filter === 'gpu' && getGpuPercent(node.stats) === null) {
        return false;
      }
      return true;
    },
    [activeClusterId, filter]
  );

  // Nodes displayed on Mesh (keep Local Hub as topology root when filtering)
  const meshNodes = useMemo(() => {
    const filtered = nodes.filter(
      n => n.kind === 'local' || nodePassesFilter(n)
    );
    return filtered;
  }, [nodes, nodePassesFilter]);

  const meshPositions = useMemo(
    () => computeMeshPositions(meshNodes, nodeOverrides),
    [meshNodes, nodeOverrides]
  );

  const searchTrimmed = search.trim();
  const matchedNodeIds = useMemo(() => {
    if (!searchTrimmed) {
      return null;
    }
    const set = new Set<string>();
    for (const n of meshNodes) {
      if (nodeMatchesSearch(n, searchTrimmed)) {
        set.add(n.id);
      }
    }
    return set;
  }, [meshNodes, searchTrimmed]);

  const fleetNodes = useMemo(() => {
    const list = nodes.filter(
      n => nodePassesFilter(n) && nodeMatchesSearch(n, searchTrimmed)
    );
    return list.slice().sort((a, b) => {
      switch (fleetSort) {
        case 'gpu':
          return (
            (getGpuPercent(b.stats) ?? -1) - (getGpuPercent(a.stats) ?? -1)
          );
        case 'cpu':
          return (b.stats?.cpuPercent ?? -1) - (a.stats?.cpuPercent ?? -1);
        case 'latency':
          return (b.latencyMs || 0) - (a.latencyMs || 0);
        case 'name':
          return a.name.localeCompare(b.name);
        case 'priority': {
          const pa = getNodeStatusPriority(a);
          const pb = getNodeStatusPriority(b);
          if (pa !== pb) {
            return pa - pb;
          }
          return a.name.localeCompare(b.name);
        }
      }
    });
  }, [nodes, nodePassesFilter, searchTrimmed, fleetSort]);

  const visibleClusters = useMemo<ITopologyClusterGroup[]>(() => {
    if (!searchTrimmed && filter === 'all') {
      return clusters;
    }
    return clusters.filter(cl =>
      cl.nodes.some(
        n => nodePassesFilter(n) && nodeMatchesSearch(n, searchTrimmed)
      )
    );
  }, [clusters, nodePassesFilter, searchTrimmed, filter]);

  const selectedNode = useMemo(
    () =>
      selectedNodeId
        ? (nodes.find(n => n.id === selectedNodeId) ?? null)
        : null,
    [nodes, selectedNodeId]
  );

  const fitView = useCallback(
    (targetIds?: Set<string> | null) => {
      const stage = stageRef.current;
      if (!stage) {
        return;
      }
      const rect = stage.getBoundingClientRect();
      if (rect.width < 40 || rect.height < 40) {
        return;
      }
      const pts: IPoint[] = [];
      for (const n of meshNodes) {
        if (targetIds && targetIds.size > 0 && !targetIds.has(n.id)) {
          continue;
        }
        const p = meshPositions.get(n.id);
        if (p) {
          pts.push(p);
        }
      }
      if (pts.length === 0) {
        return;
      }
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (const p of pts) {
        minX = Math.min(minX, p.x - CARD_W / 2);
        maxX = Math.max(maxX, p.x + CARD_W / 2);
        minY = Math.min(minY, p.y - CARD_H / 2);
        maxY = Math.max(maxY, p.y + CARD_H / 2);
      }
      const boxW = Math.max(120, maxX - minX);
      const boxH = Math.max(100, maxY - minY);
      const pad = 96;
      const scaleX = (rect.width - pad) / boxW;
      const scaleY = (rect.height - pad) / boxH;
      // Cap default auto-fit zoom at 1.0 so small topologies render at crisp 1:1 scale
      const nextZoom = Math.max(0.18, Math.min(1.0, Math.min(scaleX, scaleY)));
      const centerX = (minX + maxX) / 2;
      const centerY = (minY + maxY) / 2;
      setZoom(nextZoom);
      setPan({
        x: Math.round(rect.width / 2 - centerX * nextZoom),
        y: Math.round(rect.height / 2 - centerY * nextZoom)
      });
    },
    [meshNodes, meshPositions]
  );

  // Fit on initial load and when switching back to Mesh or drilling into a cluster
  useEffect(() => {
    if (mode !== 'mesh' || meshNodes.length === 0) {
      return;
    }
    if (!initialFitDoneRef.current) {
      const raf = window.requestAnimationFrame(() => {
        fitView();
        initialFitDoneRef.current = true;
      });
      return () => window.cancelAnimationFrame(raf);
    }
    return undefined;
  }, [mode, meshNodes.length, fitView]);

  useEffect(() => {
    if (mode === 'mesh') {
      const raf = window.requestAnimationFrame(() => {
        fitView();
      });
      return () => window.cancelAnimationFrame(raf);
    }
    return undefined;
  }, [activeClusterId, mode, fitView]);

  // Re-center the visible Mesh graph whenever the right Inspector Drawer opens or closes
  const hasInspector = Boolean(selectedNode);
  useEffect(() => {
    if (mode !== 'mesh' || !initialFitDoneRef.current) {
      return;
    }
    const raf = window.requestAnimationFrame(() => {
      fitView();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [hasInspector, mode, fitView]);

  const zoomBy = useCallback(
    (factor: number, clientX?: number, clientY?: number) => {
      const stage = stageRef.current;
      if (!stage) {
        return;
      }
      const rect = stage.getBoundingClientRect();
      const pivotX =
        clientX !== undefined ? clientX - rect.left : rect.width / 2;
      const pivotY =
        clientY !== undefined ? clientY - rect.top : rect.height / 2;
      setZoom(prevZoom => {
        const nextZoom = Math.max(0.15, Math.min(1.85, prevZoom * factor));
        const ratio = nextZoom / prevZoom;
        setPan(prevPan => ({
          x: pivotX - (pivotX - prevPan.x) * ratio,
          y: pivotY - (pivotY - prevPan.y) * ratio
        }));
        return nextZoom;
      });
    },
    []
  );

  const handleStageWheel = useCallback(
    (e: React.WheelEvent<HTMLDivElement>) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.12 : 0.89;
      zoomBy(factor, e.clientX, e.clientY);
    },
    [zoomBy]
  );

  const handleStagePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) {
        return;
      }
      const target = e.target as HTMLElement | null;
      if (
        target &&
        target.closest('.jp-OrbitCanvas-node, .jp-OrbitCanvas-hud')
      ) {
        return;
      }
      e.currentTarget.setPointerCapture(e.pointerId);
      setIsPanning(true);
      panDragRef.current = {
        startX: e.clientX,
        startY: e.clientY,
        origPanX: pan.x,
        origPanY: pan.y
      };
    },
    [pan]
  );

  const handleStagePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const nodeDrag = nodeDragRef.current;
      if (nodeDrag) {
        const dx = e.clientX - nodeDrag.startClientX;
        const dy = e.clientY - nodeDrag.startClientY;
        if (Math.hypot(dx, dy) > 4) {
          nodeDrag.moved = true;
        }
        if (nodeDrag.moved) {
          setNodeOverrides(prev => ({
            ...prev,
            [nodeDrag.nodeId]: {
              x: Math.round(nodeDrag.origX + dx / zoom),
              y: Math.round(nodeDrag.origY + dy / zoom)
            }
          }));
        }
        return;
      }
      const panDrag = panDragRef.current;
      if (panDrag) {
        setPan({
          x: panDrag.origPanX + (e.clientX - panDrag.startX),
          y: panDrag.origPanY + (e.clientY - panDrag.startY)
        });
      }
    },
    [zoom]
  );

  const handleStagePointerUp = useCallback(() => {
    const nodeDrag = nodeDragRef.current;
    if (nodeDrag && !nodeDrag.moved) {
      setSelectedNodeId(nodeDrag.nodeId);
    }
    nodeDragRef.current = null;
    panDragRef.current = null;
    setIsPanning(false);
  }, []);

  const handleNodePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>, nodeId: string) => {
      if (e.button !== 0) {
        return;
      }
      const target = e.target as HTMLElement | null;
      if (target && target.closest('button')) {
        return;
      }
      e.stopPropagation();
      const pos = meshPositions.get(nodeId);
      if (!pos) {
        return;
      }
      stageRef.current?.setPointerCapture(e.pointerId);
      nodeDragRef.current = {
        nodeId,
        startClientX: e.clientX,
        startClientY: e.clientY,
        origX: pos.x,
        origY: pos.y,
        moved: false
      };
    },
    [meshPositions]
  );

  // Actions: Spawn / Connect / Route Ops / Disconnect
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
          setShowConnect(false);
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
          setInspectData({ address: route.address, loading: true, tail: [] });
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

  // Minimap geometry calculation
  const minimapModel = useMemo(() => {
    const pts: Array<{ node: ITopologyNodeItem; x: number; y: number }> = [];
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const n of meshNodes) {
      const p = meshPositions.get(n.id);
      if (!p) {
        continue;
      }
      pts.push({ node: n, x: p.x, y: p.y });
      minX = Math.min(minX, p.x - CARD_W / 2);
      maxX = Math.max(maxX, p.x + CARD_W / 2);
      minY = Math.min(minY, p.y - CARD_H / 2);
      maxY = Math.max(maxY, p.y + CARD_H / 2);
    }
    if (pts.length === 0) {
      return null;
    }
    const pad = 140;
    minX -= pad;
    maxX += pad;
    minY -= pad;
    maxY += pad;
    const spanX = Math.max(300, maxX - minX);
    const spanY = Math.max(200, maxY - minY);
    const mapW = 156;
    const mapH = 104;
    const scale = Math.min(mapW / spanX, mapH / spanY);
    const offsetX = (mapW - spanX * scale) / 2;
    const offsetY = (mapH - spanY * scale) / 2;
    const toMap = (wx: number, wy: number) => ({
      x: offsetX + (wx - minX) * scale,
      y: offsetY + (wy - minY) * scale
    });
    const stageW = stageRef.current?.clientWidth ?? 900;
    const stageH = stageRef.current?.clientHeight ?? 600;
    const vpTopLeft = toMap(-pan.x / zoom, -pan.y / zoom);
    const vpBotRight = toMap((stageW - pan.x) / zoom, (stageH - pan.y) / zoom);
    return {
      mapW,
      mapH,
      minX,
      minY,
      scale,
      offsetX,
      offsetY,
      pts: pts.map(item => ({
        node: item.node,
        ...toMap(item.x, item.y)
      })),
      vp: {
        x: Math.max(0, Math.min(mapW, vpTopLeft.x)),
        y: Math.max(0, Math.min(mapH, vpTopLeft.y)),
        w: Math.max(
          10,
          Math.min(mapW, vpBotRight.x) - Math.max(0, vpTopLeft.x)
        ),
        h: Math.max(8, Math.min(mapH, vpBotRight.y) - Math.max(0, vpTopLeft.y))
      }
    };
  }, [meshNodes, meshPositions, pan, zoom]);

  const handleMinimapClick = useCallback(
    (e: React.MouseEvent<SVGSVGElement>) => {
      if (!minimapModel || !stageRef.current) {
        return;
      }
      const rect = e.currentTarget.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const wx =
        (mx - minimapModel.offsetX) / minimapModel.scale + minimapModel.minX;
      const wy =
        (my - minimapModel.offsetY) / minimapModel.scale + minimapModel.minY;
      const stageRect = stageRef.current.getBoundingClientRect();
      setPan({
        x: Math.round(stageRect.width / 2 - wx * zoom),
        y: Math.round(stageRect.height / 2 - wy * zoom)
      });
    },
    [minimapModel, zoom]
  );

  const hubPos = meshPositions.get('local') ?? {
    x: WORLD_CENTER,
    y: WORLD_CENTER
  };

  return (
    <div className="jp-OrbitCanvas">
      {/* Top Toolbar */}
      <div className="jp-OrbitCanvas-toolbar">
        <div className="jp-OrbitCanvas-brand">
          <orbitTopologyIcon.react
            tag="span"
            className="jp-OrbitCanvas-brandIcon"
          />
          <span className="jp-OrbitCanvas-title">
            {trans.__('OrbitSwitch Topology')}
          </span>
          <div className="jp-OrbitCanvas-kpis">
            <span className="jp-OrbitCanvas-kpi">
              <span className="jp-OrbitTopo-dot is-online" />
              {trans.__(
                '%1/%2 online',
                summary.onlineNodes,
                summary.totalNodes
              )}
            </span>
            <span className="jp-OrbitCanvas-kpi">
              {trans.__('%1 Agents', summary.totalAgents)}
            </span>
            <span className="jp-OrbitCanvas-kpi">
              {trans.__('%1 Terminals', summary.totalTerms)}
            </span>
            {summary.waitingCount > 0 && (
              <span className="jp-OrbitCanvas-kpi is-warn">
                {trans.__('%1 Waiting', summary.waitingCount)}
              </span>
            )}
            {summary.avgGpuPct !== null && (
              <span className="jp-OrbitCanvas-kpi is-gpu">
                {trans.__('Avg GPU %1%', summary.avgGpuPct)}
              </span>
            )}
          </div>
        </div>

        <div className="jp-OrbitCanvas-toolbarRight">
          <div className="jp-OrbitCanvas-modeTabs" role="tablist">
            {(
              [
                ['mesh', trans.__('Mesh')],
                ['clusters', trans.__('Clusters (%1)', clusters.length)],
                ['fleet', trans.__('Fleet (%1)', nodes.length)]
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={mode === key}
                className={`jp-OrbitCanvas-modeTab ${mode === key ? 'is-active' : ''}`}
                onClick={() => {
                  setUserChoseMode(true);
                  setMode(key);
                }}
              >
                {label}
              </button>
            ))}
          </div>

          {actions.openHarnessSetup && (
            <button
              type="button"
              className="jp-OrbitTopo-topBtn is-studio"
              title={trans.__(
                'Open full-screen Agent Studio (Accounts, Proxy, Base URL & Harnesses)'
              )}
              onClick={() =>
                void actions.openHarnessSetup?.(
                  selectedNodeId ?? 'local',
                  'harnesses'
                )
              }
            >
              <HarnessKeyGlyph />
              <span>{trans.__('Agent Studio')}</span>
            </button>
          )}
          <button
            type="button"
            className={`jp-OrbitTopo-topBtn ${showConnect ? 'is-active' : ''}`}
            onClick={() => setShowConnect(v => !v)}
          >
            {trans.__('+ Connect Node')}
          </button>
          <button
            type="button"
            className="jp-OrbitTopo-iconBtn"
            onClick={() => {
              fetchedIntelRef.current.clear();
              void refreshAll(false);
            }}
            title={trans.__('Refresh topology & host intel')}
          >
            <refreshIcon.react tag="span" className="jp-OrbitTopo-svgIcon" />
          </button>
        </div>
      </div>

      {/* Sub-bar: Search, Filter Pills, Cluster Breadcrumb & Fleet Sort */}
      <div className="jp-OrbitCanvas-subbar">
        {activeClusterId && (
          <div className="jp-OrbitCanvas-crumb">
            <button
              type="button"
              className="jp-OrbitTopo-backBtn"
              onClick={() => setActiveClusterId(null)}
            >
              {trans.__('← All Clusters')}
            </button>
            <span className="jp-OrbitTopo-crumbSep">/</span>
            <span className="jp-OrbitTopo-crumbCur">{activeClusterId}</span>
          </div>
        )}

        <div className="jp-OrbitCanvas-searchWrap">
          <input
            type="search"
            className="jp-OrbitTopo-search jp-OrbitCanvas-search"
            placeholder={trans.__(
              'Search host, cluster, IP, agent, alias, #tag…'
            )}
            value={search}
            onChange={e => setSearch(e.target.value)}
          />
          {mode === 'mesh' && matchedNodeIds && matchedNodeIds.size > 0 && (
            <button
              type="button"
              className="jp-OrbitTopo-miniBtn is-primary"
              onClick={() => fitView(matchedNodeIds)}
            >
              {trans.__('Focus (%1)', matchedNodeIds.size)}
            </button>
          )}
        </div>

        <div className="jp-OrbitTopo-pills">
          {(
            [
              ['all', trans.__('All')],
              ['agents', trans.__('Agents')],
              ['ready', trans.__('Ready')],
              ['waiting', trans.__('Waiting')],
              ['gpu', trans.__('GPU')],
              ['offline', trans.__('Offline')]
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

        {mode === 'fleet' && (
          <label className="jp-OrbitCanvas-sortLabel">
            <span>{trans.__('Sort')}</span>
            <select
              className="jp-OrbitCanvas-select"
              value={fleetSort}
              onChange={e => setFleetSort(e.target.value as FleetSort)}
            >
              <option value="priority">{trans.__('Priority / Health')}</option>
              <option value="gpu">{trans.__('GPU Usage')}</option>
              <option value="cpu">{trans.__('CPU Usage')}</option>
              <option value="latency">{trans.__('Latency')}</option>
              <option value="name">{trans.__('Name')}</option>
            </select>
          </label>
        )}
      </div>

      {/* Inline Quick Connect Drawer */}
      {showConnect && (
        <form
          className="jp-OrbitCanvas-connectBar"
          onSubmit={e => void handleConnectJupyter(e)}
        >
          <input
            type="text"
            className="jp-OrbitTopo-input"
            placeholder={trans.__('http://host:8888/lab?token=...')}
            value={connectUrl}
            onChange={e => setConnectUrl(e.target.value)}
            required
          />
          <input
            type="text"
            className="jp-OrbitTopo-input jp-OrbitCanvas-shortInput"
            placeholder={trans.__('Node ID (optional)')}
            value={connectId}
            onChange={e => setConnectId(e.target.value)}
          />
          <input
            type="password"
            className="jp-OrbitTopo-input jp-OrbitCanvas-shortInput"
            placeholder={trans.__('Token (optional)')}
            value={connectToken}
            onChange={e => setConnectToken(e.target.value)}
          />
          <button
            type="submit"
            className="jp-OrbitTopo-actBtn is-primary"
            disabled={connecting}
          >
            {connecting ? trans.__('Connecting…') : trans.__('Connect')}
          </button>
          <button
            type="button"
            className="jp-OrbitTopo-actBtn"
            onClick={() => setShowConnect(false)}
          >
            {trans.__('Cancel')}
          </button>
        </form>
      )}

      {noticeMsg && <div className="jp-OrbitTopo-notice">{noticeMsg}</div>}
      {errorMsg && <div className="jp-OrbitTopo-errorBanner">{errorMsg}</div>}

      {/* Main Split: Interactive View + Right Node Inspector Drawer */}
      <div className="jp-OrbitCanvas-workspace">
        <div className="jp-OrbitCanvas-main">
          {loading && nodes.length <= 1 ? (
            <div className="jp-OrbitCanvas-empty">
              {trans.__('Discovering OrbitSwitch mesh…')}
            </div>
          ) : mode === 'mesh' ? (
            <div
              ref={stageRef}
              className={`jp-OrbitCanvas-stage ${isPanning ? 'is-panning' : ''}`}
              onWheel={handleStageWheel}
              onPointerDown={handleStagePointerDown}
              onPointerMove={handleStagePointerMove}
              onPointerUp={handleStagePointerUp}
              onPointerCancel={handleStagePointerUp}
            >
              {/* Transform World Layer (SVG Edges + HTML Node Cards synced 1:1) */}
              <div
                className="jp-OrbitCanvas-world"
                style={{
                  transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`
                }}
              >
                <svg
                  className="jp-OrbitCanvas-edgesSvg"
                  width={WORLD_SIZE}
                  height={WORLD_SIZE}
                  viewBox={`0 0 ${WORLD_SIZE} ${WORLD_SIZE}`}
                >
                  <defs>
                    <radialGradient
                      id="orbitCanvasHubGlow"
                      cx="50%"
                      cy="50%"
                      r="50%"
                    >
                      <stop offset="0%" stopColor="rgba(59,130,246,0.22)" />
                      <stop offset="100%" stopColor="rgba(59,130,246,0)" />
                    </radialGradient>
                  </defs>
                  <circle
                    cx={hubPos.x}
                    cy={hubPos.y}
                    r="160"
                    fill="url(#orbitCanvasHubGlow)"
                  />

                  {meshNodes
                    .filter(n => n.kind !== 'local')
                    .map(sat => {
                      const pos = meshPositions.get(sat.id);
                      if (!pos) {
                        return null;
                      }
                      const dx = pos.x - hubPos.x;
                      const dy = pos.y - hubPos.y;
                      const isHorizontal = Math.abs(dx) >= Math.abs(dy);
                      const c1x = isHorizontal
                        ? hubPos.x + dx * 0.48
                        : hubPos.x;
                      const c1y = isHorizontal
                        ? hubPos.y
                        : hubPos.y + dy * 0.48;
                      const c2x = isHorizontal ? pos.x - dx * 0.48 : pos.x;
                      const c2y = isHorizontal ? pos.y : pos.y - dy * 0.48;
                      const d = `M ${hubPos.x} ${hubPos.y} C ${c1x} ${c1y}, ${c2x} ${c2y}, ${pos.x} ${pos.y}`;
                      const isSel = selectedNodeId === sat.id;
                      const isDimmed =
                        matchedNodeIds !== null && !matchedNodeIds.has(sat.id);
                      const edgeCls = [
                        'jp-OrbitCanvas-edge',
                        sat.online ? 'is-online' : 'is-offline',
                        sat.transport === 'ws-forward' ||
                        sat.transport === 'ws-tunnel'
                          ? 'is-ws'
                          : sat.kind === 'peer'
                            ? 'is-peer'
                            : 'is-http',
                        isSel ? 'is-selected' : '',
                        isDimmed ? 'is-dimmed' : ''
                      ]
                        .filter(Boolean)
                        .join(' ');
                      const showLabel =
                        sat.online &&
                        sat.latencyMs > 0 &&
                        (isSel || meshNodes.length <= 16);
                      const midX = (hubPos.x + pos.x) / 2;
                      const midY = (hubPos.y + pos.y) / 2;

                      return (
                        <g key={`edge-${sat.id}`}>
                          <path d={d} className={edgeCls} />
                          {showLabel && (
                            <g
                              className={`jp-OrbitCanvas-edgeTag ${isDimmed ? 'is-dimmed' : ''}`}
                            >
                              <rect
                                x={midX - 24}
                                y={midY - 9}
                                width="48"
                                height="18"
                                rx="9"
                                className="jp-OrbitCanvas-edgeTagBg"
                              />
                              <text
                                x={midX}
                                y={midY + 3.5}
                                textAnchor="middle"
                                className="jp-OrbitCanvas-edgeTagTxt"
                              >
                                {`${sat.latencyMs}ms`}
                              </text>
                            </g>
                          )}
                        </g>
                      );
                    })}
                </svg>

                {meshNodes.map(node => {
                  const pos = meshPositions.get(node.id);
                  if (!pos) {
                    return null;
                  }
                  const isSel = selectedNodeId === node.id;
                  const isDimmed =
                    matchedNodeIds !== null && !matchedNodeIds.has(node.id);
                  const isMatched =
                    matchedNodeIds !== null && matchedNodeIds.has(node.id);
                  const agCount = node.routes.filter(r => r.isAgent).length;
                  const tCount = node.routes.length;
                  const waitCount = node.routes.filter(
                    r => r.readiness === 'waiting'
                  ).length;
                  const gpuPct = getGpuPercent(node.stats);
                  const memPct = getMemPercent(node.stats);
                  const canSpawn =
                    (node.kind === 'local' || node.kind === 'remote') &&
                    node.online;
                  const doc = nodeDoctorMap[node.id];
                  const prx = nodeProxyMap[node.id];
                  const installedHarnesses: IAgentDoctorItem[] = doc
                    ? doc.agents
                        .filter(a => a.installed)
                        .sort((a, b) =>
                          a.status === b.status
                            ? 0
                            : a.status === 'ready'
                              ? -1
                              : 1
                        )
                    : [];
                  const proxyUrlShort =
                    prx?.mode === 'direct'
                      ? trans.__('Direct')
                      : prx?.managed.httpsProxy ||
                        prx?.claude.httpsProxy ||
                        prx?.env.httpsProxy ||
                        prx?.env.httpProxy ||
                        '';

                  return (
                    <div
                      key={node.id}
                      className={[
                        'jp-OrbitCanvas-node',
                        node.kind === 'local' ? 'is-hub' : '',
                        node.online ? 'is-online' : 'is-offline',
                        waitCount > 0 ? 'has-waiting' : '',
                        isSel ? 'is-selected' : '',
                        isMatched ? 'is-matched' : '',
                        isDimmed ? 'is-dimmed' : ''
                      ]
                        .filter(Boolean)
                        .join(' ')}
                      style={{
                        left: `${pos.x - CARD_W / 2}px`,
                        top: `${pos.y - CARD_H / 2}px`,
                        width: `${CARD_W}px`
                      }}
                      onPointerDown={e => handleNodePointerDown(e, node.id)}
                    >
                      <div className="jp-OrbitCanvas-nodeTop">
                        <span
                          className={`jp-OrbitTopo-dot ${node.online ? 'is-online' : 'is-offline'}`}
                        />
                        <span
                          className="jp-OrbitCanvas-nodeName"
                          title={node.name}
                        >
                          {node.name}
                        </span>
                        {actions.openHarnessSetup && canSpawn && (
                          <button
                            type="button"
                            className="jp-OrbitCanvas-nodeIconBtn"
                            title={trans.__(
                              'Open Agent Studio for %1 (Accounts, Proxy & Harnesses)',
                              node.name
                            )}
                            onClick={e => {
                              e.stopPropagation();
                              void actions.openHarnessSetup?.(
                                node.id,
                                'harnesses'
                              );
                            }}
                          >
                            <HarnessKeyGlyph />
                          </button>
                        )}
                        {canSpawn && (
                          <button
                            type="button"
                            className="jp-OrbitCanvas-nodeSpawnBtn"
                            disabled={spawningNode === node.id}
                            title={trans.__('New terminal on %1', node.name)}
                            onClick={e => {
                              e.stopPropagation();
                              void handleCreateTerminalOnNode(node.id);
                            }}
                          >
                            {spawningNode === node.id ? '…' : '+'}
                          </button>
                        )}
                      </div>

                      <div className="jp-OrbitCanvas-nodeMid">
                        <span
                          className={`jp-OrbitTopo-transportBadge ${getTransportClass(node)}`}
                        >
                          {formatTransportBadge(node, trans)}
                          {node.online && node.latencyMs > 0
                            ? ` · ${node.latencyMs}ms`
                            : ''}
                        </span>
                        <span className="jp-OrbitCanvas-nodeCounts">
                          {`${agCount}A · ${tCount}T`}
                        </span>
                        {proxyUrlShort && (
                          <button
                            type="button"
                            className={`jp-OrbitCanvas-proxyTag ${prx?.mode === 'direct' ? 'is-direct' : 'is-proxy'}`}
                            title={trans.__(
                              'Proxy: %1 — click to configure in Agent Studio',
                              proxyUrlShort
                            )}
                            onClick={e => {
                              e.stopPropagation();
                              void actions.openHarnessSetup?.(node.id, 'proxy');
                            }}
                          >
                            {prx?.mode === 'direct'
                              ? trans.__('Direct')
                              : trans.__('Proxy')}
                          </button>
                        )}
                        {waitCount > 0 && (
                          <span className="jp-OrbitCanvas-waitPill">
                            {`${waitCount}!`}
                          </span>
                        )}
                      </div>

                      <div className="jp-OrbitCanvas-nodeBars">
                        {typeof node.stats?.cpuPercent === 'number' && (
                          <div className="jp-OrbitCanvas-barItem">
                            <span>{`CPU ${Math.round(node.stats.cpuPercent)}%`}</span>
                          </div>
                        )}
                        {memPct !== null && (
                          <div className="jp-OrbitCanvas-barItem">
                            <span>
                              {typeof node.stats?.memUsedGb === 'number' &&
                              typeof node.stats?.memTotalGb === 'number'
                                ? `RAM ${node.stats.memUsedGb.toFixed(0)}/${node.stats.memTotalGb.toFixed(0)}G`
                                : `RAM ${memPct}%`}
                            </span>
                            <span className="jp-OrbitTopo-miniTrack">
                              <span
                                className="jp-OrbitTopo-miniFill is-ram"
                                style={{ width: `${memPct}%` }}
                              />
                            </span>
                          </div>
                        )}
                        {gpuPct !== null && (
                          <div className="jp-OrbitCanvas-barItem">
                            <span>
                              {typeof node.stats?.gpu?.vramUsedGb ===
                                'number' &&
                              typeof node.stats?.gpu?.vramTotalGb === 'number'
                                ? `GPU ${node.stats.gpu.vramUsedGb.toFixed(0)}/${node.stats.gpu.vramTotalGb.toFixed(0)}G`
                                : `GPU ${gpuPct}%`}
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

                      {/* Installed Harness Icons Row right on the Canvas Node Card */}
                      {installedHarnesses.length > 0 && (
                        <div className="jp-OrbitCanvas-nodeHarnesses">
                          <div className="jp-OrbitCanvas-harnessIcons">
                            {installedHarnesses.slice(0, 7).map(ag => (
                              <button
                                key={ag.id}
                                type="button"
                                className="jp-OrbitCanvas-miniHarness"
                                title={
                                  ag.status === 'ready'
                                    ? trans.__(
                                        '%1 (Ready) — click to launch on %2',
                                        ag.name,
                                        node.name
                                      )
                                    : trans.__(
                                        '%1 (Needs sign-in) — click to set up',
                                        ag.name
                                      )
                                }
                                onClick={e => {
                                  e.stopPropagation();
                                  if (ag.status === 'ready') {
                                    void handleCreateTerminalOnNode(node.id, {
                                      command: ag.cli
                                    });
                                  } else {
                                    void actions.openHarnessSetup?.(
                                      node.id,
                                      'harnesses'
                                    );
                                  }
                                }}
                              >
                                <ProgramIconCapsule
                                  kind={resolveProgramIconKind({
                                    agentKind: ag.id
                                  })}
                                  size="xs"
                                />
                                <span
                                  className={`jp-OrbitTopo-harnessDot is-${ag.status}`}
                                />
                              </button>
                            ))}
                          </div>
                          <span className="jp-OrbitCanvas-harnessCnt">
                            {trans.__('%1 agents', installedHarnesses.length)}
                          </span>
                        </div>
                      )}

                      {/* Live Sessions Preview right inside the Canvas Node Card */}
                      <div className="jp-OrbitCanvas-nodeSessions">
                        {node.routes.length === 0 ? (
                          <span className="jp-OrbitCanvas-nodeSubUrl">
                            {node.url ?? trans.__('No live terminals — click to launch')}
                          </span>
                        ) : (
                          <>
                            {node.routes.slice(0, 2).map(rt => {
                              const canOpen =
                                (rt.source === 'local' ||
                                  rt.source === 'node') &&
                                Boolean(rt.terminal);
                              const cwdShort = rt.cwd
                                ? rt.cwd.split('/').filter(Boolean).pop() ?? ''
                                : '';
                              return (
                                <button
                                  key={rt.address}
                                  type="button"
                                  className="jp-OrbitCanvas-sessRow"
                                  title={trans.__(
                                    'Open %1 (%2)',
                                    rt.alias ?? rt.terminal,
                                    rt.cwd ?? rt.address
                                  )}
                                  onClick={e => {
                                    e.stopPropagation();
                                    if (canOpen && rt.terminal) {
                                      actions.openTerminal(rt.terminal);
                                    } else {
                                      setSelectedNodeId(node.id);
                                      setInspectorTab('sessions');
                                    }
                                  }}
                                >
                                  <ProgramIconCapsule
                                    kind={resolveProgramIconKind({
                                      agentKind: rt.agentKind,
                                      foregroundProcess: rt.foregroundProcess,
                                      title: rt.alias ?? rt.terminal
                                    })}
                                    size="xs"
                                  />
                                  <span
                                    className={`jp-OrbitCanvas-sessDot ${readinessClass(rt.readiness)}`}
                                  />
                                  <span className="jp-OrbitCanvas-sessName">
                                    {rt.alias ??
                                      rt.address.replace(/^agent:\/\//, '')}
                                  </span>
                                  {cwdShort && (
                                    <span className="jp-OrbitCanvas-sessCwd">
                                      {cwdShort}
                                    </span>
                                  )}
                                </button>
                              );
                            })}
                            {node.routes.length > 2 && (
                              <span className="jp-OrbitCanvas-sessMore">
                                {trans.__('+%1 more', node.routes.length - 2)}
                              </span>
                            )}
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Bottom-left Minimap HUD */}
              {minimapModel && meshNodes.length >= 2 && (
                <div className="jp-OrbitCanvas-hud jp-OrbitCanvas-minimap">
                  <svg
                    width={minimapModel.mapW}
                    height={minimapModel.mapH}
                    onClick={handleMinimapClick}
                  >
                    {minimapModel.pts.map(pt => (
                      <circle
                        key={pt.node.id}
                        cx={pt.x}
                        cy={pt.y}
                        r={pt.node.kind === 'local' ? 4 : 2.8}
                        className={[
                          'jp-OrbitCanvas-mmDot',
                          pt.node.kind === 'local'
                            ? 'is-hub'
                            : !pt.node.online
                              ? 'is-offline'
                              : pt.node.routes.some(
                                    r => r.readiness === 'waiting'
                                  )
                                ? 'is-waiting'
                                : 'is-online',
                          selectedNodeId === pt.node.id ? 'is-selected' : ''
                        ]
                          .filter(Boolean)
                          .join(' ')}
                      />
                    ))}
                    <rect
                      x={minimapModel.vp.x}
                      y={minimapModel.vp.y}
                      width={minimapModel.vp.w}
                      height={minimapModel.vp.h}
                      rx="3"
                      className="jp-OrbitCanvas-mmViewport"
                    />
                  </svg>
                </div>
              )}

              {/* Bottom-right Zoom Controls HUD */}
              <div className="jp-OrbitCanvas-hud jp-OrbitCanvas-zoomBar">
                <button
                  type="button"
                  className="jp-OrbitCanvas-zoomBtn"
                  onClick={() => zoomBy(0.84)}
                  title={trans.__('Zoom out')}
                >
                  {'−'}
                </button>
                <span className="jp-OrbitCanvas-zoomPct">
                  {`${Math.round(zoom * 100)}%`}
                </span>
                <button
                  type="button"
                  className="jp-OrbitCanvas-zoomBtn"
                  onClick={() => zoomBy(1.18)}
                  title={trans.__('Zoom in')}
                >
                  {'+'}
                </button>
                <button
                  type="button"
                  className="jp-OrbitCanvas-zoomBtn is-text"
                  onClick={() => fitView()}
                  title={trans.__('Fit all nodes into view')}
                >
                  {trans.__('Fit')}
                </button>
                {Object.keys(nodeOverrides).length > 0 && (
                  <button
                    type="button"
                    className="jp-OrbitCanvas-zoomBtn is-text"
                    onClick={() => {
                      setNodeOverrides({});
                      window.requestAnimationFrame(() => fitView());
                    }}
                    title={trans.__('Reset dragged node positions')}
                  >
                    {trans.__('Reset')}
                  </button>
                )}
              </div>
            </div>
          ) : mode === 'clusters' ? (
            /* Semantic Zoom Cluster Super-Nodes View (ideal for 25-150+ nodes) */
            <div className="jp-OrbitCanvas-scrollView">
              {visibleClusters.length === 0 ? (
                <div className="jp-OrbitCanvas-empty">
                  {trans.__('No clusters match the current filter.')}
                </div>
              ) : (
                <div className="jp-OrbitCanvas-clusterGrid">
                  {visibleClusters.map(cl => {
                    const allOnline = cl.onlineCount === cl.nodes.length;
                    return (
                      <div
                        key={cl.id}
                        className={`jp-OrbitCanvas-clusterCard ${allOnline ? 'is-healthy' : 'is-degraded'} ${cl.waitingCount > 0 ? 'has-waiting' : ''}`}
                      >
                        <div className="jp-OrbitCanvas-clusterHead">
                          <div className="jp-OrbitCanvas-clusterTitleRow">
                            <span
                              className={`jp-OrbitTopo-dot ${cl.onlineCount > 0 ? 'is-online' : 'is-offline'}`}
                            />
                            <span className="jp-OrbitCanvas-clusterName">
                              {cl.label}
                            </span>
                            <span className="jp-OrbitCanvas-clusterCount">
                              {trans.__(
                                '%1/%2 online',
                                cl.onlineCount,
                                cl.nodes.length
                              )}
                            </span>
                          </div>
                          {cl.waitingCount > 0 && (
                            <span className="jp-OrbitCanvas-waitPill">
                              {trans.__('%1 waiting', cl.waitingCount)}
                            </span>
                          )}
                        </div>

                        <div className="jp-OrbitCanvas-clusterStats">
                          <span>{`${cl.agentCount} Agents`}</span>
                          <span>{`${cl.termCount} Terminals`}</span>
                          {cl.avgLatencyMs > 0 && (
                            <span>{`~${cl.avgLatencyMs}ms`}</span>
                          )}
                          {cl.avgCpuPct !== null && (
                            <span>{`CPU ${cl.avgCpuPct}%`}</span>
                          )}
                          {cl.avgGpuPct !== null && (
                            <span className="is-gpu">
                              {`GPU ${cl.avgGpuPct}%`}
                            </span>
                          )}
                        </div>

                        {cl.avgGpuPct !== null && (
                          <div className="jp-OrbitCanvas-clusterBarTrack">
                            <div
                              className="jp-OrbitCanvas-clusterBarFill"
                              style={{ width: `${cl.avgGpuPct}%` }}
                            />
                          </div>
                        )}

                        <div className="jp-OrbitCanvas-clusterMatrix">
                          {cl.nodes.map(n => {
                            const hasWait = n.routes.some(
                              r => r.readiness === 'waiting'
                            );
                            const hasAgent = n.routes.some(r => r.isAgent);
                            const gpu = getGpuPercent(n.stats);
                            const st = !n.online
                              ? 'is-offline'
                              : hasWait
                                ? 'is-waiting'
                                : hasAgent
                                  ? 'is-agent'
                                  : 'is-online';
                            return (
                              <button
                                key={n.id}
                                type="button"
                                className={`jp-OrbitCanvas-hostTileDot ${st} ${selectedNodeId === n.id ? 'is-selected' : ''}`}
                                title={`${n.name} · ${n.routes.length}T${gpu !== null ? ` · GPU ${gpu}%` : ''}`}
                                onClick={() => setSelectedNodeId(n.id)}
                              >
                                <span className="jp-OrbitCanvas-hostTileLabel">
                                  {n.name}
                                </span>
                              </button>
                            );
                          })}
                        </div>

                        <div className="jp-OrbitCanvas-clusterActions">
                          <button
                            type="button"
                            className="jp-OrbitTopo-actBtn is-primary"
                            onClick={() => {
                              setActiveClusterId(
                                cl.kind === 'local' ? null : cl.id
                              );
                              setUserChoseMode(true);
                              setMode('mesh');
                            }}
                          >
                            {trans.__('Zoom into Mesh →')}
                          </button>
                          <button
                            type="button"
                            className="jp-OrbitTopo-actBtn"
                            onClick={() => {
                              setActiveClusterId(
                                cl.kind === 'local' ? null : cl.id
                              );
                              setUserChoseMode(true);
                              setMode('fleet');
                            }}
                          >
                            {trans.__('Fleet Matrix')}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          ) : (
            /* High-Density Fleet Matrix View (ideal for 50-500+ machines) */
            <div className="jp-OrbitCanvas-scrollView">
              {fleetNodes.length === 0 ? (
                <div className="jp-OrbitCanvas-empty">
                  {trans.__('No hosts match the current filter.')}
                </div>
              ) : (
                <div className="jp-OrbitCanvas-fleetGrid">
                  {fleetNodes.map(node => {
                    const agCount = node.routes.filter(r => r.isAgent).length;
                    const tCount = node.routes.length;
                    const waitCount = node.routes.filter(
                      r => r.readiness === 'waiting'
                    ).length;
                    const gpuPct = getGpuPercent(node.stats);
                    const memPct = getMemPercent(node.stats);
                    const canSpawn =
                      (node.kind === 'local' || node.kind === 'remote') &&
                      node.online;

                    return (
                      <div
                        key={node.id}
                        className={[
                          'jp-OrbitCanvas-fleetTile',
                          node.online ? 'is-online' : 'is-offline',
                          waitCount > 0 ? 'has-waiting' : '',
                          selectedNodeId === node.id ? 'is-selected' : ''
                        ]
                          .filter(Boolean)
                          .join(' ')}
                        onClick={() => setSelectedNodeId(node.id)}
                      >
                        <div className="jp-OrbitCanvas-fleetTop">
                          <span
                            className={`jp-OrbitTopo-dot ${node.online ? 'is-online' : 'is-offline'}`}
                          />
                          <span
                            className="jp-OrbitCanvas-nodeName"
                            title={node.name}
                          >
                            {node.name}
                          </span>
                          {canSpawn && (
                            <button
                              type="button"
                              className="jp-OrbitCanvas-nodeSpawnBtn"
                              disabled={spawningNode === node.id}
                              title={trans.__('New terminal on %1', node.name)}
                              onClick={e => {
                                e.stopPropagation();
                                void handleCreateTerminalOnNode(node.id);
                              }}
                            >
                              {spawningNode === node.id ? '…' : '+'}
                            </button>
                          )}
                        </div>
                        <div className="jp-OrbitCanvas-fleetMeta">
                          <span
                            className={`jp-OrbitTopo-transportBadge ${getTransportClass(node)}`}
                          >
                            {formatTransportBadge(node, trans)}
                            {node.online && node.latencyMs > 0
                              ? ` · ${node.latencyMs}ms`
                              : ''}
                          </span>
                          <span className="jp-OrbitCanvas-nodeCounts">
                            {`${agCount}A · ${tCount}T`}
                          </span>
                          {waitCount > 0 && (
                            <span className="jp-OrbitCanvas-waitPill">
                              {`${waitCount}!`}
                            </span>
                          )}
                        </div>
                        <div className="jp-OrbitCanvas-nodeBars">
                          {typeof node.stats?.cpuPercent === 'number' && (
                            <span className="jp-OrbitCanvas-barItem">
                              {`CPU ${Math.round(node.stats.cpuPercent)}%`}
                            </span>
                          )}
                          {memPct !== null && (
                            <span className="jp-OrbitCanvas-barItem">
                              <span>{`RAM ${memPct}%`}</span>
                              <span className="jp-OrbitTopo-miniTrack">
                                <span
                                  className="jp-OrbitTopo-miniFill is-ram"
                                  style={{ width: `${memPct}%` }}
                                />
                              </span>
                            </span>
                          )}
                          {gpuPct !== null && (
                            <span className="jp-OrbitCanvas-barItem">
                              <span>{`GPU ${gpuPct}%`}</span>
                              <span className="jp-OrbitTopo-miniTrack">
                                <span
                                  className="jp-OrbitTopo-miniFill is-gpu"
                                  style={{ width: `${gpuPct}%` }}
                                />
                              </span>
                            </span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Right Slide-Over Node Inspector Drawer */}
        {selectedNode && (
          <aside className="jp-OrbitCanvas-inspector">
            <div className="jp-OrbitCanvas-inspectorHead">
              <div className="jp-OrbitCanvas-inspectorTitle">
                <span
                  className={`jp-OrbitTopo-dot ${selectedNode.online ? 'is-online' : 'is-offline'}`}
                />
                <span className="jp-OrbitTopo-nodeName">
                  {selectedNode.name}
                </span>
              </div>
              <button
                type="button"
                className="jp-OrbitTopo-iconBtn"
                onClick={() => setSelectedNodeId(null)}
                title={trans.__('Close inspector')}
                aria-label={trans.__('Close inspector')}
              >
                {'×'}
              </button>
            </div>

            <div className="jp-OrbitCanvas-inspectorBody">
              <div className="jp-OrbitCanvas-inspectorMeta">
                <span
                  className={`jp-OrbitTopo-transportBadge ${getTransportClass(selectedNode)}`}
                >
                  {formatTransportBadge(selectedNode, trans)}
                  {selectedNode.online && selectedNode.latencyMs > 0
                    ? ` · ${selectedNode.latencyMs}ms`
                    : ''}
                </span>
                <span className="jp-OrbitTopo-tag">
                  {`#${selectedNode.cluster}`}
                </span>
                {selectedNode.flavor && (
                  <span className="jp-OrbitTopo-tag">
                    {selectedNode.flavor}
                  </span>
                )}
              </div>

              <TelemetryBar stats={selectedNode.stats} trans={trans} />

              {/* 3-Tab Organized Node Inspector */}
              <div className="jp-OrbitCanvas-inspTabs" role="tablist">
                {(
                  [
                    ['launch', trans.__('Launch (%1)', launchProfiles.length)],
                    [
                      'sessions',
                      trans.__('Sessions (%1)', selectedNode.routes.length)
                    ],
                    ['node', trans.__('Node & Net')]
                  ] as const
                ).map(([tk, lbl]) => (
                  <button
                    key={tk}
                    type="button"
                    role="tab"
                    aria-selected={inspectorTab === tk}
                    className={`jp-OrbitCanvas-inspTab ${inspectorTab === tk ? 'is-active' : ''}`}
                    onClick={() => setInspectorTab(tk)}
                  >
                    {lbl}
                  </button>
                ))}
              </div>

              {inspectorTab === 'launch' &&
                (selectedNode.kind === 'local' ||
                  selectedNode.kind === 'remote') &&
                selectedNode.online && (
                  <div className="jp-OrbitCanvas-launchWrap">
                    <div className="jp-OrbitTopo-spawnHead">
                      <span>
                        {trans.__('Reusable Launch Profiles')}
                      </span>
                      <div className="jp-OrbitTopo-harnessActions">
                        <button
                          type="button"
                          className="jp-OrbitTopo-harnessCfgBtn"
                          disabled={spawningNode === selectedNode.id}
                          onClick={() =>
                            void handleCreateTerminalOnNode(selectedNode.id)
                          }
                        >
                          {trans.__('+ Shell')}
                        </button>
                        <button
                          type="button"
                          className={`jp-OrbitTopo-harnessCfgBtn ${showProfileEditor ? 'is-accent' : ''}`}
                          onClick={() => {
                            if (showProfileEditor) {
                              setShowProfileEditor(false);
                            } else {
                              loadProfileIntoEditor(null);
                            }
                          }}
                        >
                          {showProfileEditor
                            ? trans.__('Close Editor')
                            : trans.__('+ New Preset')}
                        </button>
                      </div>
                    </div>

                    {showProfileEditor && (
                      <div className="jp-OrbitTopo-spawnPanel">
                        <div className="jp-OrbitDoctor-cfgChips">
                          {LAUNCH_HARNESS_OPTIONS.map(hid => (
                            <button
                              key={hid}
                              type="button"
                              className={`jp-OrbitDoctor-targetChip ${editProfHarness === hid ? 'is-active' : ''}`}
                              onClick={() => {
                                setEditProfHarness(hid);
                                if (
                                  !editProfCmd ||
                                  (LAUNCH_HARNESS_OPTIONS as readonly string[]).includes(
                                    editProfCmd
                                  )
                                ) {
                                  setEditProfCmd(hid === 'shell' ? '' : hid);
                                }
                              }}
                            >
                              <ProgramIconCapsule
                                kind={resolveProgramIconKind({
                                  agentKind: hid
                                })}
                                size="xs"
                              />
                              <span>{hid}</span>
                            </button>
                          ))}
                        </div>

                        <div className="jp-OrbitTopo-spawnFields">
                          <input
                            type="text"
                            className="jp-OrbitTopo-input"
                            placeholder={trans.__(
                              'Profile name (e.g. Claude · GPU Train Direct)'
                            )}
                            value={editProfName}
                            onChange={e => setEditProfName(e.target.value)}
                          />
                          <input
                            type="text"
                            className="jp-OrbitTopo-input"
                            placeholder={trans.__(
                              'Command & flags (e.g. claude --model claude-opus-4-8)'
                            )}
                            value={editProfCmd}
                            onChange={e => setEditProfCmd(e.target.value)}
                          />
                          <input
                            type="text"
                            className="jp-OrbitTopo-input"
                            placeholder={trans.__(
                              'Working dir / CWD (optional)'
                            )}
                            value={editProfCwd}
                            onChange={e => setEditProfCwd(e.target.value)}
                          />
                          <input
                            type="text"
                            className="jp-OrbitTopo-input"
                            placeholder={trans.__(
                              'Alias (optional, e.g. @gpu/claude)'
                            )}
                            value={editProfAlias}
                            onChange={e => setEditProfAlias(e.target.value)}
                          />
                          <div className="jp-OrbitStudio-proxyModeRow">
                            {(
                              [
                                ['inherit', trans.__('Inherit Proxy')],
                                ['direct', trans.__('Bypass Proxy (Direct)')],
                                ['custom', trans.__('Custom Proxy')]
                              ] as const
                            ).map(([pm, plbl]) => (
                              <button
                                key={pm}
                                type="button"
                                className={`jp-OrbitTopo-pill ${editProfProxyMode === pm ? 'is-active' : ''}`}
                                onClick={() => setEditProfProxyMode(pm)}
                              >
                                {plbl}
                              </button>
                            ))}
                          </div>
                          {editProfProxyMode === 'custom' && (
                            <>
                              {globalProxies.length > 0 && (
                                <select
                                  className="jp-OrbitDoctor-select"
                                  value={editProfProxyPresetId}
                                  onChange={e =>
                                    setEditProfProxyPresetId(e.target.value)
                                  }
                                >
                                  <option value="">
                                    {trans.__('Or enter custom URL below…')}
                                  </option>
                                  {globalProxies.map(gp => (
                                    <option key={gp.id} value={gp.id}>
                                      {`${gp.name} (${gp.displayUrl})`}
                                    </option>
                                  ))}
                                </select>
                              )}
                              {!editProfProxyPresetId && (
                                <input
                                  type="text"
                                  className="jp-OrbitTopo-input"
                                  placeholder={trans.__(
                                    'Proxy URL (e.g. http://127.0.0.1:7890)'
                                  )}
                                  value={editProfProxyUrl}
                                  onChange={e =>
                                    setEditProfProxyUrl(e.target.value)
                                  }
                                />
                              )}
                            </>
                          )}
                          <textarea
                            className="jp-OrbitTopo-input jp-OrbitCanvas-envArea"
                            rows={2}
                            placeholder={trans.__(
                              'Extra env vars (optional, one KEY=VALUE per line)'
                            )}
                            value={editProfEnvText}
                            onChange={e => setEditProfEnvText(e.target.value)}
                          />
                          <div className="jp-OrbitCanvas-editorBtns">
                            <button
                              type="button"
                              className="jp-OrbitTopo-actBtn is-primary"
                              disabled={savingProfile}
                              onClick={() => void handleSaveLaunchProfile()}
                            >
                              {savingProfile
                                ? trans.__('Saving…')
                                : trans.__('Save & Reuse')}
                            </button>
                            <button
                              type="button"
                              className="jp-OrbitTopo-actBtn"
                              disabled={spawningNode === selectedNode.id}
                              onClick={() =>
                                void handleRunLaunchProfile(selectedNode.id, {
                                  name: editProfName || editProfHarness,
                                  harness: editProfHarness,
                                  command: editProfCmd.trim(),
                                  cwd: editProfCwd.trim(),
                                  alias: editProfAlias.trim(),
                                  proxyMode: editProfProxyMode,
                                  proxyUrl: editProfProxyUrl.trim(),
                                  env: parseEnvLines(editProfEnvText)
                                })
                              }
                            >
                              {trans.__('▶ Run Once')}
                            </button>
                          </div>
                        </div>
                      </div>
                    )}

                    <div className="jp-OrbitCanvas-profList">
                      {launchProfiles.map(prof => {
                        const doc = nodeDoctorMap[selectedNode.id];
                        const hid = (prof.harness || 'shell').toLowerCase();
                        const matchedAgent =
                          hid === 'shell'
                            ? null
                            : doc?.agents.find(a => a.id === hid);
                        const isRemoteNode = selectedNode.id !== 'local';
                        let acctTone: 'ok' | 'warn' | 'muted' = 'muted';
                        let acctLabel = trans.__('Plain shell · no account');
                        if (hid !== 'shell') {
                          if (!doc) {
                            acctLabel = trans.__('Checking account…');
                          } else if (!matchedAgent?.installed) {
                            acctTone = 'warn';
                            acctLabel = isRemoteNode
                              ? trans.__('Not installed · no Mac auth')
                              : trans.__('Not installed');
                          } else if (matchedAgent.auth.authenticated) {
                            acctTone = 'ok';
                            const auth = matchedAgent.auth;
                            const idText =
                              auth.baseUrl ||
                              auth.account ||
                              auth.keyPreview ||
                              auth.method;
                            acctLabel = trans.__(
                              'Account: %1',
                              idText || trans.__('Signed in')
                            );
                          } else {
                            acctTone = 'warn';
                            acctLabel = isRemoteNode
                              ? trans.__('Not signed in · no Mac auth')
                              : trans.__('Not signed in');
                          }
                        }
                        return (
                        <div key={prof.id} className="jp-OrbitCanvas-profCard">
                          <ProgramIconCapsule
                            kind={resolveProgramIconKind({
                              agentKind: prof.harness,
                              app: prof.command
                            })}
                            size="sm"
                          />
                          <div className="jp-OrbitCanvas-profInfo">
                            <div className="jp-OrbitCanvas-profTop">
                              <span className="jp-OrbitCanvas-profName">
                                {prof.name}
                              </span>
                              {prof.proxyMode === 'direct' && (
                                <span className="jp-OrbitDoctor-chip is-authed">
                                  {trans.__('Direct')}
                                </span>
                              )}
                              {prof.proxyMode === 'custom' && (
                                <span className="jp-OrbitDoctor-chip is-key">
                                  {trans.__('Proxy')}
                                </span>
                              )}
                            </div>
                            <div
                              className="jp-OrbitCanvas-profCmd"
                              title={prof.command || prof.cwd}
                            >
                              {[prof.command || trans.__('shell'), prof.cwd]
                                .filter(Boolean)
                                .join(' · ')}
                            </div>
                            <div
                              className={`jp-OrbitCanvas-profAcct is-${acctTone}`}
                              title={acctLabel}
                            >
                              {acctLabel}
                            </div>
                          </div>
                          <div className="jp-OrbitCanvas-profBtns">
                            <button
                              type="button"
                              className="jp-OrbitTopo-actBtn is-primary"
                              disabled={spawningNode === selectedNode.id}
                              title={trans.__(
                                'Run "%1" on %2',
                                prof.name,
                                selectedNode.name
                              )}
                              onClick={() =>
                                void handleRunLaunchProfile(
                                  selectedNode.id,
                                  prof
                                )
                              }
                            >
                              {trans.__('▶ Run')}
                            </button>
                            <button
                              type="button"
                              className="jp-OrbitTopo-actBtn"
                              title={trans.__('Edit / Clone preset')}
                              onClick={() => loadProfileIntoEditor(prof)}
                            >
                              {trans.__('Edit')}
                            </button>
                            {!prof.builtin && (
                              <button
                                type="button"
                                className="jp-OrbitTopo-actBtn is-danger"
                                title={trans.__('Delete preset')}
                                onClick={() =>
                                  void handleDeleteLaunchProfile(prof.id)
                                }
                              >
                                {'×'}
                              </button>
                            )}
                          </div>
                        </div>
                        );
                      })}
                    </div>
                  </div>
                )}

              {inspectorTab === 'sessions' && (
                <div className="jp-OrbitTopo-routesList">
                  {selectedNode.routes.length === 0 ? (
                    <div className="jp-OrbitTopo-nodeEmpty">
                      <span>
                        {trans.__('No active terminals on this node.')}
                      </span>
                      {(selectedNode.kind === 'local' ||
                        selectedNode.kind === 'remote') &&
                        selectedNode.online && (
                          <button
                            type="button"
                            className="jp-OrbitTopo-linkBtn"
                            onClick={() =>
                              void handleCreateTerminalOnNode(selectedNode.id)
                            }
                          >
                            {trans.__('+ Create first terminal')}
                          </button>
                        )}
                    </div>
                  ) : (
                    selectedNode.routes.map(route => (
                      <RouteItemCard
                        key={route.address}
                        route={route}
                        trans={trans}
                        busyRoute={busyRoute}
                        inspectData={inspectData}
                        onOpenTerminal={actions.openTerminal}
                        onAction={(r, act) => void handleRouteAction(r, act)}
                        onClearInspect={() => setInspectData(null)}
                      />
                    ))
                  )}
                </div>
              )}

              {inspectorTab === 'node' && (
                <div className="jp-OrbitCanvas-nodeDetails">
                  {selectedNode.url && (
                    <div
                      className="jp-OrbitTopo-nodeUrl"
                      title={selectedNode.url}
                    >
                      {selectedNode.url}
                    </div>
                  )}
                  {selectedNode.stats?.gpu?.name && (
                    <div className="jp-OrbitTopo-nodeUrl">
                      {selectedNode.stats.gpu.name}
                    </div>
                  )}
                  {!selectedNode.online && selectedNode.error && (
                    <div className="jp-OrbitTopo-errorText">
                      {selectedNode.error}
                    </div>
                  )}

                  <NodeHarnessesStrip
                    node={selectedNode}
                    serverSettings={serverSettings}
                    trans={trans}
                    disabled={spawningNode === selectedNode.id}
                    onLaunchAgent={agentCmd =>
                      void handleCreateTerminalOnNode(selectedNode.id, {
                        command: agentCmd
                      })
                    }
                    onOpenHarnessSetup={actions.openHarnessSetup}
                  />

                  {nodeProxyMap[selectedNode.id] && (
                    <div className="jp-OrbitTopo-harnessBar">
                      <div className="jp-OrbitTopo-harnessHead">
                        <span className="jp-OrbitTopo-harnessLabel">
                          {trans.__('PROXY')}
                        </span>
                        <span className="jp-OrbitTopo-harnessCount">
                          {nodeProxyMap[selectedNode.id].mode}
                        </span>
                        {actions.openHarnessSetup && (
                          <button
                            type="button"
                            className="jp-OrbitTopo-harnessCfgBtn is-accent"
                            onClick={() =>
                              void actions.openHarnessSetup?.(
                                selectedNode.id,
                                'proxy'
                              )
                            }
                          >
                            {trans.__('Configure ↗')}
                          </button>
                        )}
                      </div>
                      <div className="jp-OrbitTopo-nodeUrl">
                        {nodeProxyMap[selectedNode.id].mode === 'direct'
                          ? trans.__('Direct (Bypassing inherited proxy)')
                          : nodeProxyMap[selectedNode.id].managed.httpsProxy ||
                            nodeProxyMap[selectedNode.id].env.httpsProxy ||
                            nodeProxyMap[selectedNode.id].env.httpProxy ||
                            trans.__('System Direct')}
                      </div>
                    </div>
                  )}

                  <div className="jp-OrbitTopo-nodeFooter">
                    {actions.openHarnessSetup &&
                      (selectedNode.kind === 'local' ||
                        (selectedNode.kind === 'remote' &&
                          selectedNode.online)) && (
                        <>
                          <button
                            type="button"
                            className="jp-OrbitTopo-actBtn is-primary"
                            onClick={() =>
                              void actions.openHarnessSetup?.(
                                selectedNode.id,
                                'harnesses'
                              )
                            }
                          >
                            <HarnessKeyGlyph />
                            <span>{trans.__('Agent Studio')}</span>
                          </button>
                          <button
                            type="button"
                            className="jp-OrbitTopo-actBtn"
                            onClick={() =>
                              void actions.openHarnessSetup?.(
                                selectedNode.id,
                                'accounts'
                              )
                            }
                          >
                            <span>{trans.__('Accounts')}</span>
                          </button>
                        </>
                      )}
                    {selectedNode.kind !== 'local' && (
                      <button
                        type="button"
                        className="jp-OrbitTopo-actBtn is-danger"
                        onClick={() => void handleDisconnectNode(selectedNode)}
                      >
                        {trans.__('Disconnect Node')}
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}

/**
 * Full-screen main-area interactive OrbitSwitch Topology Canvas tab.
 * Supports pan/zoom/drag Mesh view, Cluster Super-Nodes (semantic zoom),
 * Fleet high-density matrix, and a slide-over Node Inspector Drawer.
 */
export class TopologyCanvasWidget extends ReactWidget {
  constructor(
    serverSettings: ServerConnection.ISettings,
    actions: ITopologyActions,
    translator?: ITranslator
  ) {
    super();
    this._serverSettings = serverSettings;
    this._actions = actions;
    this._trans = (translator ?? nullTranslator).load('jupyterlab');
    this.id = 'jp-orbit-topology-canvas';
    this.title.label = this._trans.__('Topology Map');
    this.title.caption = this._trans.__(
      'OrbitSwitch Full-Screen Interactive Network Topology'
    );
    this.title.icon = orbitTopologyIcon;
    this.title.closable = true;
    this.addClass('jp-OrbitCanvas-widget');
  }

  focusNode(nodeId: string | null): void {
    this._focusNodeId = nodeId;
    this._focusNonce += 1;
    this._refreshToken += 1;
    this.update();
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
      <TopologyCanvasPanel
        serverSettings={this._serverSettings}
        actions={this._actions}
        trans={this._trans}
        isVisibleRef={this._isVisibleRef}
        refreshToken={this._refreshToken}
        focusNodeId={this._focusNodeId}
        focusNonce={this._focusNonce}
      />
    );
  }

  private _serverSettings: ServerConnection.ISettings;
  private _actions: ITopologyActions;
  private _trans: TranslationBundle;
  private _isVisibleRef: React.MutableRefObject<boolean> = { current: true };
  private _refreshToken = 0;
  private _focusNodeId: string | null = null;
  private _focusNonce = 0;
}
