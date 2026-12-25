// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import type {
  ITerminal,
  ITerminalGroup,
  TerminalDropTarget,
  TerminalGroupColor,
  TerminalWorkspaceModel
} from '@jupyterlab/terminal';
import { TERMINAL_GROUP_COLORS } from '@jupyterlab/terminal';
import type { ITranslator, TranslationBundle } from '@jupyterlab/translation';
import {
  addIcon,
  caretDownIcon,
  caretRightIcon,
  closeIcon,
  editIcon,
  ellipsesIcon,
  newFolderIcon,
  ReactWidget,
  searchIcon,
  settingsIcon,
  terminalIcon
} from '@jupyterlab/ui-components';
import type { ISignal } from '@lumino/signaling';
import { Signal } from '@lumino/signaling';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  formatElapsedShort,
  ProgramIconCapsule,
  resolveProgramIconKind
} from './programicons';

export type OrbitUiTheme =
  | 'breeze'
  | 'paper'
  | 'nord'
  | 'sakura'
  | 'rex'
  | 'classic';
const UI_THEME_STORAGE_KEY = 'orbitterm:ui-theme';

function isOrbitUiTheme(raw: string | null | undefined): raw is OrbitUiTheme {
  return (
    raw === 'breeze' ||
    raw === 'paper' ||
    raw === 'nord' ||
    raw === 'sakura' ||
    raw === 'rex' ||
    raw === 'classic'
  );
}

export function readStoredUiTheme(): OrbitUiTheme {
  try {
    const raw = window.localStorage.getItem(UI_THEME_STORAGE_KEY);
    if (isOrbitUiTheme(raw)) {
      return raw;
    }
  } catch {
    // Ignore storage access errors.
  }
  return 'breeze';
}

export function applyUiThemeToDocument(theme: OrbitUiTheme): void {
  try {
    document.documentElement.setAttribute('data-orbit-ui-theme', theme);
    window.localStorage.setItem(UI_THEME_STORAGE_KEY, theme);
    window.dispatchEvent(
      new CustomEvent<OrbitUiTheme>('orbitterm:ui-theme-changed', {
        detail: theme
      })
    );
  } catch {
    // Ignore DOM/storage access errors.
  }
}

const TERMINAL_MIME = 'application/x-jupyterlab-terminal-name';
const GROUP_MIME = 'application/x-jupyterlab-terminal-group';

/**
 * Runtime status of a terminal session in the workspace.
 */
export type TerminalStatus =
  | 'focused'
  | 'open'
  | 'background'
  | 'reconnecting'
  | 'disconnected';

/**
 * Quick-access terminal UX preferences surfaced directly in the sidebar.
 */
export interface ITerminalPreferences {
  interceptShellShortcuts: boolean;
  confirmBeforeClose: boolean;
  macOptionClickForcesSelection: boolean;
  copyOnSelect: boolean;
  pasteWithCtrlV: boolean;
  renderer: ITerminal.Renderer;
  keepAliveInterval: number;
  resizeMode: ITerminal.ResizeMode;
}

/**
 * Split directions supported when docking a terminal pane.
 */
export type TerminalSplitMode =
  | 'split-right'
  | 'split-bottom'
  | 'split-left'
  | 'split-top';

/**
 * Preset multi-pane terminal layouts.
 */
export type TerminalTilePreset = '1x2' | '2x1' | '1+2' | '2x2';

/**
 * Built-in multi-Agent Space layout recipes.
 */
export type TerminalRecipeId = 'agent-trio' | 'dev-watch' | 'dual-review';

/**
 * Combined semantic Agent state and live git telemetry for a terminal session.
 */
export interface IAgentDisplayInfo {
  state: ITerminal.AgentState;
  summary: string | null;
  foregroundProcess: string | null;
  agentKind?: 'agy' | 'claude' | 'codex' | 'gemini' | null;
  cwd: string | null;
  branch?: string;
  added?: number;
  deleted?: number;
  isWorktree?: boolean;
  isWatching?: boolean;
  watchLabel?: string | null;
  nodeId?: string;
  nodeName?: string;
  programStatus?: ITerminal.IProgramStatus | null;
  stateSince?: number;
}

/**
 * Callbacks linking the Arc-style terminal sidebar to JupyterLab commands and widgets.
 */
export interface ITerminalSidebarActions {
  isAvailable: () => boolean;
  getStatus: (name: string) => TerminalStatus;
  getAgentInfo?: (name: string) => IAgentDisplayInfo;
  getPreferences: () => ITerminalPreferences;
  setPreference: <K extends keyof ITerminalPreferences>(
    key: K,
    value: ITerminalPreferences[K]
  ) => Promise<void>;
  openTerminal: (name: string, splitMode?: TerminalSplitMode) => void;
  createTerminal: (
    groupId?: string | null,
    splitMode?: TerminalSplitMode
  ) => Promise<void>;
  createWorktreeTerminal?: (groupId?: string | null) => Promise<void>;
  openGitDiff?: (name?: string) => Promise<void>;
  jumpNextAttention?: () => void;
  emergencyStopAll?: (groupId?: string | null) => void;
  handoffToPane?: (sourceName: string) => Promise<void>;
  launchRecipe?: (recipe: TerminalRecipeId) => Promise<void>;
  requestBrowserNotifications?: () => Promise<void>;
  openAlertSettings?: () => Promise<void>;
  configureWatchPane?: (name: string) => Promise<void>;
  shareTerminal?: (name: string) => Promise<void>;
  copyReadOnlyContext?: (name: string) => Promise<void>;
  openSiblingShell?: (name: string) => Promise<void>;
  previewPortForTerminal?: (name: string) => Promise<void>;
  openSessionPicker?: () => void;
  restorePreviousSessions?: () => Promise<void>;
  openHarnessSetup?: () => Promise<void>;
  openAgentRouter?: () => Promise<void>;
  openRemoteMachines?: () => Promise<void>;
  tileGroup: (groupId: string) => Promise<void>;
  applyTilePreset: (preset: TerminalTilePreset) => Promise<void>;
  toggleZoomPane: () => void;
  isPaneZoomed: () => boolean;
  toggleSyncPanes: () => void;
  isSyncPanesEnabled: () => boolean;
  swapActivePane: (delta?: 1 | -1) => void;
  swapTerminalWithActive: (name: string) => void;
  equalizePanes: () => void;
  cycleLayout: () => Promise<void>;
  breakPaneOut: (name?: string) => void;
  displayPaneNumbers: () => void;
  toggleSidebar: () => void;
  reconnectTerminal: (name: string) => Promise<void>;
  refreshTerminal: (name: string) => Promise<void>;
  initCondaInTerminal: (name: string) => Promise<void>;
  shutdownTerminal: (name: string) => Promise<void>;
  shutdownTerminals: (names: string[]) => Promise<void>;
  renameTerminal: (name: string, title: string | null) => void;
}

type DragPayload =
  | { kind: 'terminal'; name: string }
  | { kind: 'group'; groupId: string };

type DropIndicator =
  | { zone: 'pinned'; index: number }
  | { zone: 'group'; groupId: string; index: number }
  | { zone: 'group-header'; groupId: string }
  | { zone: 'ungrouped'; index: number }
  | { zone: 'group-reorder'; index: number };

type ContextMenuTarget =
  | { kind: 'terminal'; name: string }
  | { kind: 'group'; groupId: string };

type ContextMenuState = ContextMenuTarget & { x: number; y: number };

const GROUP_COLOR_LABELS: Record<TerminalGroupColor, string> = {
  indigo: 'Indigo',
  violet: 'Violet',
  teal: 'Teal',
  emerald: 'Emerald',
  amber: 'Amber',
  rose: 'Rose',
  sky: 'Sky',
  slate: 'Slate'
};

/**
 * Inline pin icon SVG so pinned state has a crisp Material 3 glyph without
 * depending on new icon builds.
 */
function PinGlyph({ filled }: { filled?: boolean }): React.ReactElement {
  return (
    <svg
      className="jp-TerminalSidebar-svgGlyph"
      viewBox="0 0 24 24"
      width="14"
      height="14"
      fill={filled ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 17v5" />
      <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16h14v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1z" />
    </svg>
  );
}

/**
 * Split grid glyph for layout presets and group tiling.
 */
function SplitGridGlyph(): React.ReactElement {
  return (
    <svg
      className="jp-TerminalSidebar-svgGlyph"
      viewBox="0 0 24 24"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3" y="3" width="18" height="18" rx="3" />
      <path d="M12 3v18M3 12h18" />
    </svg>
  );
}

/**
 * Split right glyph (pane + arrow right) so it never looks like a sidebar toggle.
 */
function SplitRightGlyph(): React.ReactElement {
  return (
    <svg
      className="jp-TerminalSidebar-svgGlyph"
      viewBox="0 0 16 16"
      width="13"
      height="13"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="1.8" y="2.5" width="5.2" height="11" rx="1.4" />
      <path d="M9.5 8h4.7M12 5.6L14.3 8 12 10.4" />
    </svg>
  );
}

interface IComponentProps {
  model: TerminalWorkspaceModel;
  actions: ITerminalSidebarActions;
  externalChanged: ISignal<TerminalSidebarWidget, void>;
  renameRequest: ISignal<TerminalSidebarWidget, string>;
  newGroupRequest: ISignal<TerminalSidebarWidget, void>;
  toggleActivityRequest: ISignal<TerminalSidebarWidget, void>;
  trans: TranslationBundle;
}

function TerminalSidebarComponent({
  model,
  actions,
  externalChanged,
  renameRequest,
  newGroupRequest,
  toggleActivityRequest,
  trans
}: IComponentProps): React.ReactElement {
  const [, setTick] = useState(0);
  const [uiTheme, setUiTheme] = useState<OrbitUiTheme>(() => {
    const initial = readStoredUiTheme();
    applyUiThemeToDocument(initial);
    return initial;
  });
  const [viewMode, setViewMode] = useState<'spaces' | 'activity'>('spaces');

  const handleSelectUiTheme = useCallback((next: OrbitUiTheme) => {
    setUiTheme(next);
    applyUiThemeToDocument(next);
  }, []);

  useEffect(() => {
    const onUiThemeChanged = (event: Event): void => {
      const detail = (event as CustomEvent<OrbitUiTheme>).detail;
      if (isOrbitUiTheme(detail)) {
        setUiTheme(detail);
      }
    };
    window.addEventListener('orbitterm:ui-theme-changed', onUiThemeChanged);
    return () => {
      window.removeEventListener(
        'orbitterm:ui-theme-changed',
        onUiThemeChanged
      );
    };
  }, []);

  useEffect(() => {
    const onToggle = (): void => {
      setViewMode(prev => (prev === 'activity' ? 'spaces' : 'activity'));
    };
    toggleActivityRequest.connect(onToggle);
    return () => {
      toggleActivityRequest.disconnect(onToggle);
    };
  }, [toggleActivityRequest]);

  useEffect(() => {
    if (viewMode !== 'activity') {
      return;
    }
    const timer = window.setInterval(() => {
      setTick(t => t + 1);
    }, 30000);
    return () => window.clearInterval(timer);
  }, [viewMode]);
  const [searchQuery, setSearchQuery] = useState('');
  const [editingTerminal, setEditingTerminal] = useState<string | null>(null);
  const [editingTerminalValue, setEditingTerminalValue] = useState('');
  const [editingGroup, setEditingGroup] = useState<string | null>(null);
  const [editingGroupValue, setEditingGroupValue] = useState('');
  const [colorPickerGroupId, setColorPickerGroupId] = useState<string | null>(
    null
  );
  const [creatingGroup, setCreatingGroup] = useState(false);
  const [newGroupName, setNewGroupName] = useState('');
  const [newGroupColor, setNewGroupColor] =
    useState<TerminalGroupColor>('indigo');
  const [dragPayload, setDragPayload] = useState<DragPayload | null>(null);
  const [dropIndicator, setDropIndicator] = useState<DropIndicator | null>(
    null
  );
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [isCreating, setIsCreating] = useState(false);
  const [showPrefs, setShowPrefs] = useState(false);
  const [showSplitMenu, setShowSplitMenu] = useState(false);
  const [confirmClearUngrouped, setConfirmClearUngrouped] = useState(false);

  const creatingRef = useRef(false);
  const dragPayloadRef = useRef<DragPayload | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const groupInputRef = useRef<HTMLInputElement | null>(null);
  const newGroupInputRef = useRef<HTMLInputElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);

  const rerender = useCallback(() => {
    setTick(t => t + 1);
  }, []);

  useEffect(() => {
    const onModelChanged = () => rerender();
    const onExternalChanged = () => rerender();
    const onRenameRequest = (_: TerminalSidebarWidget, name: string) => {
      setEditingTerminal(name);
      setEditingTerminalValue(model.getDisplayTitle(name));
    };
    const onNewGroupRequest = () => {
      setCreatingGroup(true);
      setNewGroupName('');
      setNewGroupColor(
        TERMINAL_GROUP_COLORS[
          model.groups.length % TERMINAL_GROUP_COLORS.length
        ]
      );
    };

    model.changed.connect(onModelChanged);
    externalChanged.connect(onExternalChanged);
    renameRequest.connect(onRenameRequest);
    newGroupRequest.connect(onNewGroupRequest);

    return () => {
      model.changed.disconnect(onModelChanged);
      externalChanged.disconnect(onExternalChanged);
      renameRequest.disconnect(onRenameRequest);
      newGroupRequest.disconnect(onNewGroupRequest);
    };
  }, [model, externalChanged, renameRequest, newGroupRequest, rerender]);

  useEffect(() => {
    if (editingTerminal !== null && renameInputRef.current) {
      renameInputRef.current.focus();
      renameInputRef.current.select();
    }
  }, [editingTerminal]);

  useEffect(() => {
    if (editingGroup !== null && groupInputRef.current) {
      groupInputRef.current.focus();
      groupInputRef.current.select();
    }
  }, [editingGroup]);

  useEffect(() => {
    if (creatingGroup && newGroupInputRef.current) {
      newGroupInputRef.current.focus();
    }
  }, [creatingGroup]);

  // Close floating context menu on outside click or Escape.
  useEffect(() => {
    if (!contextMenu) {
      return;
    }
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('.jp-TerminalSidebar-menu')) {
        return;
      }
      setContextMenu(null);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setContextMenu(null);
      }
    };
    window.addEventListener('mousedown', handlePointerDown, true);
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('mousedown', handlePointerDown, true);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [contextMenu]);

  const normalizedQuery = searchQuery.trim().toLowerCase();

  const matchesTerminal = useCallback(
    (name: string, groupName?: string): boolean => {
      if (!normalizedQuery) {
        return true;
      }
      const display = model.getDisplayTitle(name).toLowerCase();
      const shell = (model.getShellTitle(name) ?? '').toLowerCase();
      const groupText = (groupName ?? '').toLowerCase();
      return (
        display.includes(normalizedQuery) ||
        name.toLowerCase().includes(normalizedQuery) ||
        shell.includes(normalizedQuery) ||
        groupText.includes(normalizedQuery)
      );
    },
    [model, normalizedQuery]
  );

  const pinnedNames = model.pinned;
  const groups = model.groups;
  const assignedNames = new Set<string>(pinnedNames);
  for (const group of groups) {
    for (const name of group.terminalNames) {
      assignedNames.add(name);
    }
  }
  const ungroupedNames = model.ungrouped.filter(
    name => !assignedNames.has(name)
  );
  const totalCount =
    pinnedNames.length +
    ungroupedNames.length +
    groups.reduce((acc, g) => acc + g.terminalNames.length, 0);

  const visiblePinned = pinnedNames.filter(name => matchesTerminal(name));

  const visibleUngrouped = ungroupedNames.filter(name => matchesTerminal(name));

  const visibleGroups = !normalizedQuery
    ? groups.map(group => ({
        group,
        members: group.terminalNames,
        forceExpanded: false
      }))
    : groups
        .map(group => {
          const groupNameMatches = group.name
            .toLowerCase()
            .includes(normalizedQuery);
          const members = groupNameMatches
            ? group.terminalNames
            : group.terminalNames.filter(name =>
                matchesTerminal(name, group.name)
              );
          return { group, members, forceExpanded: members.length > 0 };
        })
        .filter(
          entry =>
            entry.members.length > 0 ||
            entry.group.name.toLowerCase().includes(normalizedQuery)
        );

  const handleCreateTerminal = useCallback(
    (
      groupId: string | null,
      event?: React.MouseEvent<HTMLButtonElement>,
      splitMode?: TerminalSplitMode
    ) => {
      if (event) {
        event.preventDefault();
        event.stopPropagation();
        event.currentTarget.blur();
      }
      if (creatingRef.current) {
        return;
      }
      creatingRef.current = true;
      setIsCreating(true);
      void actions.createTerminal(groupId, splitMode).finally(() => {
        window.setTimeout(() => {
          creatingRef.current = false;
          setIsCreating(false);
        }, 250);
      });
    },
    [actions]
  );

  // --- Rename handlers ---
  const beginRenameTerminal = (name: string) => {
    setContextMenu(null);
    setEditingTerminal(name);
    setEditingTerminalValue(model.getDisplayTitle(name));
  };

  const commitRenameTerminal = () => {
    if (editingTerminal === null) {
      return;
    }
    const targetName = editingTerminal;
    const trimmed = editingTerminalValue.trim();
    setEditingTerminal(null);
    actions.renameTerminal(targetName, trimmed.length > 0 ? trimmed : null);
  };

  const beginRenameGroup = (group: ITerminalGroup) => {
    setContextMenu(null);
    setEditingGroup(group.id);
    setEditingGroupValue(group.name);
  };

  const commitRenameGroup = () => {
    if (editingGroup === null) {
      return;
    }
    const groupId = editingGroup;
    const trimmed = editingGroupValue.trim();
    setEditingGroup(null);
    if (trimmed) {
      model.renameGroup(groupId, trimmed);
    }
  };

  const handleOpenCreateGroup = () => {
    setCreatingGroup(prev => {
      if (!prev) {
        setNewGroupName('');
        setNewGroupColor(
          TERMINAL_GROUP_COLORS[
            model.groups.length % TERMINAL_GROUP_COLORS.length
          ]
        );
      }
      return !prev;
    });
  };

  const handleCommitCreateGroup = () => {
    const name = newGroupName.trim() || trans.__('Space %1', groups.length + 1);
    model.createGroup(name, newGroupColor);
    setCreatingGroup(false);
    setNewGroupName('');
  };

  // --- Drag & Drop helpers ---
  const clearDrag = () => {
    dragPayloadRef.current = null;
    setDragPayload(null);
    setDropIndicator(null);
  };

  const startTerminalDrag = (event: React.DragEvent, name: string) => {
    const payload: DragPayload = { kind: 'terminal', name };
    dragPayloadRef.current = payload;
    setDragPayload(payload);
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData(TERMINAL_MIME, name);
    event.dataTransfer.setData('text/plain', model.getDisplayTitle(name));
  };

  const startGroupDrag = (event: React.DragEvent, groupId: string) => {
    const payload: DragPayload = { kind: 'group', groupId };
    dragPayloadRef.current = payload;
    setDragPayload(payload);
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData(GROUP_MIME, groupId);
  };

  const executeDropTerminal = (
    target: TerminalDropTarget,
    dataTransfer?: DataTransfer | null
  ) => {
    let terminalName: string | null =
      dragPayloadRef.current?.kind === 'terminal'
        ? dragPayloadRef.current.name
        : null;
    if (!terminalName && dataTransfer) {
      const raw = dataTransfer.getData(TERMINAL_MIME);
      if (raw) {
        terminalName = raw;
      }
    }
    if (!terminalName) {
      return;
    }
    model.moveTerminal(terminalName, target);
    clearDrag();
  };

  const executeDropGroup = (
    targetIndex: number,
    dataTransfer?: DataTransfer | null
  ) => {
    let groupId: string | null =
      dragPayloadRef.current?.kind === 'group'
        ? dragPayloadRef.current.groupId
        : null;
    if (!groupId && dataTransfer) {
      const raw = dataTransfer.getData(GROUP_MIME);
      if (raw) {
        groupId = raw;
      }
    }
    if (!groupId) {
      return;
    }
    model.reorderGroup(groupId, targetIndex);
    clearDrag();
  };

  const openContextMenu = (
    event: React.MouseEvent,
    state: ContextMenuTarget
  ) => {
    event.preventDefault();
    event.stopPropagation();
    const maxW = window.innerWidth - 220;
    const maxH = window.innerHeight - 320;
    const x = Math.max(8, Math.min(event.clientX, maxW));
    const y = Math.max(8, Math.min(event.clientY, maxH));
    setContextMenu({ ...state, x, y });
  };

  const formatCleanTitle = (
    name: string,
    rawTitle: string,
    nodeId?: string
  ): string => {
    const prefix = nodeId ? `n__${nodeId}__` : null;
    if (prefix && name.startsWith(prefix)) {
      const shortId = name.slice(prefix.length);
      if (rawTitle === `Terminal ${name}` || rawTitle === name) {
        return trans.__('Terminal #%1', shortId);
      }
      if (rawTitle.includes(name)) {
        return rawTitle.replace(name, `#${shortId}`);
      }
    }
    if (rawTitle.startsWith('Terminal n__')) {
      const rest = rawTitle.slice('Terminal n__'.length);
      const sepIdx = rest.lastIndexOf('__');
      if (sepIdx > 0 && sepIdx + 2 < rest.length) {
        return trans.__('Terminal #%1', rest.slice(sepIdx + 2));
      }
    }
    return rawTitle;
  };

  const gitLabelOf = (name: string): string => {
    const info = actions.getAgentInfo?.(name);
    if (!info?.branch) {
      return '';
    }
    return (info.added ?? 0) > 0 || (info.deleted ?? 0) > 0
      ? `${info.branch} +${info.added ?? 0} -${info.deleted ?? 0}`
      : info.branch;
  };

  const allListedNames = visibleGroups.reduce<string[]>(
    (acc, entry) => acc.concat(entry.members),
    [...visibleUngrouped]
  );
  const gitLabelCounts = new Map<string, number>();
  const displayTitleCounts = new Map<string, number>();
  for (const tName of allListedNames) {
    const info = actions.getAgentInfo?.(tName);
    const gl = gitLabelOf(tName);
    if (gl && !info?.isWorktree) {
      gitLabelCounts.set(gl, (gitLabelCounts.get(gl) ?? 0) + 1);
    }
    const cleaned = formatCleanTitle(
      tName,
      model.getDisplayTitle(tName),
      info?.nodeId
    );
    displayTitleCounts.set(cleaned, (displayTitleCounts.get(cleaned) ?? 0) + 1);
  }

  // --- Render a single terminal row (for Groups & Today) ---
  const renderTerminalRow = (
    name: string,
    zone: 'group' | 'ungrouped',
    index: number,
    groupId?: string
  ) => {
    const status = actions.getStatus(name);
    const agentInfo = actions.getAgentInfo?.(name);
    const agentState = agentInfo?.state ?? 'idle';
    const rawDisplayTitle = model.getDisplayTitle(name);
    const displayTitle = formatCleanTitle(
      name,
      rawDisplayTitle,
      agentInfo?.nodeId
    );
    const customTitle = model.getCustomTitle(name);
    const shellTitle = model.getShellTitle(name);
    const gitLabel = gitLabelOf(name);
    const showGitInMeta =
      Boolean(gitLabel) &&
      (Boolean(agentInfo?.isWorktree) ||
        (gitLabelCounts.get(gitLabel) ?? 0) < 2);
    const isDuplicateTitle = (displayTitleCounts.get(displayTitle) ?? 0) >= 2;
    const shortTermLabel =
      agentInfo?.nodeId && name.startsWith(`n__${agentInfo.nodeId}__`)
        ? name.slice(`n__${agentInfo.nodeId}__`.length)
        : name;
    const baseMetaLabel =
      agentInfo?.summary ||
      (agentState === 'needs_attention'
        ? trans.__('waiting')
        : agentState === 'done'
          ? trans.__('done')
          : agentState === 'error'
            ? trans.__('error')
            : agentInfo?.foregroundProcess
              ? isDuplicateTitle
                ? `${agentInfo.foregroundProcess} · #${shortTermLabel}`
                : agentInfo.foregroundProcess
              : showGitInMeta
                ? gitLabel
                : `#${shortTermLabel}`);
    const hostPrefix = agentInfo?.nodeId
      ? `${agentInfo.nodeName || agentInfo.nodeId} · `
      : '';
    const metaLabel = agentInfo?.isWatching
      ? `🔔 ${hostPrefix}${agentInfo.watchLabel || baseMetaLabel}`
      : `${hostPrefix}${baseMetaLabel}`;
    const subtitle =
      agentInfo?.summary ??
      (customTitle && shellTitle && shellTitle !== customTitle
        ? shellTitle
        : gitLabel || `#${shortTermLabel}`);
    const isEditing = editingTerminal === name;
    const isDragging =
      dragPayload?.kind === 'terminal' && dragPayload.name === name;

    const isDropBefore =
      dropIndicator !== null &&
      ((zone === 'group' &&
        dropIndicator.zone === 'group' &&
        dropIndicator.groupId === groupId &&
        dropIndicator.index === index) ||
        (zone === 'ungrouped' &&
          dropIndicator.zone === 'ungrouped' &&
          dropIndicator.index === index));

    const isDropAfter =
      dropIndicator !== null &&
      ((zone === 'group' &&
        dropIndicator.zone === 'group' &&
        dropIndicator.groupId === groupId &&
        dropIndicator.index === index + 1) ||
        (zone === 'ungrouped' &&
          dropIndicator.zone === 'ungrouped' &&
          dropIndicator.index === index + 1));

    const handleDragOver = (event: React.DragEvent<HTMLDivElement>) => {
      if (dragPayloadRef.current?.kind !== 'terminal') {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = 'move';
      const rect = event.currentTarget.getBoundingClientRect();
      const insertAfter = event.clientY > rect.top + rect.height / 2;
      const targetIndex = insertAfter ? index + 1 : index;
      if (zone === 'group' && groupId) {
        setDropIndicator({ zone: 'group', groupId, index: targetIndex });
      } else {
        setDropIndicator({ zone: 'ungrouped', index: targetIndex });
      }
    };

    const handleDrop = (event: React.DragEvent<HTMLDivElement>) => {
      if (
        dragPayloadRef.current?.kind !== 'terminal' &&
        !event.dataTransfer.types.includes(TERMINAL_MIME)
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      const rect = event.currentTarget.getBoundingClientRect();
      const insertAfter = event.clientY > rect.top + rect.height / 2;
      const targetIndex = insertAfter ? index + 1 : index;
      if (zone === 'group' && groupId) {
        executeDropTerminal(
          { zone: 'group', groupId, index: targetIndex },
          event.dataTransfer
        );
      } else {
        executeDropTerminal(
          { zone: 'ungrouped', index: targetIndex },
          event.dataTransfer
        );
      }
    };

    return (
      <div
        key={name}
        className={[
          'jp-TerminalSidebar-item',
          `jp-mod-${status}`,
          isDragging ? 'jp-mod-dragging' : '',
          isDropBefore ? 'jp-mod-drop-before' : '',
          isDropAfter ? 'jp-mod-drop-after' : ''
        ]
          .filter(Boolean)
          .join(' ')}
        role="button"
        tabIndex={0}
        draggable={!isEditing}
        onDragStart={event => startTerminalDrag(event, name)}
        onDragEnd={clearDrag}
        onDragOver={handleDragOver}
        onDrop={handleDrop}
        onClick={event => {
          if (!isEditing) {
            if (event.altKey) {
              event.preventDefault();
              actions.openTerminal(
                name,
                event.shiftKey ? 'split-bottom' : 'split-right'
              );
            } else {
              actions.openTerminal(name);
            }
          }
        }}
        onDoubleClick={event => {
          event.stopPropagation();
          beginRenameTerminal(name);
        }}
        onContextMenu={event =>
          openContextMenu(event, { kind: 'terminal', name })
        }
        onKeyDown={event => {
          if (isEditing) {
            return;
          }
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            actions.openTerminal(name);
          } else if (event.key === 'F2') {
            event.preventDefault();
            beginRenameTerminal(name);
          }
        }}
        title={trans.__(
          '%1 (%2) · Alt+Click to split right · Shift+Alt+Click to split down',
          displayTitle,
          subtitle
        )}
      >
        <span
          className={[
            'jp-TerminalSidebar-statusDot',
            `jp-mod-${status}`,
            agentState !== 'idle' ? `jp-mod-agent-${agentState}` : ''
          ]
            .filter(Boolean)
            .join(' ')}
          aria-hidden="true"
        />
        <span className="jp-TerminalSidebar-itemIcon" aria-hidden="true">
          {uiTheme === 'rex' ? (
            <ProgramIconCapsule
              kind={resolveProgramIconKind({
                app: agentInfo?.programStatus?.app,
                agentKind: agentInfo?.agentKind,
                foregroundProcess: agentInfo?.foregroundProcess,
                title: displayTitle
              })}
              size="sm"
            />
          ) : (
            <terminalIcon.react tag="span" height="13px" width="13px" />
          )}
        </span>

        {isEditing ? (
          <input
            ref={renameInputRef}
            className="jp-TerminalSidebar-inlineInput"
            type="text"
            value={editingTerminalValue}
            onChange={event => setEditingTerminalValue(event.target.value)}
            onClick={event => event.stopPropagation()}
            onDoubleClick={event => event.stopPropagation()}
            onBlur={commitRenameTerminal}
            onKeyDown={event => {
              event.stopPropagation();
              if (event.key === 'Enter') {
                event.preventDefault();
                commitRenameTerminal();
              } else if (event.key === 'Escape') {
                event.preventDefault();
                setEditingTerminal(null);
              }
            }}
            aria-label={trans.__('Rename terminal')}
          />
        ) : (
          <span className="jp-TerminalSidebar-itemText">
            <span className="jp-TerminalSidebar-itemTitle">{displayTitle}</span>
            <span
              className={[
                'jp-TerminalSidebar-itemMeta',
                agentState === 'needs_attention' ? 'jp-mod-attention' : '',
                agentState === 'error' ? 'jp-mod-error' : '',
                agentState === 'done' ? 'jp-mod-done' : ''
              ]
                .filter(Boolean)
                .join(' ')}
            >
              {metaLabel}
            </span>
          </span>
        )}

        {!isEditing && (
          <span
            className="jp-TerminalSidebar-itemActions"
            draggable={false}
            onMouseDown={event => event.stopPropagation()}
            onClick={event => event.stopPropagation()}
          >
            <button
              type="button"
              className="jp-TerminalSidebar-microBtn"
              title={trans.__('Split Right alongside active pane')}
              aria-label={trans.__('Split Right alongside active pane')}
              onClick={() => actions.openTerminal(name, 'split-right')}
            >
              <SplitRightGlyph />
            </button>
            <button
              type="button"
              className="jp-TerminalSidebar-microBtn"
              title={trans.__('Pin terminal')}
              aria-label={trans.__('Pin terminal')}
              onClick={() => model.pinTerminal(name)}
            >
              <PinGlyph filled={false} />
            </button>
            <button
              type="button"
              className="jp-TerminalSidebar-microBtn"
              title={trans.__('Rename terminal')}
              aria-label={trans.__('Rename terminal')}
              onClick={() => beginRenameTerminal(name)}
            >
              <editIcon.react tag="span" height="13px" width="13px" />
            </button>
            <button
              type="button"
              className="jp-TerminalSidebar-microBtn jp-mod-danger"
              title={trans.__('Shut down terminal')}
              aria-label={trans.__('Shut down terminal')}
              onClick={() => void actions.shutdownTerminal(name)}
            >
              <closeIcon.react tag="span" height="13px" width="13px" />
            </button>
          </span>
        )}
      </div>
    );
  };

  // --- Render a pinned favorite card (Arc top Favorites/Pinned grid) ---
  const renderPinnedCard = (name: string, index: number) => {
    const status = actions.getStatus(name);
    const agentInfo = actions.getAgentInfo?.(name);
    const displayTitle = formatCleanTitle(
      name,
      model.getDisplayTitle(name),
      agentInfo?.nodeId
    );
    const isEditing = editingTerminal === name;
    const isDragging =
      dragPayload?.kind === 'terminal' && dragPayload.name === name;
    const isDropTarget =
      dropIndicator?.zone === 'pinned' && dropIndicator.index === index;

    return (
      <div
        key={name}
        className={[
          'jp-TerminalSidebar-pinnedCard',
          `jp-mod-${status}`,
          isDragging ? 'jp-mod-dragging' : '',
          isDropTarget ? 'jp-mod-drop-target' : ''
        ]
          .filter(Boolean)
          .join(' ')}
        role="button"
        tabIndex={0}
        draggable={!isEditing}
        onDragStart={event => startTerminalDrag(event, name)}
        onDragEnd={clearDrag}
        onDragOver={event => {
          if (dragPayloadRef.current?.kind !== 'terminal') {
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          event.dataTransfer.dropEffect = 'move';
          setDropIndicator({ zone: 'pinned', index });
        }}
        onDrop={event => {
          if (
            dragPayloadRef.current?.kind !== 'terminal' &&
            !event.dataTransfer.types.includes(TERMINAL_MIME)
          ) {
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          executeDropTerminal({ zone: 'pinned', index }, event.dataTransfer);
        }}
        onClick={event => {
          if (!isEditing) {
            if (event.altKey) {
              event.preventDefault();
              actions.openTerminal(
                name,
                event.shiftKey ? 'split-bottom' : 'split-right'
              );
            } else {
              actions.openTerminal(name);
            }
          }
        }}
        onDoubleClick={event => {
          event.stopPropagation();
          beginRenameTerminal(name);
        }}
        onContextMenu={event =>
          openContextMenu(event, { kind: 'terminal', name })
        }
        onKeyDown={event => {
          if (isEditing) {
            return;
          }
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            actions.openTerminal(name);
          } else if (event.key === 'F2') {
            event.preventDefault();
            beginRenameTerminal(name);
          }
        }}
        title={`${displayTitle} (#${name})`}
      >
        <div className="jp-TerminalSidebar-pinnedTop">
          <span
            className={`jp-TerminalSidebar-statusDot jp-mod-${status}`}
            aria-hidden="true"
          />
          <span className="jp-TerminalSidebar-pinnedIcon" aria-hidden="true">
            <terminalIcon.react tag="span" height="14px" width="14px" />
          </span>
          <span
            className="jp-TerminalSidebar-pinnedActions"
            draggable={false}
            onMouseDown={event => event.stopPropagation()}
            onClick={event => event.stopPropagation()}
          >
            <button
              type="button"
              className="jp-TerminalSidebar-microBtn"
              title={trans.__('Unpin terminal')}
              aria-label={trans.__('Unpin terminal')}
              onClick={() => model.unpinTerminal(name)}
            >
              <PinGlyph filled={true} />
            </button>
            <button
              type="button"
              className="jp-TerminalSidebar-microBtn jp-mod-danger"
              title={trans.__('Shut down terminal')}
              aria-label={trans.__('Shut down terminal')}
              onClick={() => void actions.shutdownTerminal(name)}
            >
              <closeIcon.react tag="span" height="12px" width="12px" />
            </button>
          </span>
        </div>

        {isEditing ? (
          <input
            ref={renameInputRef}
            className="jp-TerminalSidebar-inlineInput"
            type="text"
            value={editingTerminalValue}
            onChange={event => setEditingTerminalValue(event.target.value)}
            onClick={event => event.stopPropagation()}
            onDoubleClick={event => event.stopPropagation()}
            onBlur={commitRenameTerminal}
            onKeyDown={event => {
              event.stopPropagation();
              if (event.key === 'Enter') {
                event.preventDefault();
                commitRenameTerminal();
              } else if (event.key === 'Escape') {
                event.preventDefault();
                setEditingTerminal(null);
              }
            }}
            aria-label={trans.__('Rename pinned terminal')}
          />
        ) : (
          <div className="jp-TerminalSidebar-pinnedLabel">{displayTitle}</div>
        )}
      </div>
    );
  };

  // --- Render floating MD3 context menu ---
  const renderContextMenu = () => {
    const content = renderContextMenuContent();
    if (!content) {
      return null;
    }
    return typeof document !== 'undefined'
      ? createPortal(content, document.body)
      : content;
  };

  const renderContextMenuContent = () => {
    if (!contextMenu) {
      return null;
    }

    if (contextMenu.kind === 'terminal') {
      const { name } = contextMenu;
      const pinned = model.isPinned(name);
      const currentGroup = model.findGroupOf(name);

      return (
        <div
          className="jp-TerminalSidebar-menu"
          style={{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }}
          role="menu"
        >
          <button
            type="button"
            className="jp-TerminalSidebar-menuItem"
            role="menuitem"
            onClick={() => {
              setContextMenu(null);
              actions.openTerminal(name);
            }}
          >
            {trans.__('Open Terminal')}
          </button>
          <div className="jp-TerminalSidebar-menuDivider" />
          <div className="jp-TerminalSidebar-menuSectionLabel">
            {trans.__('Split Pane')}
          </div>
          <button
            type="button"
            className="jp-TerminalSidebar-menuItem"
            role="menuitem"
            onClick={() => {
              setContextMenu(null);
              actions.openTerminal(name, 'split-right');
            }}
          >
            {trans.__('Open Split Right')}
          </button>
          <button
            type="button"
            className="jp-TerminalSidebar-menuItem"
            role="menuitem"
            onClick={() => {
              setContextMenu(null);
              actions.openTerminal(name, 'split-bottom');
            }}
          >
            {trans.__('Open Split Down')}
          </button>
          <button
            type="button"
            className="jp-TerminalSidebar-menuItem"
            role="menuitem"
            onClick={() => {
              setContextMenu(null);
              actions.openTerminal(name, 'split-left');
            }}
          >
            {trans.__('Open Split Left')}
          </button>
          <button
            type="button"
            className="jp-TerminalSidebar-menuItem"
            role="menuitem"
            onClick={() => {
              setContextMenu(null);
              actions.openTerminal(name, 'split-top');
            }}
          >
            {trans.__('Open Split Up')}
          </button>
          <button
            type="button"
            className="jp-TerminalSidebar-menuItem"
            role="menuitem"
            onClick={() => {
              setContextMenu(null);
              actions.swapTerminalWithActive(name);
            }}
          >
            {trans.__('Swap with Active Pane')}
          </button>
          <button
            type="button"
            className="jp-TerminalSidebar-menuItem"
            role="menuitem"
            onClick={() => {
              setContextMenu(null);
              actions.breakPaneOut(name);
            }}
          >
            {trans.__('Break Pane to Full Tab')}
          </button>
          {actions.openGitDiff && (
            <button
              type="button"
              className="jp-TerminalSidebar-menuItem"
              role="menuitem"
              onClick={() => {
                setContextMenu(null);
                void actions.openGitDiff?.(name);
              }}
            >
              {trans.__('Open Visual Git Diff')}
            </button>
          )}
          {actions.handoffToPane && (
            <button
              type="button"
              className="jp-TerminalSidebar-menuItem"
              role="menuitem"
              onClick={() => {
                setContextMenu(null);
                void actions.handoffToPane?.(name);
              }}
            >
              {trans.__('Send Output to Another Pane…')}
            </button>
          )}
          {actions.configureWatchPane && (
            <button
              type="button"
              className="jp-TerminalSidebar-menuItem"
              role="menuitem"
              onClick={() => {
                setContextMenu(null);
                void actions.configureWatchPane?.(name);
              }}
            >
              {actions.getAgentInfo?.(name)?.isWatching
                ? trans.__('Edit / Stop Watch Mode…')
                : trans.__('Watch Pane (Idle / Keyword Alert)…')}
            </button>
          )}
          {actions.shareTerminal && (
            <button
              type="button"
              className="jp-TerminalSidebar-menuItem"
              role="menuitem"
              onClick={() => {
                setContextMenu(null);
                void actions.shareTerminal?.(name);
              }}
            >
              {trans.__('Share Terminal Link…')}
            </button>
          )}
          {actions.copyReadOnlyContext && (
            <button
              type="button"
              className="jp-TerminalSidebar-menuItem"
              role="menuitem"
              onClick={() => {
                setContextMenu(null);
                void actions.copyReadOnlyContext?.(name);
              }}
            >
              {trans.__('Copy Read-Only Context')}
            </button>
          )}
          {actions.openSiblingShell && (
            <button
              type="button"
              className="jp-TerminalSidebar-menuItem"
              role="menuitem"
              onClick={() => {
                setContextMenu(null);
                void actions.openSiblingShell?.(name);
              }}
            >
              {trans.__('Open Clean Sibling Shell')}
            </button>
          )}
          {actions.previewPortForTerminal && (
            <button
              type="button"
              className="jp-TerminalSidebar-menuItem"
              role="menuitem"
              onClick={() => {
                setContextMenu(null);
                void actions.previewPortForTerminal?.(name);
              }}
            >
              {trans.__('Preview Remote Port…')}
            </button>
          )}
          <div className="jp-TerminalSidebar-menuDivider" />
          <button
            type="button"
            className="jp-TerminalSidebar-menuItem"
            role="menuitem"
            onClick={() => beginRenameTerminal(name)}
          >
            {trans.__('Rename…')}
          </button>
          <button
            type="button"
            className="jp-TerminalSidebar-menuItem"
            role="menuitem"
            onClick={() => {
              setContextMenu(null);
              if (pinned) {
                model.unpinTerminal(name);
              } else {
                model.pinTerminal(name);
              }
            }}
          >
            {pinned
              ? trans.__('Unpin from Favorites')
              : trans.__('Pin to Favorites')}
          </button>
          <button
            type="button"
            className="jp-TerminalSidebar-menuItem"
            role="menuitem"
            onClick={() => {
              setContextMenu(null);
              void actions.reconnectTerminal(name);
            }}
          >
            {trans.__('Reconnect (Keep Output)')}
          </button>
          <button
            type="button"
            className="jp-TerminalSidebar-menuItem"
            role="menuitem"
            onClick={() => {
              setContextMenu(null);
              void actions.refreshTerminal(name);
            }}
          >
            {trans.__('Refresh & Clear')}
          </button>
          <button
            type="button"
            className="jp-TerminalSidebar-menuItem"
            role="menuitem"
            onClick={() => {
              setContextMenu(null);
              void actions.initCondaInTerminal(name);
            }}
          >
            {trans.__('Initialize Conda Shell')}
          </button>

          <div className="jp-TerminalSidebar-menuDivider" />
          <div className="jp-TerminalSidebar-menuSectionLabel">
            {trans.__('Move to Group')}
          </div>

          {groups.map(group => {
            const isCurrent = currentGroup?.id === group.id;
            return (
              <button
                key={group.id}
                type="button"
                className={[
                  'jp-TerminalSidebar-menuItem',
                  isCurrent ? 'jp-mod-selected' : ''
                ]
                  .filter(Boolean)
                  .join(' ')}
                role="menuitem"
                onClick={() => {
                  setContextMenu(null);
                  model.moveTerminal(name, {
                    zone: 'group',
                    groupId: group.id
                  });
                }}
              >
                <span
                  className={`jp-TerminalSidebar-colorDot jp-mod-color-${group.color}`}
                  aria-hidden="true"
                />
                <span>{group.name}</span>
              </button>
            );
          })}

          {(pinned || currentGroup) && (
            <button
              type="button"
              className="jp-TerminalSidebar-menuItem"
              role="menuitem"
              onClick={() => {
                setContextMenu(null);
                model.moveTerminal(name, { zone: 'ungrouped' });
              }}
            >
              {trans.__('Move to Ungrouped')}
            </button>
          )}

          <button
            type="button"
            className="jp-TerminalSidebar-menuItem"
            role="menuitem"
            onClick={() => {
              setContextMenu(null);
              const created = model.createGroup(
                trans.__('Space %1', groups.length + 1)
              );
              model.moveTerminal(name, {
                zone: 'group',
                groupId: created.id
              });
              beginRenameGroup(created);
            }}
          >
            {trans.__('+ New Group with Terminal')}
          </button>

          <div className="jp-TerminalSidebar-menuDivider" />
          <button
            type="button"
            className="jp-TerminalSidebar-menuItem jp-mod-danger"
            role="menuitem"
            onClick={() => {
              setContextMenu(null);
              void actions.shutdownTerminal(name);
            }}
          >
            {trans.__('Shut Down Terminal')}
          </button>
        </div>
      );
    }

    const group = groups.find(g => g.id === contextMenu.groupId);
    if (!group) {
      return null;
    }

    return (
      <div
        className="jp-TerminalSidebar-menu"
        style={{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }}
        role="menu"
      >
        <button
          type="button"
          className="jp-TerminalSidebar-menuItem"
          role="menuitem"
          onClick={() => {
            setContextMenu(null);
            handleCreateTerminal(group.id);
          }}
        >
          {trans.__('New Terminal in Group')}
        </button>
        {group.terminalNames.length > 0 && (
          <button
            type="button"
            className="jp-TerminalSidebar-menuItem"
            role="menuitem"
            onClick={() => {
              setContextMenu(null);
              void actions.tileGroup(group.id);
            }}
          >
            {trans.__('Tile Group in Split Grid')}
          </button>
        )}
        <button
          type="button"
          className="jp-TerminalSidebar-menuItem"
          role="menuitem"
          onClick={() => beginRenameGroup(group)}
        >
          {trans.__('Rename Group…')}
        </button>
        <button
          type="button"
          className="jp-TerminalSidebar-menuItem"
          role="menuitem"
          onClick={() => {
            setContextMenu(null);
            setColorPickerGroupId(prev =>
              prev === group.id ? null : group.id
            );
          }}
        >
          {trans.__('Change Color')}
        </button>
        <div className="jp-TerminalSidebar-menuDivider" />
        <button
          type="button"
          className="jp-TerminalSidebar-menuItem"
          role="menuitem"
          onClick={() => {
            setContextMenu(null);
            model.deleteGroup(group.id, true);
          }}
        >
          {trans.__('Ungroup & Delete Group')}
        </button>
        {group.terminalNames.length > 0 && (
          <button
            type="button"
            className="jp-TerminalSidebar-menuItem jp-mod-danger"
            role="menuitem"
            onClick={() => {
              setContextMenu(null);
              const members = model.deleteGroup(group.id, false);
              void actions.shutdownTerminals(members);
            }}
          >
            {trans.__(
              'Shut Down All in Group (%1)',
              group.terminalNames.length
            )}
          </button>
        )}
      </div>
    );
  };

  const isDraggingTerminal = dragPayload?.kind === 'terminal';

  if (!actions.isAvailable()) {
    return (
      <div ref={rootRef} className="jp-TerminalSidebar">
        <div className="jp-TerminalSidebar-header">
          <div className="jp-TerminalSidebar-headerTitle">
            <span className="jp-TerminalSidebar-titleText">
              {trans.__('Terminals')}
            </span>
          </div>
        </div>
        <div className="jp-TerminalSidebar-body">
          <div className="jp-TerminalSidebar-emptyState">
            <div className="jp-TerminalSidebar-emptyIcon" aria-hidden="true">
              <terminalIcon.react tag="span" height="28px" width="28px" />
            </div>
            <div className="jp-TerminalSidebar-emptyTitle">
              {trans.__('Server Terminals Unavailable')}
            </div>
            <div className="jp-TerminalSidebar-emptyDesc">
              {trans.__(
                'Terminals are disabled or missing on this Jupyter Server. Install jupyter-server-terminals (pip install jupyter-server-terminals) and ensure ServerApp.terminals_enabled is True.'
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }

  const activityActiveCount = (() => {
    if (!actions.getAgentInfo) {
      return 0;
    }
    let count = 0;
    for (const tName of model.getAllTerminalNames()) {
      const st = actions.getAgentInfo(tName).state;
      if (st === 'needs_attention' || st === 'error' || st === 'running') {
        count += 1;
      }
    }
    return count;
  })();

  return (
    <div
      ref={rootRef}
      className="jp-TerminalSidebar"
      data-orbit-ui-theme={uiTheme}
    >
      {/* Header */}
      <div className="jp-TerminalSidebar-header">
        <div className="jp-TerminalSidebar-headerTitle">
          <span className="jp-TerminalSidebar-titleText">
            {trans.__('Terminals')}
          </span>
          <span className="jp-TerminalSidebar-countBadge">{totalCount}</span>
        </div>
        <div className="jp-TerminalSidebar-headerActions">
          <button
            type="button"
            className="jp-TerminalSidebar-newBtn"
            title={trans.__('New Terminal')}
            aria-label={trans.__('New Terminal')}
            disabled={isCreating}
            onClick={event => handleCreateTerminal(null, event)}
          >
            <addIcon.react tag="span" height="14px" width="14px" />
            <span>{trans.__('New')}</span>
          </button>
        </div>
      </div>

      {/* Compact Utility Toolbar (prevents crowding/overlap in narrow sidebars) */}
      <div
        className="jp-TerminalSidebar-toolbar"
        role="toolbar"
        aria-label={trans.__('Terminal Workspace Controls')}
      >
        {actions.openRemoteMachines && (
          <button
            type="button"
            className="jp-TerminalSidebar-toolbarBtn jp-mod-cluster"
            title={trans.__(
              'Cluster & Remote Machines (One-Click Join Command & Multi-Machine Hub)'
            )}
            aria-label={trans.__('Remote Machines (HTTP Hub)')}
            onClick={() => {
              setShowSplitMenu(false);
              setShowPrefs(false);
              void actions.openRemoteMachines?.();
            }}
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.4"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <circle cx="8" cy="8" r="5.8" />
              <path d="M2.4 8h11.2" />
              <path d="M8 2.2c1.6 1.6 2.4 3.6 2.4 5.8S9.6 12.2 8 13.8C6.4 12.2 5.6 10.2 5.6 8S6.4 3.8 8 2.2Z" />
            </svg>
            <span className="jp-TerminalSidebar-toolbarLabel">
              {trans.__('Cluster')}
            </span>
          </button>
        )}
        <div className="jp-TerminalSidebar-toolbarIcons">
          <button
            type="button"
            className={[
              'jp-TerminalSidebar-iconBtn jp-TerminalSidebar-activityBtn',
              viewMode === 'activity' ? 'jp-mod-toggled' : ''
            ]
              .filter(Boolean)
              .join(' ')}
            title={
              viewMode === 'activity'
                ? trans.__('Switch to Spaces View (⇧⌘A)')
                : trans.__(
                    'Activity Mode: Group by Waiting / Working / Done (⇧⌘A)'
                  )
            }
            aria-label={trans.__('Toggle Activity Mode')}
            aria-pressed={viewMode === 'activity'}
            onClick={() =>
              setViewMode(prev => (prev === 'activity' ? 'spaces' : 'activity'))
            }
          >
            <svg
              width="15"
              height="15"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.45"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M1.6 8s2.4-4 6.4-4 6.4 4 6.4 4-2.4 4-6.4 4-6.4-4-6.4-4z" />
              <circle cx="8" cy="8" r="1.9" />
            </svg>
            {activityActiveCount > 0 && (
              <span className="jp-TerminalSidebar-activityBadge">
                {activityActiveCount}
              </span>
            )}
          </button>
          {actions.openAlertSettings && (
            <button
              type="button"
              className="jp-TerminalSidebar-iconBtn"
              title={trans.__(
                'Window Alerts & Webhook Settings (Sound, Tab Flash, Feishu/WeCom)'
              )}
              aria-label={trans.__('Window Alerts & Webhook Settings')}
              onClick={() => {
                setShowSplitMenu(false);
                setShowPrefs(false);
                void actions.openAlertSettings?.();
              }}
            >
              <svg
                width="15"
                height="15"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M8 2a4 4 0 0 0-4 4v2.6L2.8 11h10.4L12 8.6V6a4 4 0 0 0-4-4Z" />
                <path d="M6.4 12.6a1.7 1.7 0 0 0 3.2 0" />
              </svg>
            </button>
          )}
          <button
            type="button"
            className={[
              'jp-TerminalSidebar-iconBtn',
              showSplitMenu || actions.isSyncPanesEnabled()
                ? 'jp-mod-toggled'
                : ''
            ]
              .filter(Boolean)
              .join(' ')}
            title={
              actions.isSyncPanesEnabled()
                ? trans.__('Split Panes & tmux Controls (Sync Panes ON)')
                : trans.__('Split Panes & tmux Controls')
            }
            aria-label={trans.__('Split Pane Layouts')}
            aria-expanded={showSplitMenu}
            onClick={() => {
              setShowSplitMenu(prev => !prev);
              setShowPrefs(false);
            }}
          >
            <SplitGridGlyph />
          </button>
          <button
            type="button"
            className="jp-TerminalSidebar-iconBtn"
            title={trans.__('New Space (Group)')}
            aria-label={trans.__('New Terminal Group')}
            onClick={handleOpenCreateGroup}
          >
            <newFolderIcon.react tag="span" height="15px" width="15px" />
          </button>
          <button
            type="button"
            className={[
              'jp-TerminalSidebar-iconBtn',
              showPrefs ? 'jp-mod-toggled' : ''
            ]
              .filter(Boolean)
              .join(' ')}
            title={trans.__('Terminal UX & Compatibility Settings')}
            aria-label={trans.__('Terminal UX & Compatibility Settings')}
            aria-expanded={showPrefs}
            onClick={() => {
              setShowPrefs(prev => !prev);
              setShowSplitMenu(false);
            }}
          >
            <settingsIcon.react tag="span" height="15px" width="15px" />
          </button>
        </div>
      </div>

      {/* Quick Split Pane Layouts Card */}
      {showSplitMenu && (
        <div
          className="jp-TerminalSidebar-prefsCard jp-TerminalSidebar-splitCard"
          role="region"
          aria-label={trans.__('Split Pane Layouts')}
        >
          <div className="jp-TerminalSidebar-prefsHeader">
            <span className="jp-TerminalSidebar-sectionTitle">
              {trans.__('Split Panes')}
            </span>
            <button
              type="button"
              className="jp-TerminalSidebar-microBtn"
              aria-label={trans.__('Close split layouts')}
              onClick={() => setShowSplitMenu(false)}
            >
              <closeIcon.react tag="span" height="12px" width="12px" />
            </button>
          </div>
          <div className="jp-TerminalSidebar-splitQuickRow">
            <button
              type="button"
              className="jp-TerminalSidebar-splitActionBtn"
              disabled={isCreating}
              onClick={event => {
                setShowSplitMenu(false);
                handleCreateTerminal(null, event, 'split-right');
              }}
            >
              {trans.__('Split Right (⌘D)')}
            </button>
            <button
              type="button"
              className="jp-TerminalSidebar-splitActionBtn"
              disabled={isCreating}
              onClick={event => {
                setShowSplitMenu(false);
                handleCreateTerminal(null, event, 'split-bottom');
              }}
            >
              {trans.__('Split Down (⌘⇧D)')}
            </button>
          </div>
          <div className="jp-TerminalSidebar-splitPresetGrid">
            {(
              [
                { id: '1x2', label: trans.__('1×2 Columns') },
                { id: '2x1', label: trans.__('2×1 Rows') },
                { id: '1+2', label: trans.__('1 + 2 Stack') },
                { id: '2x2', label: trans.__('2×2 Grid') }
              ] as const
            ).map(preset => (
              <button
                key={preset.id}
                type="button"
                className="jp-TerminalSidebar-splitPresetBtn"
                onClick={() => {
                  setShowSplitMenu(false);
                  void actions.applyTilePreset(preset.id);
                }}
              >
                {preset.label}
              </button>
            ))}
          </div>
          <div className="jp-TerminalSidebar-splitSectionLabel">
            {trans.__('tmux Pane Controls')}
          </div>
          <div className="jp-TerminalSidebar-splitPresetGrid">
            <button
              type="button"
              className={[
                'jp-TerminalSidebar-splitActionBtn',
                actions.isSyncPanesEnabled() ? 'jp-mod-sync-on' : ''
              ]
                .filter(Boolean)
                .join(' ')}
              title={trans.__(
                'Broadcast keyboard input to all visible split panes (tmux synchronize-panes)'
              )}
              onClick={() => {
                actions.toggleSyncPanes();
              }}
            >
              {actions.isSyncPanesEnabled()
                ? trans.__('Sync Panes: ON')
                : trans.__('Sync Panes: OFF')}
            </button>
            <button
              type="button"
              className="jp-TerminalSidebar-splitActionBtn"
              title={trans.__(
                'Flash pane numbers 1-9 and press a digit to jump (tmux display-panes)'
              )}
              onClick={() => {
                setShowSplitMenu(false);
                actions.displayPaneNumbers();
              }}
            >
              {trans.__('Pane Numbers (⌥⌘N)')}
            </button>
            <button
              type="button"
              className="jp-TerminalSidebar-splitActionBtn"
              title={trans.__(
                'Swap active pane position with next pane (tmux swap-pane)'
              )}
              onClick={() => {
                actions.swapActivePane(1);
              }}
            >
              {trans.__('Swap Panes')}
            </button>
            <button
              type="button"
              className="jp-TerminalSidebar-splitActionBtn"
              title={trans.__(
                'Rebalance all split divider sizes evenly (tmux select-layout)'
              )}
              onClick={() => {
                actions.equalizePanes();
              }}
            >
              {trans.__('Equalize Sizes')}
            </button>
            <button
              type="button"
              className="jp-TerminalSidebar-splitActionBtn"
              title={trans.__(
                'Cycle visible split layouts (1×2 → 2×1 → 1+2 → 2×2)'
              )}
              onClick={() => {
                void actions.cycleLayout();
              }}
            >
              {trans.__('Cycle Layout')}
            </button>
            <button
              type="button"
              className="jp-TerminalSidebar-splitActionBtn"
              title={trans.__(
                'Detach current split pane back into a full tab (tmux break-pane)'
              )}
              onClick={() => {
                setShowSplitMenu(false);
                actions.breakPaneOut();
              }}
            >
              {trans.__('Break to Tab')}
            </button>
          </div>
          <button
            type="button"
            className="jp-TerminalSidebar-splitActionBtn"
            onClick={() => {
              setShowSplitMenu(false);
              actions.toggleZoomPane();
            }}
          >
            {actions.isPaneZoomed()
              ? trans.__('Restore Split Grid (⌘⇧↵)')
              : trans.__('Zoom Active Pane (⌘⇧↵)')}
          </button>
          <div className="jp-TerminalSidebar-splitSectionLabel">
            {trans.__('Git Worktree & Orchestration')}
          </div>
          <div className="jp-TerminalSidebar-splitPresetGrid">
            {actions.createWorktreeTerminal && (
              <button
                type="button"
                className="jp-TerminalSidebar-splitActionBtn"
                onClick={() => {
                  setShowSplitMenu(false);
                  void actions.createWorktreeTerminal?.(null);
                }}
              >
                {trans.__('+ Git Worktree')}
              </button>
            )}
            {actions.openGitDiff && (
              <button
                type="button"
                className="jp-TerminalSidebar-splitActionBtn"
                onClick={() => {
                  setShowSplitMenu(false);
                  void actions.openGitDiff?.();
                }}
              >
                {trans.__('Visual Git Diff')}
              </button>
            )}
            {actions.emergencyStopAll && (
              <button
                type="button"
                className="jp-TerminalSidebar-splitActionBtn jp-mod-danger"
                title={trans.__(
                  'Send Ctrl+C to all visible terminals to halt runaway loops'
                )}
                onClick={() => {
                  setShowSplitMenu(false);
                  actions.emergencyStopAll?.(null);
                }}
              >
                {trans.__('Stop All (^C)')}
              </button>
            )}
            {(actions.openAlertSettings || actions.requestBrowserNotifications) && (
              <button
                type="button"
                className="jp-TerminalSidebar-splitActionBtn"
                title={trans.__(
                  'Configure Sound, Tab Flash, Done Alerts, OS Notifications & Feishu/WeCom Webhook'
                )}
                onClick={() => {
                  setShowSplitMenu(false);
                  if (actions.openAlertSettings) {
                    void actions.openAlertSettings();
                  } else {
                    void actions.requestBrowserNotifications?.();
                  }
                }}
              >
                {trans.__('Alerts & Webhook…')}
              </button>
            )}
          </div>
          {actions.launchRecipe && (
            <>
              <div className="jp-TerminalSidebar-splitSectionLabel">
                {trans.__('Space Recipes')}
              </div>
              <div className="jp-TerminalSidebar-splitPresetGrid">
                <button
                  type="button"
                  className="jp-TerminalSidebar-splitPresetBtn"
                  title={trans.__(
                    'Create 1 Lead pane + 2 isolated Git Worktree coding panes'
                  )}
                  onClick={() => {
                    setShowSplitMenu(false);
                    void actions.launchRecipe?.('agent-trio');
                  }}
                >
                  {trans.__('Agent Trio (Worktrees)')}
                </button>
                <button
                  type="button"
                  className="jp-TerminalSidebar-splitPresetBtn"
                  title={trans.__('Create a 2×2 Agents + Tests + Logs grid')}
                  onClick={() => {
                    setShowSplitMenu(false);
                    void actions.launchRecipe?.('dev-watch');
                  }}
                >
                  {trans.__('Dev + Watch (2×2)')}
                </button>
                <button
                  type="button"
                  className="jp-TerminalSidebar-splitPresetBtn"
                  title={trans.__(
                    'Create side-by-side Claude + Codex review panes'
                  )}
                  onClick={() => {
                    setShowSplitMenu(false);
                    void actions.launchRecipe?.('dual-review');
                  }}
                >
                  {trans.__('Dual Review (1×2)')}
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {/* Quick Terminal UX & Compatibility Preferences Panel */}
      {showPrefs &&
        (() => {
          const prefs = actions.getPreferences();
          return (
            <div
              className="jp-TerminalSidebar-prefsCard"
              role="region"
              aria-label={trans.__('Terminal Preferences')}
            >
              <div className="jp-TerminalSidebar-prefsHeader">
                <span className="jp-TerminalSidebar-sectionTitle">
                  {trans.__('UI Theme & Safeguards')}
                </span>
                <button
                  type="button"
                  className="jp-TerminalSidebar-microBtn"
                  aria-label={trans.__('Close preferences')}
                  onClick={() => setShowPrefs(false)}
                >
                  <closeIcon.react tag="span" height="12px" width="12px" />
                </button>
              </div>

              <div className="jp-TerminalSidebar-themeRow">
                <span className="jp-TerminalSidebar-prefTitle">
                  {trans.__('Workspace Style')}
                </span>
                <div
                  className="jp-TerminalSidebar-themeSwitch is-grid"
                  role="radiogroup"
                  aria-label={trans.__('Workspace UI Theme')}
                >
                  {(
                    [
                      ['breeze', trans.__('Breeze'), '#0d9488'],
                      ['paper', trans.__('Paper'), '#c25e28'],
                      ['nord', trans.__('Nord'), '#2563eb'],
                      ['sakura', trans.__('Sakura'), '#db2777'],
                      ['rex', trans.__('Rex'), '#64748b'],
                      ['classic', trans.__('Classic'), '#6366f1']
                    ] as const
                  ).map(([id, label, swatch]) => (
                    <button
                      key={id}
                      type="button"
                      role="radio"
                      aria-checked={uiTheme === id}
                      className={[
                        'jp-TerminalSidebar-themeOpt',
                        uiTheme === id ? 'jp-mod-active' : ''
                      ]
                        .filter(Boolean)
                        .join(' ')}
                      onClick={() => handleSelectUiTheme(id)}
                    >
                      <span
                        className="jp-TerminalSidebar-themeDot"
                        style={{ backgroundColor: swatch }}
                        aria-hidden="true"
                      />
                      <span>{label}</span>
                    </button>
                  ))}
                </div>
              </div>

              {actions.openHarnessSetup && (
                <button
                  type="button"
                  className="jp-TerminalSidebar-splitActionBtn"
                  onClick={() => {
                    setShowPrefs(false);
                    void actions.openHarnessSetup?.();
                  }}
                >
                  {trans.__('⚡ One-Click Agent Setup (MCP + Skill)…')}
                </button>
              )}

              {actions.openAgentRouter && (
                <button
                  type="button"
                  className="jp-TerminalSidebar-splitActionBtn"
                  onClick={() => {
                    setShowPrefs(false);
                    void actions.openAgentRouter?.();
                  }}
                >
                  {trans.__('🔀 OrbitSwitch Agent Router…')}
                </button>
              )}

              {actions.restorePreviousSessions && (
                <button
                  type="button"
                  className="jp-TerminalSidebar-splitActionBtn"
                  onClick={() => {
                    setShowPrefs(false);
                    void actions.restorePreviousSessions?.();
                  }}
                >
                  {trans.__('↺ Restore Previous Sessions…')}
                </button>
              )}

              <label className="jp-TerminalSidebar-prefRow">
                <span className="jp-TerminalSidebar-prefText">
                  <span className="jp-TerminalSidebar-prefTitle">
                    {trans.__('Hide terminal dock tabs')}
                  </span>
                  <span className="jp-TerminalSidebar-prefHint">
                    {trans.__('Manage terminal switching only in sidebar')}
                  </span>
                </span>
                <input
                  type="checkbox"
                  checked={model.minimalTabMode}
                  onChange={event =>
                    model.setMinimalTabMode(event.target.checked)
                  }
                />
              </label>

              <label className="jp-TerminalSidebar-prefRow">
                <span className="jp-TerminalSidebar-prefText">
                  <span className="jp-TerminalSidebar-prefTitle">
                    {trans.__('Protect tmux & shell keys')}
                  </span>
                  <span className="jp-TerminalSidebar-prefHint">
                    {trans.__('Ctrl+B, Ctrl+Shift+C/V, Alt+W')}
                  </span>
                </span>
                <input
                  type="checkbox"
                  checked={prefs.interceptShellShortcuts}
                  onChange={event =>
                    void actions.setPreference(
                      'interceptShellShortcuts',
                      event.target.checked
                    )
                  }
                />
              </label>

              <label className="jp-TerminalSidebar-prefRow">
                <span className="jp-TerminalSidebar-prefText">
                  <span className="jp-TerminalSidebar-prefTitle">
                    {trans.__('Confirm tab close (Ctrl+W)')}
                  </span>
                  <span className="jp-TerminalSidebar-prefHint">
                    {trans.__('Prompt before closing active terminals')}
                  </span>
                </span>
                <input
                  type="checkbox"
                  checked={prefs.confirmBeforeClose}
                  onChange={event =>
                    void actions.setPreference(
                      'confirmBeforeClose',
                      event.target.checked
                    )
                  }
                />
              </label>

              <label className="jp-TerminalSidebar-prefRow">
                <span className="jp-TerminalSidebar-prefText">
                  <span className="jp-TerminalSidebar-prefTitle">
                    {trans.__('Option/Alt-drag selects text')}
                  </span>
                  <span className="jp-TerminalSidebar-prefHint">
                    {trans.__('Bypass tmux mouse reporting')}
                  </span>
                </span>
                <input
                  type="checkbox"
                  checked={prefs.macOptionClickForcesSelection}
                  onChange={event =>
                    void actions.setPreference(
                      'macOptionClickForcesSelection',
                      event.target.checked
                    )
                  }
                />
              </label>

              <label className="jp-TerminalSidebar-prefRow">
                <span className="jp-TerminalSidebar-prefText">
                  <span className="jp-TerminalSidebar-prefTitle">
                    {trans.__('Copy on select')}
                  </span>
                  <span className="jp-TerminalSidebar-prefHint">
                    {trans.__('Auto-copy highlighted text')}
                  </span>
                </span>
                <input
                  type="checkbox"
                  checked={prefs.copyOnSelect}
                  onChange={event =>
                    void actions.setPreference(
                      'copyOnSelect',
                      event.target.checked
                    )
                  }
                />
              </label>

              <label className="jp-TerminalSidebar-prefRow">
                <span className="jp-TerminalSidebar-prefText">
                  <span className="jp-TerminalSidebar-prefTitle">
                    {trans.__('Vim-friendly Ctrl+V')}
                  </span>
                  <span className="jp-TerminalSidebar-prefHint">
                    {trans.__('Use Ctrl+Shift+V to paste')}
                  </span>
                </span>
                <input
                  type="checkbox"
                  checked={!prefs.pasteWithCtrlV}
                  onChange={event =>
                    void actions.setPreference(
                      'pasteWithCtrlV',
                      !event.target.checked
                    )
                  }
                />
              </label>

              <label className="jp-TerminalSidebar-prefRow">
                <span className="jp-TerminalSidebar-prefText">
                  <span className="jp-TerminalSidebar-prefTitle">
                    {trans.__('Connection keepalive (30s)')}
                  </span>
                  <span className="jp-TerminalSidebar-prefHint">
                    {trans.__('Prevents 2h proxy idle drops')}
                  </span>
                </span>
                <input
                  type="checkbox"
                  checked={prefs.keepAliveInterval > 0}
                  onChange={event =>
                    void actions.setPreference(
                      'keepAliveInterval',
                      event.target.checked ? 30 : 0
                    )
                  }
                />
              </label>

              <div className="jp-TerminalSidebar-prefRenderer">
                <span className="jp-TerminalSidebar-prefTitle">
                  {trans.__('PTY Resize')}
                </span>
                <div className="jp-TerminalSidebar-segmented">
                  {(
                    [
                      { id: 'follow-active', label: trans.__('Active') },
                      { id: 'passive', label: trans.__('No Resize') },
                      { id: 'always', label: trans.__('Always') }
                    ] as const
                  ).map(option => (
                    <button
                      key={option.id}
                      type="button"
                      className={[
                        'jp-TerminalSidebar-segBtn',
                        prefs.resizeMode === option.id ? 'jp-mod-selected' : ''
                      ]
                        .filter(Boolean)
                        .join(' ')}
                      title={
                        option.id === 'follow-active'
                          ? trans.__(
                              'Only resize server PTY from the focused tab (stops multi-user/multi-screen resize fighting)'
                            )
                          : option.id === 'passive'
                            ? trans.__(
                                'Never resize the server PTY from this browser (view-only geometry)'
                              )
                            : trans.__(
                                'Always resize server PTY on viewport change'
                              )
                      }
                      onClick={() =>
                        void actions.setPreference('resizeMode', option.id)
                      }
                    >
                      {option.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="jp-TerminalSidebar-prefRenderer">
                <span className="jp-TerminalSidebar-prefTitle">
                  {trans.__('Renderer')}
                </span>
                <div className="jp-TerminalSidebar-segmented">
                  {(['auto', 'webgl', 'dom'] as const).map(mode => (
                    <button
                      key={mode}
                      type="button"
                      className={[
                        'jp-TerminalSidebar-segBtn',
                        prefs.renderer === mode ? 'jp-mod-selected' : ''
                      ]
                        .filter(Boolean)
                        .join(' ')}
                      onClick={() =>
                        void actions.setPreference('renderer', mode)
                      }
                    >
                      {mode === 'auto'
                        ? trans.__('Auto')
                        : mode === 'webgl'
                          ? trans.__('WebGL')
                          : trans.__('DOM')}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          );
        })()}

      {/* MD3 Search Pill */}
      <div className="jp-TerminalSidebar-searchRow">
        <div className="jp-TerminalSidebar-searchBox">
          <span className="jp-TerminalSidebar-searchIcon" aria-hidden="true">
            <searchIcon.react tag="span" height="14px" width="14px" />
          </span>
          <input
            type="text"
            className="jp-TerminalSidebar-searchInput"
            placeholder={trans.__('Search terminals or groups…')}
            value={searchQuery}
            onChange={event => setSearchQuery(event.target.value)}
            aria-label={trans.__('Search terminals or groups')}
          />
          {searchQuery && (
            <button
              type="button"
              className="jp-TerminalSidebar-microBtn"
              title={trans.__('Clear search')}
              aria-label={trans.__('Clear search')}
              onClick={() => setSearchQuery('')}
            >
              <closeIcon.react tag="span" height="12px" width="12px" />
            </button>
          )}
          {!searchQuery && actions.openSessionPicker && (
            <button
              type="button"
              className="jp-TerminalSidebar-pickerKbdBtn"
              title={trans.__('Open Session Picker (⌘K)')}
              aria-label={trans.__('Open Session Picker')}
              onClick={() => actions.openSessionPicker?.()}
            >
              {trans.__('⌘K')}
            </button>
          )}
        </div>
      </div>

      {/* Needs-Attention Jump Banner */}
      {(() => {
        if (!actions.getAgentInfo || !actions.jumpNextAttention) {
          return null;
        }
        const allNames = model.getAllTerminalNames();
        let waitingCount = 0;
        let errorCount = 0;
        for (const tName of allNames) {
          const st = actions.getAgentInfo(tName).state;
          if (st === 'needs_attention') {
            waitingCount += 1;
          } else if (st === 'error') {
            errorCount += 1;
          }
        }
        const totalAlerts = waitingCount + errorCount;
        if (totalAlerts === 0) {
          return null;
        }
        const label =
          waitingCount > 0 && errorCount > 0
            ? trans.__('%1 waiting · %2 error', waitingCount, errorCount)
            : waitingCount > 0
              ? trans.__('%1 waiting for approval', waitingCount)
              : trans.__('%1 terminal error', errorCount);
        return (
          <button
            type="button"
            className={[
              'jp-TerminalSidebar-attentionBanner',
              waitingCount === 0 && errorCount > 0 ? 'jp-mod-error' : ''
            ]
              .filter(Boolean)
              .join(' ')}
            onClick={() => actions.jumpNextAttention?.()}
            title={trans.__('Jump to next Agent needing attention (⌥⌘A)')}
          >
            <span className="jp-TerminalSidebar-attentionDot" />
            <span className="jp-TerminalSidebar-attentionText">{label}</span>
            <span className="jp-TerminalSidebar-attentionCta">
              {trans.__('Jump ⌥⌘A')}
            </span>
          </button>
        );
      })()}

      {/* Inline New Group Creator */}
      {creatingGroup && (
        <div className="jp-TerminalSidebar-createGroupCard">
          <input
            ref={newGroupInputRef}
            type="text"
            className="jp-TerminalSidebar-createGroupInput"
            placeholder={trans.__('Group name (e.g. Agents, Backend)…')}
            value={newGroupName}
            onChange={event => setNewGroupName(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter') {
                event.preventDefault();
                event.stopPropagation();
                handleCommitCreateGroup();
              } else if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                setCreatingGroup(false);
              }
            }}
          />
          <div className="jp-TerminalSidebar-colorRow">
            {TERMINAL_GROUP_COLORS.map(color => (
              <button
                key={color}
                type="button"
                className={[
                  'jp-TerminalSidebar-colorSwatch',
                  `jp-mod-color-${color}`,
                  newGroupColor === color ? 'jp-mod-selected' : ''
                ]
                  .filter(Boolean)
                  .join(' ')}
                title={GROUP_COLOR_LABELS[color]}
                aria-label={GROUP_COLOR_LABELS[color]}
                onClick={() => setNewGroupColor(color)}
              />
            ))}
          </div>
          <div className="jp-TerminalSidebar-createGroupFooter">
            <button
              type="button"
              className="jp-TerminalSidebar-pillBtn"
              onClick={() => setCreatingGroup(false)}
            >
              {trans.__('Cancel')}
            </button>
            <button
              type="button"
              className="jp-TerminalSidebar-pillBtn jp-mod-filled"
              onClick={handleCommitCreateGroup}
            >
              {trans.__('Create')}
            </button>
          </div>
        </div>
      )}

      {/* Scrollable Workspace Body: Activity Mode vs Spaces View */}
      {viewMode === 'activity' ? (
        <div
          className="jp-TerminalSidebar-body jp-TerminalSidebar-activityBody"
          role="region"
          aria-label={trans.__('Activity Mode')}
        >
          {(() => {
            const nowMs = Date.now();
            const q = searchQuery.trim().toLowerCase();
            const allNames = model.getAllTerminalNames().filter(tName => {
              if (!q) {
                return true;
              }
              const info = actions.getAgentInfo?.(tName);
              const hay = [
                model.getDisplayTitle(tName),
                tName,
                info?.nodeName ?? '',
                info?.cwd ?? '',
                info?.summary ?? '',
                info?.foregroundProcess ?? ''
              ]
                .join(' ')
                .toLowerCase();
              return hay.includes(q);
            });

            const waiting: string[] = [];
            const working: string[] = [];
            const done: string[] = [];
            const idle: string[] = [];
            for (const tName of allNames) {
              const st = actions.getAgentInfo?.(tName)?.state ?? 'idle';
              if (st === 'needs_attention' || st === 'error') {
                waiting.push(tName);
              } else if (st === 'running') {
                working.push(tName);
              } else if (st === 'done') {
                done.push(tName);
              } else {
                idle.push(tName);
              }
            }

            const renderActivityGroup = (
              key: string,
              heading: string,
              names: string[],
              tone: 'waiting' | 'working' | 'done' | 'idle'
            ): React.ReactElement | null => {
              if (names.length === 0) {
                return null;
              }
              return (
                <section
                  key={key}
                  className={`jp-TerminalSidebar-activitySection jp-mod-${tone}`}
                >
                  <div className="jp-TerminalSidebar-activityHeading">
                    <span>{heading}</span>
                    <span className="jp-TerminalSidebar-activityCount">
                      {names.length}
                    </span>
                  </div>
                  <div className="jp-TerminalSidebar-activityList">
                    {names.map(tName => {
                      const info = actions.getAgentInfo?.(tName);
                      const prog = info?.programStatus;
                      const status = actions.getStatus(tName);
                      const title =
                        prog?.title || model.getDisplayTitle(tName);
                      const iconKind = resolveProgramIconKind({
                        app: prog?.app,
                        agentKind: info?.agentKind,
                        foregroundProcess: info?.foregroundProcess,
                        title
                      });
                      const groupObj = model.groups.find(g =>
                        g.terminalNames.includes(tName)
                      );
                      const subLabel = [
                        info?.nodeName || (info?.nodeId ? info.nodeId : null),
                        groupObj?.name,
                        info?.cwd ? info.cwd.split('/').pop() : null
                      ]
                        .filter(Boolean)
                        .join(' · ');
                      const pillText =
                        prog?.msg ||
                        info?.summary ||
                        (tone === 'waiting'
                          ? trans.__('Waiting for approval')
                          : info?.foregroundProcess || null);
                      const elapsed = formatElapsedShort(
                        prog?.startedAt ?? info?.stateSince,
                        nowMs
                      );
                      return (
                        <div
                          key={tName}
                          role="button"
                          tabIndex={0}
                          className={[
                            'jp-TerminalSidebar-activityCard',
                            `jp-mod-${status}`,
                            `jp-mod-tone-${tone}`
                          ].join(' ')}
                          onClick={event => {
                            const split = event.altKey
                              ? event.shiftKey
                                ? 'split-bottom'
                                : 'split-right'
                              : undefined;
                            actions.openTerminal(tName, split);
                          }}
                          onContextMenu={event =>
                            openContextMenu(event, {
                              kind: 'terminal',
                              name: tName
                            })
                          }
                          onKeyDown={event => {
                            if (event.key === 'Enter' || event.key === ' ') {
                              event.preventDefault();
                              actions.openTerminal(tName);
                            }
                          }}
                        >
                          <ProgramIconCapsule kind={iconKind} size="md" />
                          <div className="jp-TerminalSidebar-activityContent">
                            <div className="jp-TerminalSidebar-activityTopRow">
                              <span className="jp-TerminalSidebar-activityTitle">
                                {title}
                              </span>
                              <span className="jp-TerminalSidebar-activityRight">
                                {tone === 'working' && (
                                  <span
                                    className="jp-TerminalSidebar-activityDots"
                                    aria-hidden="true"
                                  >
                                    •••
                                  </span>
                                )}
                                {elapsed && (
                                  <span className="jp-TerminalSidebar-activityTime">
                                    {elapsed}
                                  </span>
                                )}
                              </span>
                            </div>
                            {subLabel && (
                              <div className="jp-TerminalSidebar-activitySub">
                                {subLabel}
                              </div>
                            )}
                            {pillText && (
                              <div className="jp-TerminalSidebar-activityPill">
                                {pillText}
                              </div>
                            )}
                            {prog?.progress !== undefined && (
                              <div className="jp-TerminalSidebar-progressTrack">
                                <div
                                  className="jp-TerminalSidebar-progressFill"
                                  style={{ width: `${prog.progress}%` }}
                                />
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </section>
              );
            };

            if (allNames.length === 0) {
              return (
                <div className="jp-TerminalSidebar-empty">
                  {trans.__('No running terminals')}
                </div>
              );
            }

            return (
              <>
                {renderActivityGroup(
                  'waiting',
                  trans.__('Waiting on you'),
                  waiting,
                  'waiting'
                )}
                {renderActivityGroup(
                  'working',
                  trans.__('Working'),
                  working,
                  'working'
                )}
                {renderActivityGroup('done', trans.__('Done'), done, 'done')}
                {renderActivityGroup('idle', trans.__('Idle'), idle, 'idle')}
              </>
            );
          })()}
        </div>
      ) : (
      <div className="jp-TerminalSidebar-body">
        {/* Pinned / Favorites Section */}
        {(visiblePinned.length > 0 || isDraggingTerminal) && (
          <section
            className={[
              'jp-TerminalSidebar-section',
              'jp-TerminalSidebar-pinnedZone',
              dropIndicator?.zone === 'pinned' ? 'jp-mod-drop-active' : ''
            ]
              .filter(Boolean)
              .join(' ')}
            aria-label={trans.__('Pinned Terminals')}
            onDragOver={event => {
              if (dragPayloadRef.current?.kind !== 'terminal') {
                return;
              }
              event.preventDefault();
              event.dataTransfer.dropEffect = 'move';
              setDropIndicator({ zone: 'pinned', index: pinnedNames.length });
            }}
            onDrop={event => {
              if (
                dragPayloadRef.current?.kind !== 'terminal' &&
                !event.dataTransfer.types.includes(TERMINAL_MIME)
              ) {
                return;
              }
              event.preventDefault();
              event.stopPropagation();
              executeDropTerminal(
                {
                  zone: 'pinned',
                  index: pinnedNames.length
                },
                event.dataTransfer
              );
            }}
          >
            <div className="jp-TerminalSidebar-sectionHeader">
              <span className="jp-TerminalSidebar-sectionTitle">
                {trans.__('Pinned')}
              </span>
              {visiblePinned.length > 0 && (
                <span className="jp-TerminalSidebar-sectionCount">
                  {visiblePinned.length}
                </span>
              )}
            </div>
            {visiblePinned.length > 0 ? (
              <div className="jp-TerminalSidebar-pinnedGrid">
                {visiblePinned.map((name, idx) => renderPinnedCard(name, idx))}
              </div>
            ) : (
              <div className="jp-TerminalSidebar-dropHint">
                {trans.__('Drop here to pin terminal')}
              </div>
            )}
          </section>
        )}

        {/* Groups / Spaces Section */}
        {visibleGroups.length > 0 && (
          <section
            className="jp-TerminalSidebar-section"
            aria-label={trans.__('Terminal Groups')}
          >
            <div className="jp-TerminalSidebar-sectionHeader">
              <span className="jp-TerminalSidebar-sectionTitle">
                {trans.__('Spaces')}
              </span>
              <span className="jp-TerminalSidebar-sectionCount">
                {visibleGroups.length}
              </span>
            </div>

            <div className="jp-TerminalSidebar-groupList">
              {visibleGroups.map(
                ({ group, members, forceExpanded }, groupIndex) => {
                  const isExpanded = forceExpanded || !group.collapsed;
                  const isEditingThisGroup = editingGroup === group.id;
                  const isDropOverGroup =
                    dropIndicator?.zone === 'group-header' &&
                    dropIndicator.groupId === group.id;
                  const isGroupReorderTarget =
                    dropIndicator?.zone === 'group-reorder' &&
                    dropIndicator.index === groupIndex;

                  return (
                    <div
                      key={group.id}
                      className={[
                        'jp-TerminalSidebar-group',
                        `jp-mod-color-${group.color}`,
                        isDropOverGroup ? 'jp-mod-drop-active' : '',
                        isGroupReorderTarget ? 'jp-mod-drop-before' : ''
                      ]
                        .filter(Boolean)
                        .join(' ')}
                      onDragOver={event => {
                        if (dragPayloadRef.current?.kind === 'terminal') {
                          event.preventDefault();
                          event.stopPropagation();
                          event.dataTransfer.dropEffect = 'move';
                          setDropIndicator({
                            zone: 'group-header',
                            groupId: group.id
                          });
                        } else if (dragPayloadRef.current?.kind === 'group') {
                          event.preventDefault();
                          event.stopPropagation();
                          event.dataTransfer.dropEffect = 'move';
                          setDropIndicator({
                            zone: 'group-reorder',
                            index: groupIndex
                          });
                        }
                      }}
                      onDrop={event => {
                        if (
                          dragPayloadRef.current?.kind === 'terminal' ||
                          event.dataTransfer.types.includes(TERMINAL_MIME)
                        ) {
                          event.preventDefault();
                          event.stopPropagation();
                          executeDropTerminal(
                            {
                              zone: 'group',
                              groupId: group.id
                            },
                            event.dataTransfer
                          );
                        } else if (
                          dragPayloadRef.current?.kind === 'group' ||
                          event.dataTransfer.types.includes(GROUP_MIME)
                        ) {
                          event.preventDefault();
                          event.stopPropagation();
                          executeDropGroup(groupIndex, event.dataTransfer);
                        }
                      }}
                    >
                      <div
                        className="jp-TerminalSidebar-groupHeader"
                        draggable={!isEditingThisGroup}
                        onDragStart={event => startGroupDrag(event, group.id)}
                        onDragEnd={clearDrag}
                        onClick={() => {
                          if (!isEditingThisGroup) {
                            model.toggleGroupCollapsed(group.id);
                          }
                        }}
                        onDoubleClick={event => {
                          event.stopPropagation();
                          beginRenameGroup(group);
                        }}
                        onContextMenu={event =>
                          openContextMenu(event, {
                            kind: 'group',
                            groupId: group.id
                          })
                        }
                      >
                        <span
                          className="jp-TerminalSidebar-chevron"
                          aria-hidden="true"
                        >
                          {isExpanded ? (
                            <caretDownIcon.react
                              tag="span"
                              height="14px"
                              width="14px"
                            />
                          ) : (
                            <caretRightIcon.react
                              tag="span"
                              height="14px"
                              width="14px"
                            />
                          )}
                        </span>

                        <button
                          type="button"
                          className={`jp-TerminalSidebar-colorDot jp-mod-color-${group.color}`}
                          title={trans.__('Change group color')}
                          aria-label={trans.__('Change group color')}
                          onClick={event => {
                            event.stopPropagation();
                            setColorPickerGroupId(prev =>
                              prev === group.id ? null : group.id
                            );
                          }}
                        />

                        {isEditingThisGroup ? (
                          <input
                            ref={groupInputRef}
                            type="text"
                            className="jp-TerminalSidebar-inlineInput"
                            value={editingGroupValue}
                            onChange={event =>
                              setEditingGroupValue(event.target.value)
                            }
                            onClick={event => event.stopPropagation()}
                            onDoubleClick={event => event.stopPropagation()}
                            onBlur={commitRenameGroup}
                            onKeyDown={event => {
                              event.stopPropagation();
                              if (event.key === 'Enter') {
                                event.preventDefault();
                                commitRenameGroup();
                              } else if (event.key === 'Escape') {
                                event.preventDefault();
                                setEditingGroup(null);
                              }
                            }}
                            aria-label={trans.__('Rename group')}
                          />
                        ) : (
                          <span className="jp-TerminalSidebar-groupName">
                            {group.name}
                          </span>
                        )}

                        <span className="jp-TerminalSidebar-groupCount">
                          {group.terminalNames.length}
                        </span>

                        {!isEditingThisGroup && (
                          <span
                            className="jp-TerminalSidebar-groupActions"
                            draggable={false}
                            onMouseDown={event => event.stopPropagation()}
                            onClick={event => event.stopPropagation()}
                          >
                            {group.terminalNames.length > 0 && (
                              <button
                                type="button"
                                className="jp-TerminalSidebar-microBtn"
                                title={trans.__('Tile group in split grid')}
                                aria-label={trans.__(
                                  'Tile group in split grid'
                                )}
                                onClick={() => void actions.tileGroup(group.id)}
                              >
                                <SplitGridGlyph />
                              </button>
                            )}
                            <button
                              type="button"
                              className="jp-TerminalSidebar-microBtn"
                              title={trans.__('New terminal in group')}
                              aria-label={trans.__('New terminal in group')}
                              disabled={isCreating}
                              onClick={event =>
                                handleCreateTerminal(group.id, event)
                              }
                            >
                              <addIcon.react
                                tag="span"
                                height="13px"
                                width="13px"
                              />
                            </button>
                            <button
                              type="button"
                              className="jp-TerminalSidebar-microBtn"
                              title={trans.__('Group options')}
                              aria-label={trans.__('Group options')}
                              onClick={event =>
                                openContextMenu(event, {
                                  kind: 'group',
                                  groupId: group.id
                                })
                              }
                            >
                              <ellipsesIcon.react
                                tag="span"
                                height="13px"
                                width="13px"
                              />
                            </button>
                          </span>
                        )}
                      </div>

                      {/* Inline color picker */}
                      {colorPickerGroupId === group.id && (
                        <div
                          className="jp-TerminalSidebar-colorPopover"
                          onClick={event => event.stopPropagation()}
                        >
                          {TERMINAL_GROUP_COLORS.map(color => (
                            <button
                              key={color}
                              type="button"
                              className={[
                                'jp-TerminalSidebar-colorSwatch',
                                `jp-mod-color-${color}`,
                                group.color === color ? 'jp-mod-selected' : ''
                              ]
                                .filter(Boolean)
                                .join(' ')}
                              title={GROUP_COLOR_LABELS[color]}
                              aria-label={GROUP_COLOR_LABELS[color]}
                              onClick={() => {
                                model.setGroupColor(group.id, color);
                                setColorPickerGroupId(null);
                              }}
                            />
                          ))}
                        </div>
                      )}

                      {/* Group members */}
                      {isExpanded && (
                        <div className="jp-TerminalSidebar-groupItems">
                          {members.length > 0 ? (
                            members.map((name, idx) =>
                              renderTerminalRow(name, 'group', idx, group.id)
                            )
                          ) : (
                            <div className="jp-TerminalSidebar-groupEmpty">
                              {trans.__('Drag a terminal here or click +')}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                }
              )}
            </div>
          </section>
        )}

        {/* Ungrouped / Today Section: hidden once all terminals are organized into groups */}
        {(visibleUngrouped.length > 0 ||
          totalCount === 0 ||
          isDraggingTerminal ||
          (normalizedQuery &&
            visiblePinned.length === 0 &&
            visibleGroups.length === 0)) && (
          <section
            className={[
              'jp-TerminalSidebar-section',
              'jp-TerminalSidebar-todayZone',
              dropIndicator?.zone === 'ungrouped' ? 'jp-mod-drop-active' : ''
            ]
              .filter(Boolean)
              .join(' ')}
            aria-label={trans.__('Ungrouped Terminals')}
            onDragOver={event => {
              if (dragPayloadRef.current?.kind !== 'terminal') {
                return;
              }
              event.preventDefault();
              event.stopPropagation();
              event.dataTransfer.dropEffect = 'move';
              setDropIndicator({
                zone: 'ungrouped',
                index: ungroupedNames.length
              });
            }}
            onDrop={event => {
              if (
                dragPayloadRef.current?.kind !== 'terminal' &&
                !event.dataTransfer.types.includes(TERMINAL_MIME)
              ) {
                return;
              }
              event.preventDefault();
              event.stopPropagation();
              executeDropTerminal(
                {
                  zone: 'ungrouped',
                  index: ungroupedNames.length
                },
                event.dataTransfer
              );
            }}
          >
            {(visibleUngrouped.length > 0 || isDraggingTerminal) && (
              <div className="jp-TerminalSidebar-sectionHeader">
                <span className="jp-TerminalSidebar-sectionTitle">
                  {trans.__('Ungrouped')}
                </span>
                {visibleUngrouped.length > 0 && (
                  <span className="jp-TerminalSidebar-sectionCount">
                    {visibleUngrouped.length}
                  </span>
                )}
                <span className="jp-TerminalSidebar-sectionSpacer" />
                {visibleUngrouped.length > 0 &&
                  (confirmClearUngrouped ? (
                    <span className="jp-TerminalSidebar-confirmRow">
                      <button
                        type="button"
                        className="jp-TerminalSidebar-confirmBtn is-danger"
                        title={trans.__(
                          'Confirm shutting down all %1 ungrouped terminals',
                          ungroupedNames.length
                        )}
                        onClick={() => {
                          setConfirmClearUngrouped(false);
                          void actions.shutdownTerminals([...ungroupedNames]);
                        }}
                      >
                        {trans.__('Close %1?', ungroupedNames.length)}
                      </button>
                      <button
                        type="button"
                        className="jp-TerminalSidebar-confirmBtn"
                        onClick={() => setConfirmClearUngrouped(false)}
                      >
                        {trans.__('Cancel')}
                      </button>
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="jp-TerminalSidebar-textAction"
                      title={trans.__(
                        'Shut down all %1 ungrouped terminals (asks confirmation)',
                        ungroupedNames.length
                      )}
                      onClick={() => setConfirmClearUngrouped(true)}
                    >
                      {trans.__('Close all')}
                    </button>
                  ))}
                <button
                  type="button"
                  className="jp-TerminalSidebar-microBtn"
                  title={trans.__('New Terminal')}
                  aria-label={trans.__('New Terminal')}
                  disabled={isCreating}
                  onClick={event => handleCreateTerminal(null, event)}
                >
                  <addIcon.react tag="span" height="13px" width="13px" />
                </button>
              </div>
            )}

            {visibleUngrouped.length > 0 ? (
              <div className="jp-TerminalSidebar-list">
                {visibleUngrouped.map((name, idx) =>
                  renderTerminalRow(name, 'ungrouped', idx)
                )}
              </div>
            ) : totalCount === 0 ? (
              <div className="jp-TerminalSidebar-emptyState">
                <div
                  className="jp-TerminalSidebar-emptyIcon"
                  aria-hidden="true"
                >
                  <terminalIcon.react tag="span" height="24px" width="24px" />
                </div>
                <div className="jp-TerminalSidebar-emptyTitle">
                  {trans.__('No Active Terminals')}
                </div>
                <div className="jp-TerminalSidebar-emptyDesc">
                  {trans.__(
                    'Organize sessions with pinned tabs, colored spaces, and instant inline renaming.'
                  )}
                </div>
                <button
                  type="button"
                  className="jp-TerminalSidebar-pillBtn jp-mod-filled"
                  disabled={isCreating}
                  onClick={event => handleCreateTerminal(null, event)}
                >
                  {trans.__('+ New Terminal')}
                </button>
              </div>
            ) : normalizedQuery &&
              visiblePinned.length === 0 &&
              visibleGroups.length === 0 ? (
              <div className="jp-TerminalSidebar-groupEmpty">
                {trans.__('No terminals match "%1"', searchQuery)}
              </div>
            ) : isDraggingTerminal ? (
              <div className="jp-TerminalSidebar-dropHint">
                {trans.__('Drop here to ungroup')}
              </div>
            ) : null}
          </section>
        )}
      </div>
      )}

      {renderContextMenu()}
    </div>
  );
}

/**
 * Lumino ReactWidget hosting the Arc-browser-inspired Terminal Sidebar.
 */
export class TerminalSidebarWidget extends ReactWidget {
  constructor(
    model: TerminalWorkspaceModel,
    actions: ITerminalSidebarActions,
    translator: ITranslator
  ) {
    super();
    this._model = model;
    this._actions = actions;
    this._trans = translator.load('jupyterlab');
    this.id = 'jp-terminal-sidebar';
    this.addClass('jp-TerminalSidebar-widget');
    this.title.icon = terminalIcon;
    this.title.caption = this._trans.__('Terminals');
    this.title.dataset = {
      ...this.title.dataset,
      jpTabLabel: this._trans.__('Terminals')
    };
    this.node.setAttribute('role', 'region');
    this.node.setAttribute('aria-label', this._trans.__('Terminals sidebar'));
  }

  /**
   * Notify the sidebar that external focus/open state changed.
   */
  notifyExternalChange(): void {
    this._externalChanged.emit(undefined);
  }

  /**
   * Trigger inline rename for a specific terminal in the sidebar.
   */
  requestRename(name: string): void {
    this._renameRequest.emit(name);
  }

  /**
   * Open the inline new-group creator in the sidebar.
   */
  requestNewGroup(): void {
    this._newGroupRequest.emit(undefined);
  }

  /**
   * Toggle between Spaces View and Rex-style Activity Mode.
   */
  requestToggleActivityMode(): void {
    this._toggleActivityRequest.emit(undefined);
  }

  protected render(): React.ReactElement {
    return (
      <TerminalSidebarComponent
        model={this._model}
        actions={this._actions}
        externalChanged={this._externalChanged}
        renameRequest={this._renameRequest}
        newGroupRequest={this._newGroupRequest}
        toggleActivityRequest={this._toggleActivityRequest}
        trans={this._trans}
      />
    );
  }

  private _model: TerminalWorkspaceModel;
  private _actions: ITerminalSidebarActions;
  private _trans: TranslationBundle;
  private _externalChanged = new Signal<this, void>(this);
  private _renameRequest = new Signal<this, string>(this);
  private _newGroupRequest = new Signal<this, void>(this);
  private _toggleActivityRequest = new Signal<this, void>(this);
}
