// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.
/**
 * @packageDocumentation
 * @module terminal-extension
 */

import type {
  JupyterFrontEnd,
  JupyterFrontEndPlugin
} from '@jupyterlab/application';
import { ILayoutRestorer } from '@jupyterlab/application';
import {
  Clipboard,
  ICommandPalette,
  InputDialog,
  IThemeManager,
  MainAreaWidget,
  Notification,
  showErrorMessage,
  WidgetTracker
} from '@jupyterlab/apputils';
import { IFileBrowserFactory } from '@jupyterlab/filebrowser';
import { ISearchProviderRegistry } from '@jupyterlab/documentsearch';
import { ILauncher } from '@jupyterlab/launcher';
import { IMainMenu } from '@jupyterlab/mainmenu';
import type { IRunningSessions } from '@jupyterlab/running';
import { IRunningSessionManagers } from '@jupyterlab/running';
import type { Terminal } from '@jupyterlab/services';
import { ISettingRegistry } from '@jupyterlab/settingregistry';
import { IStatusBar, TextItem } from '@jupyterlab/statusbar';
import { IStateDB } from '@jupyterlab/statedb';
import {
  ITerminal,
  ITerminalTracker,
  TerminalWorkspaceModel,
  Terminal as XTerm
} from '@jupyterlab/terminal';
import { ITranslator } from '@jupyterlab/translation';
import {
  copyIcon,
  LabIcon,
  linkIcon,
  pasteIcon,
  refreshIcon,
  TabBarSvg,
  terminalIcon
} from '@jupyterlab/ui-components';
import { VDomRenderer } from '@jupyterlab/ui-components';
import { VDomModel } from '@jupyterlab/ui-components';
import { Throttler } from '@lumino/polling';
import type { ISignal } from '@lumino/signaling';
import { Signal } from '@lumino/signaling';
import type { DockLayout, Title } from '@lumino/widgets';
import { DockPanel, Menu, Widget } from '@lumino/widgets';
// The plugin activates at startup and registers the search provider at once,
// so the module is needed before the application starts.
// eslint-disable-next-line jupyter/prefer-lazy-imports
import { TerminalSearchProvider } from './searchprovider';
import type {
  IAgentDisplayInfo,
  ITerminalPreferences,
  TerminalRecipeId,
  TerminalSplitMode,
  TerminalStatus,
  TerminalTilePreset
} from './terminalsidebar';
// eslint-disable-next-line jupyter/prefer-lazy-imports
import { TerminalSidebarWidget } from './terminalsidebar';
import type {
  IAlertConfig,
  IServerTerminalTelemetry,
  IUiAction
} from './agentapi';
import {
  connectAgentEventsStream,
  createGitWorktree,
  createJupyterTerminal,
  createRemoteNodeTerminal,
  createSiblingTerminal,
  DEFAULT_ALERT_CONFIG,
  fetchAlertConfig,
  fetchSessionRestoreSnapshot,
  fetchSharedTerminalWorkspace,
  fetchTerminalContext,
  fetchTerminalTelemetry,
  fetchUiActions,
  isAgentEventsConnected,
  parseRemoteTerminalName,
  postTerminalStatus,
  restoreSavedSessions,
  saveAlertConfig,
  saveSharedTerminalWorkspace,
  sendAlertWebhook
} from './agentapi';
import type { AgentStudioTab, AgentStudioWidget } from './agentstudio';
import type * as AlertsNS from './alerts';
import type { TabTitleAlertController, WindowAlertKind } from './alerts';
import { SystemStatusWidget } from './systemstatus';
import type { TopologyCanvasWidget } from './topologycanvas';

/**
 * The command IDs used by the terminal plugin.
 */
namespace CommandIDs {
  export const copy = 'terminal:copy';

  export const copyLink = 'terminal:copy-link';

  export const createNew = 'terminal:create-new';

  export const open = 'terminal:open';

  export const refresh = 'terminal:refresh';

  export const increaseFont = 'terminal:increase-font';

  export const decreaseFont = 'terminal:decrease-font';

  export const paste = 'terminal:paste';

  export const setTheme = 'terminal:set-theme';

  export const shutdown = 'terminal:shut-down';

  export const openFolderInTerminal = 'terminal:open-folder-in-terminal';

  export const showSidebar = 'terminal:show-sidebar';

  export const rename = 'terminal:rename';

  export const newGroup = 'terminal:new-group';

  export const toggleMinimalTabs = 'terminal:toggle-minimal-tabs';

  export const reconnect = 'terminal:reconnect';

  export const setRenderer = 'terminal:set-renderer';

  export const splitRight = 'terminal:split-right';

  export const splitDown = 'terminal:split-down';

  export const splitLeft = 'terminal:split-left';

  export const splitUp = 'terminal:split-up';

  export const toggleZoomPane = 'terminal:toggle-zoom-pane';

  export const focusNextPane = 'terminal:focus-next-pane';

  export const focusPrevPane = 'terminal:focus-prev-pane';

  export const tileGroup = 'terminal:tile-group';

  export const tileLayout = 'terminal:tile-layout';

  export const toggleSyncPanes = 'terminal:toggle-sync-panes';

  export const swapPaneNext = 'terminal:swap-pane-next';

  export const swapPanePrev = 'terminal:swap-pane-prev';

  export const equalizePanes = 'terminal:equalize-panes';

  export const cycleLayout = 'terminal:cycle-layout';

  export const breakPane = 'terminal:break-pane';

  export const displayPanes = 'terminal:display-panes';

  export const focusPaneLeft = 'terminal:focus-pane-left';

  export const focusPaneRight = 'terminal:focus-pane-right';

  export const focusPaneUp = 'terminal:focus-pane-up';

  export const focusPaneDown = 'terminal:focus-pane-down';

  export const jumpNextAttention = 'terminal:jump-next-attention';

  export const createWorktree = 'terminal:create-worktree';

  export const openGitDiff = 'terminal:open-git-diff';

  export const emergencyStopAll = 'terminal:emergency-stop-all';

  export const handoffContext = 'terminal:handoff-context';

  export const launchRecipe = 'terminal:launch-recipe';

  export const configureAlerts = 'terminal:configure-alerts';

  export const watchPane = 'terminal:watch-pane';

  export const manageRemoteNodes = 'terminal:manage-remote-nodes';
}

/**
 * The duration in milliseconds to display the escape hint.
 */
const ESCAPE_HINT_DISPLAY_MS = 1500;

const TERMINAL_TITLES_STATE_DB_ID = '@jupyterlab/terminal-extension:titles';

const TERMINAL_WORKSPACE_STATE_DB_ID =
  '@jupyterlab/terminal-extension:workspace';

type TerminalTitleState = Record<string, string>;

const TERMINAL_OPTION_KEYS = new Set<string>(
  Object.keys(ITerminal.defaultOptions)
);

/**
 * The default terminal extension.
 */
const plugin: JupyterFrontEndPlugin<ITerminalTracker> = {
  activate,
  id: '@jupyterlab/terminal-extension:plugin',
  description: 'Adds terminal and provides its tracker.',
  provides: ITerminalTracker,
  requires: [ISettingRegistry, ITranslator],
  optional: [
    IStateDB,
    ICommandPalette,
    ILauncher,
    ILayoutRestorer,
    IMainMenu,
    IThemeManager,
    IRunningSessionManagers,
    ISearchProviderRegistry,
    IStatusBar
  ],
  autoStart: true
};

/**
 * A plugin to add the "Open in Terminal" command to the file browser context menu.
 */
const openFolderInTerminalPlugin: JupyterFrontEndPlugin<void> = {
  id: '@jupyterlab/terminal-extension:open-folder-in-terminal',
  description: 'Adds an "Open in Terminal" command for the file browser.',
  requires: [IFileBrowserFactory, ITranslator, ITerminalTracker],
  autoStart: true,
  activate: (
    app: JupyterFrontEnd,
    fileBrowserFactory: IFileBrowserFactory,
    translator: ITranslator,
    tracker: ITerminalTracker
  ): void => {
    if (!app.serviceManager.terminals.isAvailable()) {
      return;
    }
    const { commands } = app;
    const trans = translator.load('jupyterlab');

    commands.addCommand(CommandIDs.openFolderInTerminal, {
      label: trans.__('Open in Terminal'),
      icon: terminalIcon.bindprops({ stylesheet: 'menuItem' }),
      execute: async () => {
        const { tracker } = fileBrowserFactory;
        const widget = tracker.currentWidget;
        if (!widget) {
          return;
        }

        const items = Array.from(widget.selectedItems());
        if (items.length === 0) {
          return;
        }

        for (const item of items) {
          // Only open a terminal for directories.
          if (item.type !== 'directory') {
            continue;
          }
          try {
            // Open one terminal for each selected directory.
            await commands.execute(CommandIDs.createNew, {
              cwd: item.path
            });
          } catch (error) {
            void showErrorMessage(
              trans.__('Failed to open new terminal'),
              error as Error
            );
          }
        }
      },
      describedBy: {
        args: {
          type: 'object',
          properties: {}
        }
      }
    });
  }
};

/**
 * Export the plugins as default.
 */
export default [plugin, openFolderInTerminalPlugin];

/**
 * Activate the terminal plugin.
 */
function activate(
  app: JupyterFrontEnd,
  settingRegistry: ISettingRegistry,
  translator: ITranslator,
  stateDB: IStateDB | null,
  palette: ICommandPalette | null,
  launcher: ILauncher | null,
  restorer: ILayoutRestorer | null,
  mainMenu: IMainMenu | null,
  themeManager: IThemeManager | null,
  runningSessionManagers: IRunningSessionManagers | null,
  searchRegistry: ISearchProviderRegistry | null,
  statusBar: IStatusBar | null
): ITerminalTracker {
  const trans = translator.load('jupyterlab');
  const { serviceManager, commands } = app;
  const category = trans.__('Terminal');
  const namespace = 'terminal';
  const tracker = new WidgetTracker<MainAreaWidget<ITerminal.ITerminal>>({
    namespace
  });
  const escapeHintStatus = statusBar
    ? new EscapeHintStatus({
        text: trans.__('Press Escape twice to leave terminal focus.')
      })
    : null;
  let clearEscapeHintTimeout: number | null = null;

  if (statusBar && escapeHintStatus) {
    statusBar.registerStatusItem('@jupyterlab/terminal-extension:escape-hint', {
      item: escapeHintStatus,
      align: 'middle',
      rank: 10,
      isActive: () => escapeHintStatus.model.isActive,
      activeStateChanged: escapeHintStatus.model.stateChanged
    });

    const systemStatus = new SystemStatusWidget(
      serviceManager.serverSettings,
      () => {
        void commands.execute(CommandIDs.jumpNextAttention);
      },
      translator
    );
    statusBar.registerStatusItem(
      '@jupyterlab/terminal-extension:system-status',
      {
        item: systemStatus,
        align: 'left',
        rank: 10
      }
    );
  }

  // If server terminals are unavailable, still show the sidebar with a clear
  // diagnostic message instead of silently disappearing.
  if (!serviceManager.terminals.isAvailable()) {
    console.warn(
      'Disabling terminals plugin because they are not available on the server'
    );
    const unavailableModel = new TerminalWorkspaceModel();
    const unavailableSidebar = new TerminalSidebarWidget(
      unavailableModel,
      {
        isAvailable: () => false,
        getStatus: () => 'background',
        getPreferences: () => ({
          interceptShellShortcuts: true,
          confirmBeforeClose: false,
          macOptionClickForcesSelection: true,
          copyOnSelect: false,
          pasteWithCtrlV: true,
          renderer: 'auto',
          keepAliveInterval: 30,
          resizeMode: 'follow-active'
        }),
        setPreference: async () => undefined,
        openTerminal: () => undefined,
        createTerminal: async () => undefined,
        tileGroup: async () => undefined,
        applyTilePreset: async () => undefined,
        toggleZoomPane: () => undefined,
        isPaneZoomed: () => false,
        toggleSyncPanes: () => undefined,
        isSyncPanesEnabled: () => false,
        swapActivePane: () => undefined,
        swapTerminalWithActive: () => undefined,
        equalizePanes: () => undefined,
        cycleLayout: async () => undefined,
        breakPaneOut: () => undefined,
        displayPaneNumbers: () => undefined,
        toggleSidebar: () => undefined,
        reconnectTerminal: async () => undefined,
        refreshTerminal: async () => undefined,
        initCondaInTerminal: async () => undefined,
        shutdownTerminal: async () => undefined,
        shutdownTerminals: async () => undefined,
        renameTerminal: () => undefined
      },
      translator
    );
    if (restorer) {
      restorer.add(unavailableSidebar, 'terminal-sidebar');
    }
    app.shell.add(unavailableSidebar, 'left', { rank: 150, type: 'Terminals' });
    return tracker;
  }

  // Handle state restoration.
  if (restorer) {
    void restorer.restore(tracker, {
      command: CommandIDs.createNew,
      args: widget => ({ name: widget.content.session.name }),
      name: widget => widget.content.session.name
    });
  }

  // The cached terminal options from the setting editor.
  const options: Partial<ITerminal.IOptions> = {};
  let confirmBeforeClose = false;

  const handleBeforeUnload = (event: BeforeUnloadEvent): string | undefined => {
    if (!confirmBeforeClose || tracker.size === 0) {
      return undefined;
    }
    event.preventDefault();
    event.returnValue = '';
    return '';
  };
  window.addEventListener('beforeunload', handleBeforeUnload);

  /**
   * Update the cached option values.
   */
  function updateOptions(settings: ISettingRegistry.ISettings): void {
    // Update the cached options by doing a shallow copy of key/values.
    // This is needed because options is passed and used in addcommand-palette and needs
    // to reflect the current cached values.
    Object.keys(options).forEach(key => {
      Reflect.deleteProperty(options, key);
    });
    const confirmSetting = settings.composite['confirmBeforeClose'];
    confirmBeforeClose =
      typeof confirmSetting === 'boolean' ? confirmSetting : false;
    Object.entries(settings.composite).forEach(([key, value]) => {
      if (Private.isTerminalOption(key)) {
        Object.assign(options, { [key]: value });
      }
    });
  }

  /**
   * Update terminal
   */
  function updateTerminal(widget: MainAreaWidget<ITerminal.ITerminal>): void {
    const terminal = widget.content;
    if (!terminal) {
      return;
    }
    Object.keys(options).forEach((key: keyof ITerminal.IOptions) => {
      terminal.setOption(key, options[key]);
    });
  }

  /**
   * Update the settings of the current tracker instances.
   */
  function updateTracker(): void {
    tracker.forEach(widget => updateTerminal(widget));
  }

  // Fetch the initial state of the settings.
  let notifySettingsChanged: (() => void) | null = null;
  settingRegistry
    .load(plugin.id)
    .then(settings => {
      updateOptions(settings);
      updateTracker();
      notifySettingsChanged?.();
      settings.changed.connect(() => {
        updateOptions(settings);
        updateTracker();
        notifySettingsChanged?.();
      });
    })
    .catch(Private.showErrorMessage);

  // Subscribe to changes in theme. This is needed as the theme
  // is computed dynamically based on the string value and DOM
  // properties.
  const refreshInheritedTerminalThemes = (): void => {
    tracker.forEach(widget => {
      const terminal = widget.content;
      if (terminal.getOption('theme') === 'inherit') {
        terminal.setOption('theme', 'inherit');
      }
    });
  };
  themeManager?.themeChanged.connect(() => {
    window.requestAnimationFrame(() => refreshInheritedTerminalThemes());
  });
  window.addEventListener('orbitterm:ui-theme-changed', () => {
    window.requestAnimationFrame(() => refreshInheritedTerminalThemes());
  });

  const workspaceModel = new TerminalWorkspaceModel();

  const saveWorkspaceThrottler = new Throttler(
    () => {
      const snapshot = workspaceModel.toJSON();
      void saveSharedTerminalWorkspace(
        serviceManager.serverSettings,
        snapshot
      ).catch(reason => {
        console.warn('Failed to save shared terminal workspace state.', reason);
      });
      if (stateDB) {
        void stateDB
          .save(
            TERMINAL_WORKSPACE_STATE_DB_ID,
            snapshot as unknown as Record<string, never>
          )
          .catch(reason => {
            console.warn('Failed to save terminal workspace state.', reason);
          });
      }
    },
    { limit: 300, edge: 'trailing' }
  );

  // Sync terminal widget custom titles and workspace persistence.
  const applyWorkspaceTitlesToWidgets = () => {
    tracker.forEach(widget => {
      const name = widget.content.session.name;
      const desired = workspaceModel.getCustomTitle(name) ?? null;
      if (
        widget.content.setCustomTitle &&
        widget.content.customTitle !== desired
      ) {
        widget.content.setCustomTitle(desired);
      }
    });
  };

  // Sync dock tab bar visibility when Arc Minimal Mode is enabled.
  let syncingDockTabBars = false;
  const syncMinimalDockTabBars = () => {
    if (syncingDockTabBars) {
      return;
    }
    syncingDockTabBars = true;
    try {
      const enabled = workspaceModel.minimalTabMode;
      document.body.classList.toggle('jp-mod-terminal-minimal-tabs', enabled);
      const dockPanel = document.getElementById('jp-main-dock-panel');
      if (dockPanel) {
        const tabBars = dockPanel.querySelectorAll('.lm-DockPanel-tabBar');
        tabBars.forEach(tabBar => {
          const tabs = Array.from(tabBar.querySelectorAll('.lm-TabBar-tab'));
          const allTerminal =
            tabs.length > 0 &&
            tabs.every(tab => tab.classList.contains('jp-Terminal-tab'));
          const shouldHide = enabled && allTerminal;
          if (
            tabBar.classList.contains('jp-mod-arc-terminal-only') !== shouldHide
          ) {
            tabBar.classList.toggle('jp-mod-arc-terminal-only', shouldHide);
          }
        });
      }
    } finally {
      syncingDockTabBars = false;
    }
  };

  let syncPanesEnabled = false;
  let zoomedDock: DockPanel | null = null;
  let savedZoomLayout: DockPanel.ILayoutConfig | null = null;
  let zoomedActiveWidget: Widget | null = null;
  let zoomUnzoomScheduled = false;
  const zoomWatchedWidgets = new Set<Widget>();
  let observedDock: DockPanel | null = null;
  let headerSyncQueued = false;
  const serverTelemetry = new Map<string, IServerTerminalTelemetry>();
  const lastAlertedStamp = new Map<string, number>();
  const stateSinceMap = new Map<
    string,
    { state: ITerminal.AgentState; since: number }
  >();

  const getAgentInfo = (name: string): IAgentDisplayInfo => {
    const widget = tracker.find(w => w.content.session.name === name);
    const telem = serverTelemetry.get(name);
    const localState = widget?.content.agentState ?? 'idle';
    const localSummary = widget?.content.agentSummary ?? null;
    const programStatus = widget?.content.programStatus ?? null;
    const hook = telem?.hook ?? null;

    // Prefer explicit OSC 7501 or Agent hook state when fresh.
    let state: ITerminal.AgentState = localState;
    let summary: string | null = localSummary;
    const agentKind = telem?.agentKind ?? null;
    if (programStatus && programStatus.state !== 'idle') {
      state =
        programStatus.state === 'blocked'
          ? 'needs_attention'
          : programStatus.state === 'working'
            ? 'running'
            : programStatus.state;
      summary = programStatus.msg ?? programStatus.title ?? localSummary;
    } else if (hook && hook.state !== 'idle') {
      state = hook.state;
      summary = hook.summary || localSummary;
    } else if (state === 'idle' && telem?.hasActiveChild && !agentKind) {
      state = 'running';
    }

    const prevSince = stateSinceMap.get(name);
    let stateSince: number | undefined;
    if (state !== 'idle') {
      if (prevSince && prevSince.state === state) {
        stateSince = prevSince.since;
      } else {
        stateSince = programStatus?.startedAt ?? Date.now();
        stateSinceMap.set(name, { state, since: stateSince });
      }
    } else {
      stateSinceMap.delete(name);
    }

    const watchCfg = widget?.content.watchConfig;
    const isWatching = Boolean(watchCfg?.enabled);
    let watchLabel: string | null = null;
    if (isWatching && watchCfg) {
      const parts: string[] = [];
      if (watchCfg.idleSeconds > 0) {
        parts.push(`${watchCfg.idleSeconds}s`);
      }
      if (watchCfg.keywords) {
        const kw = watchCfg.keywords.slice(0, 18);
        parts.push(watchCfg.keywords.length > 18 ? `${kw}…` : kw);
      }
      watchLabel = parts.join(' · ') || trans.__('Watching');
    }

    const parsedRemote = parseRemoteTerminalName(name);
    return {
      state,
      summary,
      foregroundProcess: telem?.foregroundProcess ?? null,
      agentKind,
      cwd: telem?.cwd ?? null,
      branch: telem?.git?.isRepo ? telem.git.branch : undefined,
      added: telem?.git?.isRepo ? telem.git.added : undefined,
      deleted: telem?.git?.isRepo ? telem.git.deleted : undefined,
      isWorktree: telem?.git?.isRepo ? telem.git.isWorktree : undefined,
      isWatching,
      watchLabel,
      nodeId: telem?.nodeId ?? parsedRemote?.nodeId,
      nodeName: telem?.nodeName ?? parsedRemote?.nodeId,
      programStatus,
      stateSince
    };
  };

  const broadcastAgentSummary = (): void => {
    const names = workspaceModel.getAllTerminalNames();
    let running = 0;
    let waiting = 0;
    let error = 0;
    let done = 0;
    for (const n of names) {
      const st = getAgentInfo(n).state;
      if (st === 'running') {
        running += 1;
      } else if (st === 'needs_attention') {
        waiting += 1;
      } else if (st === 'error') {
        error += 1;
      } else if (st === 'done') {
        done += 1;
      }
    }
    window.dispatchEvent(
      new CustomEvent('jlab-agent-summary', {
        detail: { total: names.length, running, waiting, error, done }
      })
    );
    const sideTab = document.querySelector(
      '.lm-TabBar-tab[data-id="jp-terminal-sidebar"]'
    );
    if (sideTab) {
      const alertCount = waiting + error;
      sideTab.classList.toggle('jp-mod-has-attention', alertCount > 0);
      if (alertCount > 0) {
        sideTab.setAttribute('data-attention-count', String(alertCount));
      } else {
        sideTab.removeAttribute('data-attention-count');
      }
    }
  };

  let alertConfig: IAlertConfig = { ...DEFAULT_ALERT_CONFIG };
  let alertsModPromise: Promise<typeof AlertsNS> | null = null;
  let tabTitleAlerts: TabTitleAlertController | null = null;
  const getAlertsModule = (): Promise<typeof AlertsNS> => {
    if (!alertsModPromise) {
      alertsModPromise = import('./alerts');
    }
    return alertsModPromise;
  };
  const ensureTabTitleAlerts = async (): Promise<TabTitleAlertController> => {
    if (!tabTitleAlerts) {
      const mod = await getAlertsModule();
      tabTitleAlerts = new mod.TabTitleAlertController();
      tabTitleAlerts.setFlashEnabled(alertConfig.tabFlashEnabled);
    }
    return tabTitleAlerts;
  };
  void fetchAlertConfig(serviceManager.serverSettings).then(cfg => {
    alertConfig = cfg;
    tabTitleAlerts?.setFlashEnabled(cfg.tabFlashEnabled);
  });

  const alertedPanes = new Set<string>();
  const mutedAlertPanes = new Set<string>();
  const activeToastIds = new Map<string, string>();
  const dismissPaneToasts = (termName: string): void => {
    for (const [key, toastId] of Array.from(activeToastIds.entries())) {
      if (key.startsWith(`${termName}:`)) {
        Notification.dismiss(toastId);
        activeToastIds.delete(key);
      }
    }
  };
  const clearPaneAlertLatch = (
    termName: string,
    options?: { resetCooldown?: boolean; unmute?: boolean }
  ): void => {
    alertedPanes.delete(termName);
    tabTitleAlerts?.clearAlert(termName);
    dismissPaneToasts(termName);
    if (options?.unmute) {
      mutedAlertPanes.delete(termName);
    }
    if (options?.resetCooldown !== false) {
      for (const key of Array.from(lastAlertedStamp.keys())) {
        if (key.startsWith(`${termName}:`)) {
          lastAlertedStamp.delete(key);
        }
      }
    }
  };

  const isPaneVisibleInWindow = (
    widget: MainAreaWidget<ITerminal.ITerminal> | undefined
  ): boolean =>
    Boolean(
      widget &&
        !widget.isDisposed &&
        widget.isVisible &&
        (typeof document === 'undefined' || !document.hidden)
    );

  const triggerWindowAlert = (
    name: string,
    kind: WindowAlertKind,
    summary: string | null,
    snippetOverride?: string
  ): void => {
    if (mutedAlertPanes.has(name)) {
      return;
    }
    const isAutoAgentAlert =
      kind === 'needs_attention' || kind === 'error' || kind === 'done';
    // Alert at most once per pane until the user types in or explicitly
    // acknowledges it (status dots and header pills stay visible).
    if (isAutoAgentAlert && alertedPanes.has(name)) {
      return;
    }
    const now = Date.now();
    const cooldownKey = `${name}:${kind}`;
    const cooldownMs = kind === 'watch' || kind === 'notify' ? 5000 : 60000;
    const prev = lastAlertedStamp.get(cooldownKey) ?? 0;
    if (now - prev < cooldownMs) {
      return;
    }
    lastAlertedStamp.set(cooldownKey, now);
    if (isAutoAgentAlert) {
      alertedPanes.add(name);
    }

    const title = workspaceModel.getDisplayTitle(name);
    const body =
      summary ||
      (kind === 'error'
        ? trans.__('Terminal reported an error')
        : kind === 'done'
          ? trans.__('Task finished — ready for review')
          : kind === 'watch'
            ? trans.__('Watched pane triggered an alert')
            : trans.__('Waiting for your approval or input'));

    const toastKind =
      kind === 'error'
        ? 'error'
        : kind === 'needs_attention'
          ? 'warning'
          : kind === 'done'
            ? 'success'
            : 'info';

    const prevToastId = activeToastIds.get(cooldownKey);
    if (prevToastId) {
      Notification.dismiss(prevToastId);
      activeToastIds.delete(cooldownKey);
    }
    const toastId = Notification.emit(`${title}: ${body}`, toastKind, {
      autoClose: 7500,
      actions: [
        {
          label: trans.__('Mute'),
          caption: trans.__('Silence further popups for this terminal'),
          callback: () => {
            mutedAlertPanes.add(name);
            tabTitleAlerts?.clearAlert(name);
            dismissPaneToasts(name);
          }
        },
        {
          label: trans.__('Jump'),
          callback: () => {
            tabTitleAlerts?.clearAlert(name);
            dismissPaneToasts(name);
            void openOrCreateTerminalWidget(name, 'tab-after');
          }
        }
      ]
    });
    activeToastIds.set(cooldownKey, toastId);

    if (alertConfig.soundEnabled) {
      void getAlertsModule().then(mod => {
        mod.playAlertChime(kind);
      });
    }

    if (alertConfig.tabFlashEnabled) {
      void ensureTabTitleAlerts().then(ctrl => {
        ctrl.markAlert(name, title, body);
      });
    }

    if (
      alertConfig.browserNotifyEnabled &&
      typeof window !== 'undefined' &&
      'Notification' in window &&
      window.Notification.permission === 'granted' &&
      (document.hidden || !document.hasFocus())
    ) {
      try {
        const n = new window.Notification(`${title}`, { body });
        n.onclick = () => {
          window.focus();
          clearPaneAlertLatch(name);
          void openOrCreateTerminalWidget(name, 'tab-after');
        };
      } catch {
        // Ignore OS notification errors.
      }
    }

    if (alertConfig.webhookEnabled && alertConfig.webhookUrl) {
      const widget = findTerminalWidget(name);
      const snippet =
        snippetOverride ?? widget?.content.getRecentOutput?.(8) ?? '';
      void sendAlertWebhook(serviceManager.serverSettings, {
        event: kind,
        terminal: name,
        title,
        summary: body,
        snippet
      });
    }
  };

  const openAlertSettings = async (): Promise<void> => {
    const mod = await getAlertsModule();
    const latest = await fetchAlertConfig(serviceManager.serverSettings);
    alertConfig = latest;
    const updated = await mod.showAlertSettingsDialog(
      latest,
      serviceManager.serverSettings,
      trans,
      requestBrowserNotifications
    );
    if (!updated) {
      return;
    }
    try {
      alertConfig = await saveAlertConfig(
        serviceManager.serverSettings,
        updated
      );
      tabTitleAlerts?.setFlashEnabled(alertConfig.tabFlashEnabled);
      Notification.success(trans.__('Window alert settings saved.'), {
        autoClose: 2500
      });
    } catch (err) {
      Notification.error(
        err instanceof Error
          ? err.message
          : trans.__('Failed to save alert settings.'),
        { autoClose: 4500 }
      );
    }
  };

  const configureWatchPane = async (targetName?: string): Promise<void> => {
    const name =
      targetName ?? tracker.currentWidget?.content.session.name ?? null;
    if (!name) {
      Notification.info(trans.__('Select or open a terminal first.'), {
        autoClose: 2500
      });
      return;
    }
    let widget = findTerminalWidget(name);
    if (!widget) {
      await openOrCreateTerminalWidget(name, 'tab-after');
      widget = findTerminalWidget(name);
    }
    if (!widget?.content.setWatchConfig) {
      return;
    }
    const mod = await getAlertsModule();
    const current = widget.content.watchConfig ?? {
      enabled: false,
      idleSeconds: 10,
      keywords: '',
      oneShot: true
    };
    const next = await mod.showWatchPaneDialog(
      workspaceModel.getDisplayTitle(name),
      current,
      trans
    );
    if (!next) {
      return;
    }
    widget.content.setWatchConfig(next);
    if (next.enabled) {
      Notification.success(
        trans.__(
          'Watching "%1" — will alert you when triggered.',
          workspaceModel.getDisplayTitle(name)
        ),
        { autoClose: 3000 }
      );
    } else {
      Notification.info(
        trans.__(
          'Stopped watching "%1".',
          workspaceModel.getDisplayTitle(name)
        ),
        { autoClose: 2500 }
      );
    }
    scheduleMinimalTabSync();
    notifySidebar();
  };

  const shareTerminal = async (name: string): Promise<void> => {
    const { showShareTerminalDialog } = await import('./share');
    const label = workspaceModel.getDisplayTitle(name);
    await showShareTerminalDialog(
      serviceManager.serverSettings,
      trans,
      name,
      label
    );
  };

  const copyReadOnlyContext = async (name: string): Promise<void> => {
    try {
      const ctx = await fetchTerminalContext(
        serviceManager.serverSettings,
        name,
        8,
        50
      );
      const lines: string[] = [
        `## OrbitTerm Read-Only Context (${ctx.terminal})`,
        `- **Host**: \`${ctx.nodeName ?? ctx.nodeId ?? 'local'}\``,
        `- **CWD**: \`${ctx.cwd ?? '(unknown)'}\``,
        `- **Foreground**: \`${ctx.foregroundProcess ?? 'shell'}\`${ctx.agentKind ? ` (interactive agent: \`${ctx.agentKind}\`)` : ''}`
      ];
      if (ctx.git?.branch) {
        lines.push(
          `- **Git**: \`${ctx.git.branch}\` (${ctx.git.dirty ? 'dirty' : 'clean'})`
        );
        if (ctx.git.diffStat) {
          lines.push('', '### Git Diff Summary', '```', ctx.git.diffStat, '```');
        }
      }
      if (ctx.agentContext?.turns && ctx.agentContext.turns.length > 0) {
        lines.push(
          '',
          `### Recent ${ctx.agentContext.agentKind ?? 'Agent'} Conversation (Read-Only)`
        );
        for (const t of ctx.agentContext.turns) {
          lines.push(`- **${t.role.toUpperCase()}**: ${t.text}`);
        }
      }
      if (ctx.recentOutput) {
        lines.push('', '### Recent Screen Tail', '```', ctx.recentOutput, '```');
      }
      lines.push(
        '',
        `> To execute shell/training commands in this same host & CWD without touching \`${ctx.terminal}\`, use MCP \`orbitterm_run_in_sibling\` or CLI \`jlab sibling ${ctx.terminal} "<cmd>"\`.`
      );
      const md = lines.join('\n');
      Clipboard.copyToSystem(md);
      Notification.success(
        trans.__(
          'Copied read-only context from "%1" (zero PTY writes).',
          workspaceModel.getDisplayTitle(name)
        ),
        { autoClose: 3000 }
      );
    } catch (err) {
      Notification.error(
        err instanceof Error
          ? err.message
          : trans.__('Failed to read terminal context.'),
        { autoClose: 4500 }
      );
    }
  };

  const openSiblingShell = async (name: string): Promise<void> => {
    try {
      const created = await createSiblingTerminal(
        serviceManager.serverSettings,
        name
      );
      const sourceGroup = workspaceModel.groups.find(g =>
        g.terminalNames.includes(name)
      );
      workspaceModel.registerTerminal(
        created.terminal,
        sourceGroup?.id ?? null
      );
      await serviceManager.terminals.refreshRunning();
      await openOrCreateTerminalWidget(created.terminal, 'split-right');
      notifySidebar();
      Notification.success(
        trans.__(
          'Opened clean sibling shell "%1" in %2.',
          created.terminal,
          created.cwd ?? created.nodeId
        ),
        { autoClose: 3000 }
      );
    } catch (err) {
      Notification.error(
        err instanceof Error
          ? err.message
          : trans.__('Failed to open sibling shell.'),
        { autoClose: 4500 }
      );
    }
  };

  const openPortPreview = async (
    termName: string,
    port: number,
    path = '/'
  ): Promise<void> => {
    const parsed = parseRemoteTerminalName(termName);
    const info = getAgentInfo(termName);
    const nodeId = parsed?.nodeId ?? 'local';
    const nodeLabel =
      info.nodeName ?? (nodeId === 'local' ? 'This Machine' : nodeId);
    const { RemotePortPreviewWidget } = await import('./portpreview');
    const preview = new RemotePortPreviewWidget({
      serverSettings: serviceManager.serverSettings,
      trans,
      nodeId,
      nodeLabel,
      port,
      path
    });
    const refWidget =
      findTerminalWidget(termName) ??
      tracker.currentWidget ??
      getVisibleTerminalPanes()[0] ??
      null;
    if (refWidget && !refWidget.isDisposed) {
      app.shell.add(preview, 'main', {
        mode: 'split-right',
        ref: refWidget.id
      });
    } else {
      app.shell.add(preview, 'main');
    }
    app.shell.activateById(preview.id);
  };

  const previewPortForTerminal = async (name: string): Promise<void> => {
    const parsed = parseRemoteTerminalName(name);
    const hostLabel =
      getAgentInfo(name).nodeName ?? parsed?.nodeId ?? trans.__('Local');
    const res = await InputDialog.getText({
      title: trans.__('Preview Port on %1', hostLabel),
      label: trans.__('Localhost port number (e.g. 5173, 6006, 8000):'),
      text: '5173'
    });
    if (!res.button.accept || !res.value) {
      return;
    }
    const raw = res.value.trim();
    const m = /^(\d{2,5})(\/.*)?$/.exec(raw);
    if (!m) {
      Notification.error(trans.__('Enter a valid port number (1-65535).'), {
        autoClose: 3500
      });
      return;
    }
    const portNum = Number(m[1]);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      Notification.error(trans.__('Port must be between 1 and 65535.'), {
        autoClose: 3500
      });
      return;
    }
    await openPortPreview(name, portNum, m[2] || '/');
  };

  const restorePreviousSessions = async (): Promise<void> => {
    try {
      const snap = await fetchSessionRestoreSnapshot(
        serviceManager.serverSettings
      );
      if (snap.restorable.length === 0) {
        Notification.info(
          trans.__(
            'No previous stopped sessions to restore (captured %1 live session(s)).',
            snap.sessions.length
          ),
          { autoClose: 3500 }
        );
        return;
      }
      const res = await restoreSavedSessions(serviceManager.serverSettings, {
        runResume: true
      });
      await serviceManager.terminals.refreshRunning();
      for (const item of res.restored) {
        if (item.terminal) {
          workspaceModel.registerTerminal(item.terminal);
        }
      }
      if (res.restored.length > 0 && res.restored[0].terminal) {
        await openOrCreateTerminalWidget(res.restored[0].terminal, 'tab-after');
      }
      notifySidebar();
      Notification.success(
        trans.__(
          'Restored %1 session(s) in original directories.',
          res.restored.length
        ),
        { autoClose: 4000 }
      );
    } catch (err) {
      Notification.error(
        err instanceof Error
          ? err.message
          : trans.__('Failed to restore previous sessions.'),
        { autoClose: 4500 }
      );
    }
  };

  const openSessionPicker = (): void => {
    const names = workspaceModel.getAllTerminalNames();
    const activeName = tracker.currentWidget?.content.session.name ?? null;
    const entries = names.map(tName => {
      const info = getAgentInfo(tName);
      const parsed = parseRemoteTerminalName(tName);
      const isRemote = Boolean(parsed);
      return {
        name: tName,
        title: info.programStatus?.title || workspaceModel.getDisplayTitle(tName),
        hostId: parsed?.nodeId ?? 'local',
        hostLabel: isRemote
          ? (info.nodeName ?? parsed?.nodeId ?? 'Remote')
          : trans.__('This Machine'),
        isRemote,
        cwd: info.cwd,
        foregroundProcess: info.foregroundProcess,
        agentKind: info.agentKind,
        programApp: info.programStatus?.app ?? null,
        state: info.state,
        summary: info.summary,
        stateSince: info.programStatus?.startedAt ?? info.stateSince,
        isActive: tName === activeName
      };
    });
    entries.sort((a, b) => {
      if (a.isRemote !== b.isRemote) {
        return a.isRemote ? 1 : -1;
      }
      return a.hostId.localeCompare(b.hostId);
    });
    void import('./sessionpicker').then(({ showSessionPickerModal }) => {
      showSessionPickerModal({
        entries,
        trans,
        onSelect: termName => {
          void openOrCreateTerminalWidget(termName);
        },
        onCreateNamed: async title => {
          const widget = (await commands.execute(CommandIDs.createNew, {
            initialCommand: undefined
          })) as MainAreaWidget<ITerminal.ITerminal> | undefined;
          const createdName = widget?.content?.session?.name;
          if (createdName && title.trim()) {
            workspaceModel.renameTerminal(createdName, title.trim());
            notifySidebar();
          }
        },
        onOpenRemoteMachines: openRemoteMachines,
        onRestoreSessions: restorePreviousSessions
      });
    });
  };

  let agentStudioWidget: AgentStudioWidget | null = null;

  const openHarnessSetup = async (
    initialNodeId?: string,
    initialTab?: AgentStudioTab
  ): Promise<void> => {
    if (!agentStudioWidget || agentStudioWidget.isDisposed) {
      const { AgentStudioWidget } = await import('./agentstudio');
      agentStudioWidget = new AgentStudioWidget(
        serviceManager.serverSettings,
        {
          onOpenTerminal: (name: string) => {
            void serviceManager.terminals
              .refreshRunning()
              .catch(() => undefined)
              .then(() => openOrCreateTerminalWidget(name, 'tab-after'))
              .then(() => {
                notifySidebar();
              });
          },
          onLaunchCommand: async (nodeId: string, command: string) => {
            try {
              const created = await createJupyterTerminal(
                serviceManager.serverSettings,
                {
                  node: nodeId || 'local',
                  command
                }
              );
              if (!created.ok || !created.terminal) {
                throw new Error(
                  trans.__('Failed to create terminal for command.')
                );
              }
              await serviceManager.terminals.refreshRunning();
              const opened = await openOrCreateTerminalWidget(
                created.terminal,
                'tab-after'
              );
              if (opened && !opened.isDisposed) {
                app.shell.activateById(opened.id);
              }
              notifySidebar();
            } catch (err) {
              const msg =
                err instanceof Error
                  ? err.message
                  : trans.__('Failed to launch command in terminal.');
              Notification.error(msg, { autoClose: 5000 });
              throw err;
            }
          }
        },
        translator
      );
      agentStudioWidget.disposed.connect(() => {
        agentStudioWidget = null;
      });
    }
    if (!agentStudioWidget.isAttached) {
      app.shell.add(agentStudioWidget, 'main');
    }
    // Collapse the outer left sidebar so Agent Studio gets full breathing room
    // instead of showing two competing sidebars side by side.
    const maybeLabShell = app.shell as {
      leftCollapsed?: boolean;
      collapseLeft?: () => void;
    };
    if (
      typeof maybeLabShell.collapseLeft === 'function' &&
      !maybeLabShell.leftCollapsed
    ) {
      maybeLabShell.collapseLeft();
    }
    agentStudioWidget.focusTarget(
      initialNodeId || 'local',
      initialTab ?? (initialNodeId ? 'harnesses' : 'proxy')
    );
    app.shell.activateById(agentStudioWidget.id);
  };

  const openAgentRouter = async (): Promise<void> => {
    const { showAgentRouterDialog } = await import('./agentrouter');
    await showAgentRouterDialog(
      serviceManager.serverSettings,
      trans,
      terminalName => {
        void openOrCreateTerminalWidget(terminalName, 'tab-after');
      }
    );
  };

  const openRemoteMachines = async (): Promise<void> => {
    const { showRemoteMachinesDialog } = await import('./nodes');
    await showRemoteMachinesDialog(serviceManager.serverSettings, trans, {
      onOpenRemoteTerminal: async node => {
        try {
          const created = await createRemoteNodeTerminal(
            serviceManager.serverSettings,
            node.id
          );
          let targetGroup = workspaceModel.groups.find(
            g => g.name.toLowerCase() === node.name.toLowerCase()
          );
          if (!targetGroup) {
            targetGroup = workspaceModel.createGroup(node.name, 'sky');
          }
          workspaceModel.registerTerminal(created.name, targetGroup.id);
          await serviceManager.terminals.refreshRunning();
          await openOrCreateTerminalWidget(created.name, 'tab-after');
          notifySidebar();
          return true;
        } catch (err) {
          Notification.error(
            err instanceof Error
              ? err.message
              : trans.__('Failed to open remote terminal.'),
            { autoClose: 5000 }
          );
          return false;
        }
      },
      onNodesChanged: () => {
        void serviceManager.terminals.refreshRunning().then(() => {
          notifySidebar();
        });
      },
      onOpenHarnessSetup: () => {
        void openHarnessSetup();
      }
    });
  };

  const requestBrowserNotifications = async (): Promise<void> => {
    if (typeof window === 'undefined' || !('Notification' in window)) {
      Notification.info(
        trans.__('Browser notifications are not supported in this browser.'),
        { autoClose: 3500 }
      );
      return;
    }
    const perm = await window.Notification.requestPermission();
    if (perm === 'granted') {
      Notification.success(
        trans.__('OS alerts enabled for Agent approvals & errors.'),
        { autoClose: 3000 }
      );
    } else {
      Notification.warning(
        trans.__('Browser notification permission was not granted.'),
        { autoClose: 3500 }
      );
    }
  };

  const jumpNextAttention = (): void => {
    const names = workspaceModel.getAllTerminalNames();
    const priority = names.filter(n => {
      const st = getAgentInfo(n).state;
      return st === 'needs_attention' || st === 'error';
    });
    const fallbackDone = names.filter(n => getAgentInfo(n).state === 'done');
    const candidates = priority.length > 0 ? priority : fallbackDone;
    if (candidates.length === 0) {
      Notification.info(trans.__('No Agents waiting for attention.'), {
        autoClose: 2200
      });
      return;
    }
    const activeName = tracker.currentWidget?.content.session.name;
    const idx = activeName ? candidates.indexOf(activeName) : -1;
    const nextName = candidates[(idx + 1) % candidates.length];
    void openOrCreateTerminalWidget(nextName, 'tab-after');
  };

  const openGitDiffForTerminal = async (name?: string): Promise<void> => {
    const targetName = name ?? tracker.currentWidget?.content.session.name;
    if (targetName && parseRemoteTerminalName(targetName)) {
      Notification.info(
        trans.__(
          'Visual Git Diff is currently only available for local Hub terminals. Run `git diff` in the remote terminal.'
        ),
        { autoClose: 4000 }
      );
      return;
    }
    const { VisualDiffWidget } = await import('./diffviewer');
    const cwd =
      (targetName ? serverTelemetry.get(targetName)?.cwd : null) ?? '';
    const diffWidget = new VisualDiffWidget(
      cwd,
      serviceManager.serverSettings,
      translator
    );
    const refWidget =
      (targetName ? findTerminalWidget(targetName) : null) ??
      tracker.currentWidget ??
      app.shell.currentWidget;
    app.shell.add(diffWidget, 'main', {
      mode: refWidget ? 'split-right' : 'tab-after',
      ref: refWidget?.id
    });
    app.shell.activateById(diffWidget.id);
  };

  const createWorktreeTerminal = async (
    groupId?: string | null,
    explicitBranch?: string,
    splitMode?: TerminalSplitMode
  ): Promise<MainAreaWidget<ITerminal.ITerminal> | undefined> => {
    let branch = explicitBranch?.trim() ?? '';
    if (!branch) {
      const result = await InputDialog.getText({
        title: trans.__('New Terminal in Git Worktree'),
        label: trans.__('Branch name (creates isolated worktree folder):'),
        placeholder: trans.__('feat/agent-task'),
        text: `agent/${new Date().toISOString().slice(11, 16).replace(':', '')}`
      });
      if (!result.button.accept || !result.value?.trim()) {
        return undefined;
      }
      branch = result.value.trim();
    }

    const activeName = tracker.currentWidget?.content.session.name;
    const baseCwd =
      (activeName ? serverTelemetry.get(activeName)?.cwd : undefined) ??
      undefined;
    try {
      const wt = await createGitWorktree(
        serviceManager.serverSettings,
        branch,
        baseCwd
      );
      if (groupId !== undefined) {
        workspaceModel.setPendingGroup(groupId);
      }
      const refWidget = tracker.currentWidget ?? app.shell.currentWidget;
      const widget = (await commands.execute(CommandIDs.createNew, {
        cwd: wt.path,
        ...(splitMode ? { mode: splitMode } : {}),
        ...(splitMode && refWidget ? { ref: refWidget.id } : {})
      })) as MainAreaWidget<ITerminal.ITerminal> | undefined;
      if (widget) {
        const termName = widget.content.session.name;
        workspaceModel.renameTerminal(termName, branch);
        Notification.success(
          trans.__('Created isolated worktree "%1" at %2', branch, wt.path),
          { autoClose: 4000 }
        );
      }
      return widget;
    } catch (err) {
      void showErrorMessage(
        trans.__('Failed to Create Git Worktree'),
        err instanceof Error ? err.message : String(err)
      );
      return undefined;
    }
  };

  const emergencyStopAll = (groupId?: string | null): void => {
    const targets: MainAreaWidget<ITerminal.ITerminal>[] = [];
    if (groupId) {
      const group = workspaceModel.groups.find(g => g.id === groupId);
      for (const n of group?.terminalNames ?? []) {
        const w = findTerminalWidget(n);
        if (w && !w.isDisposed) {
          targets.push(w);
        }
      }
    } else {
      targets.push(...getVisibleTerminalPanes());
    }
    for (const w of targets) {
      w.content.session.send({ type: 'stdin', content: ['\x03'] });
    }
    Notification.warning(
      trans.__('Sent Ctrl+C emergency stop to %1 terminal(s).', targets.length),
      { autoClose: 3000 }
    );
  };

  const handoffToPane = async (sourceName?: string): Promise<void> => {
    const srcName = sourceName ?? tracker.currentWidget?.content.session.name;
    if (!srcName) {
      return;
    }
    const srcWidget = findTerminalWidget(srcName);
    const otherNames = workspaceModel
      .getAllTerminalNames()
      .filter(n => n !== srcName);
    if (otherNames.length === 0) {
      Notification.info(
        trans.__('Open at least two terminals to hand off context.'),
        { autoClose: 3000 }
      );
      return;
    }
    const labels = otherNames.map(
      n => `${workspaceModel.getDisplayTitle(n)} (#${n})`
    );
    const picked = await InputDialog.getItem({
      title: trans.__('Send Output Context to Another Pane'),
      label: trans.__('Target terminal pane:'),
      items: labels
    });
    if (!picked.button.accept || !picked.value) {
      return;
    }
    const idx = labels.indexOf(picked.value);
    const targetName = otherNames[idx];
    if (!targetName) {
      return;
    }
    const snippet = srcWidget?.content.getRecentOutput?.(60) ?? '';
    if (!snippet.trim()) {
      Notification.warning(trans.__('Source terminal has no recent output.'), {
        autoClose: 2500
      });
      return;
    }
    const targetWidget = await openOrCreateTerminalWidget(
      targetName,
      'tab-after'
    );
    if (targetWidget && !targetWidget.isDisposed) {
      const header = `# Context from ${workspaceModel.getDisplayTitle(srcName)}:\n`;
      targetWidget.content.paste(`${header}${snippet}\n`);
      targetWidget.content.activate();
      Notification.success(
        trans.__(
          'Sent %1 lines to %2',
          snippet.split('\n').length,
          workspaceModel.getDisplayTitle(targetName)
        ),
        { autoClose: 2500 }
      );
    }
  };

  const launchRecipe = async (recipe: TerminalRecipeId): Promise<void> => {
    ensureUnzoomed();
    const suffix = new Date().toISOString().slice(11, 16).replace(':', '');
    if (recipe === 'agent-trio') {
      const group = workspaceModel.createGroup(`Agents ${suffix}`, 'violet');
      workspaceModel.setPendingGroup(group.id);
      const lead = (await commands.execute(CommandIDs.createNew)) as
        | MainAreaWidget<ITerminal.ITerminal>
        | undefined;
      if (lead) {
        workspaceModel.renameTerminal(lead.content.session.name, 'Lead Agent');
      }
      const wt1 = await createWorktreeTerminal(
        group.id,
        `agent/coder-1-${suffix}`,
        'split-right'
      );
      if (wt1) {
        workspaceModel.renameTerminal(wt1.content.session.name, 'Coder 1');
      }
      const wt2 = await createWorktreeTerminal(
        group.id,
        `agent/coder-2-${suffix}`,
        'split-bottom'
      );
      if (wt2) {
        workspaceModel.renameTerminal(wt2.content.session.name, 'Coder 2');
      }
      await tileGroupTerminals(group.id);
    } else if (recipe === 'dev-watch') {
      const group = workspaceModel.createGroup(`Dev ${suffix}`, 'teal');
      const titles = ['Agent 1', 'Agent 2', 'Tests', 'Logs'];
      for (const title of titles) {
        workspaceModel.setPendingGroup(group.id);
        const w = (await commands.execute(CommandIDs.createNew)) as
          | MainAreaWidget<ITerminal.ITerminal>
          | undefined;
        if (w) {
          workspaceModel.renameTerminal(w.content.session.name, title);
        }
      }
      await tileGroupTerminals(group.id);
    } else {
      const group = workspaceModel.createGroup(`Review ${suffix}`, 'indigo');
      for (const title of ['Builder (Claude)', 'Reviewer (Codex)']) {
        workspaceModel.setPendingGroup(group.id);
        const w = (await commands.execute(CommandIDs.createNew)) as
          | MainAreaWidget<ITerminal.ITerminal>
          | undefined;
        if (w) {
          workspaceModel.renameTerminal(w.content.session.name, title);
        }
      }
      await tileGroupTerminals(group.id);
    }
  };

  const scheduleMinimalTabSync = () => {
    if (headerSyncQueued) {
      return;
    }
    headerSyncQueued = true;
    window.requestAnimationFrame(() => {
      headerSyncQueued = false;
      syncMinimalTabMode();
    });
  };

  const syncMinimalTabMode = () => {
    syncMinimalDockTabBars();
    const current = app.shell.currentWidget;
    const isFullscreen = app.commands.isToggled('application:toggle-zen-mode');
    const zoomed =
      zoomedDock !== null &&
      !zoomedDock.isDisposed &&
      zoomedDock.mode === 'single-document';

    // Identify visible terminal panes and locate the spatial top-left corner
    // ONLY in Full Screen mode (avoiding forced layout reflows in normal mode).
    const visiblePanes: Array<MainAreaWidget<ITerminal.ITerminal>> = [];
    tracker.forEach(widget => {
      if (widget.parent instanceof DockPanel && widget.parent !== observedDock) {
        observedDock?.layoutModified.disconnect(scheduleMinimalTabSync);
        observedDock = widget.parent;
        observedDock.layoutModified.connect(scheduleMinimalTabSync);
      }
      if (!widget.isDisposed && widget.isVisible) {
        visiblePanes.push(widget);
      }
    });

    let topLeftPane: MainAreaWidget<ITerminal.ITerminal> | null = null;
    if (isFullscreen && visiblePanes.length > 0) {
      const positioned = visiblePanes
        .map(widget => ({ widget, rect: widget.node.getBoundingClientRect() }))
        .filter(entry => entry.rect.width > 0 && entry.rect.height > 0);
      const CORNER_ROW_TOLERANCE = 12;
      if (positioned.length > 0) {
        let minTop = Infinity;
        for (const entry of positioned) {
          if (entry.rect.top < minTop) {
            minTop = entry.rect.top;
          }
        }
        const topRow = positioned.filter(
          entry => entry.rect.top - minTop <= CORNER_ROW_TOLERANCE
        );
        topRow.sort((a, b) => a.rect.left - b.rect.left);
        topLeftPane = topRow[0].widget;
      } else {
        topLeftPane = visiblePanes[0];
      }
    }

    const visibleCount = visiblePanes.length;

    tracker.forEach(widget => {
      const isFocused = current === widget;
      const tName = widget.content.session.name;
      const agent = getAgentInfo(tName);
      widget.toggleClass('jp-Terminal-paneFocused', isFocused);
      widget.toggleClass(
        'jp-Terminal-paneUnfocused',
        visibleCount > 1 && !isFocused
      );
      widget.toggleClass(
        'jp-Terminal-paneAttention',
        agent.state === 'needs_attention'
      );
      widget.toggleClass('jp-Terminal-paneError', agent.state === 'error');
      widget.toggleClass(
        'jp-Terminal-paneSynced',
        syncPanesEnabled && widget.isVisible
      );
      for (const child of widget.contentHeader.widgets) {
        if (child instanceof ArcTerminalHeader) {
          child.setHidden(false);
          child.refresh({
            showSidebarBtn: isFullscreen && widget === topLeftPane,
            showZoomBtn: visibleCount > 1 || zoomed,
            isZoomed: zoomed,
            showFocusDot: visibleCount > 1,
            agent
          });
        }
      }
    });
    broadcastAgentSummary();
  };

  window.addEventListener('resize', scheduleMinimalTabSync);

  let workspaceLoaded = false;
  let lastSavedWorkspaceDigest = '';
  workspaceModel.changed.connect(() => {
    applyWorkspaceTitlesToWidgets();
    scheduleMinimalTabSync();
    if (workspaceLoaded) {
      const digest = JSON.stringify(workspaceModel.toJSON());
      if (digest !== lastSavedWorkspaceDigest) {
        lastSavedWorkspaceDigest = digest;
        void saveWorkspaceThrottler.invoke();
      }
    }
  });

  // Load persisted workspace state (shared server-side first so Spaces/groups
  // survive across browser tabs, `/lab/workspaces/auto-*`, ports, and restarts),
  // then reconcile with live server terminals.
  const workspaceReady = (async () => {
    let loadedState: unknown = null;
    try {
      loadedState = await fetchSharedTerminalWorkspace(
        serviceManager.serverSettings
      );
    } catch {
      // Fallback to per-workspace stateDB if endpoint unavailable.
    }
    if (!loadedState && stateDB) {
      try {
        loadedState = await stateDB.fetch(TERMINAL_WORKSPACE_STATE_DB_ID);
      } catch (reason) {
        console.warn('Failed to load terminal workspace state.', reason);
      }
    }
    if (loadedState) {
      workspaceModel.fromJSON(loadedState);
    }
    await serviceManager.terminals.ready;
    workspaceModel.syncRunning(
      Array.from(serviceManager.terminals.running(), model => model.name)
    );
    lastSavedWorkspaceDigest = JSON.stringify(workspaceModel.toJSON());
    workspaceLoaded = true;
    applyWorkspaceTitlesToWidgets();
    syncMinimalTabMode();
  })();

  serviceManager.terminals.runningChanged.connect((_, models) => {
    void workspaceReady.then(() => {
      const liveNames = models.map(model => model.name);
      workspaceModel.syncRunning(liveNames);
      const liveSet = new Set(liveNames);
      for (const key of Array.from(lastAlertedStamp.keys())) {
        const termName = key.split(':', 1)[0];
        if (!liveSet.has(termName)) {
          lastAlertedStamp.delete(key);
          alertedPanes.delete(termName);
          tabTitleAlerts?.clearAlert(termName);
        }
      }
      for (const alertedName of Array.from(alertedPanes)) {
        if (!liveSet.has(alertedName)) {
          alertedPanes.delete(alertedName);
        }
      }
    });
  });

  // Observe main dock panel mutations so minimal tab bar state stays accurate
  // without touching terminal content headers.
  let dockSyncQueued = false;
  const dockObserver = new MutationObserver(() => {
    if (!workspaceModel.minimalTabMode || dockSyncQueued) {
      return;
    }
    dockSyncQueued = true;
    window.requestAnimationFrame(() => {
      dockSyncQueued = false;
      syncMinimalDockTabBars();
    });
  });
  void app.restored.then(() => {
    const dockPanel = document.getElementById('jp-main-dock-panel');
    if (dockPanel) {
      // Only observe direct children (.lm-DockPanel-tabBar additions/removals),
      // never subtree mutations inside xterm terminals.
      dockObserver.observe(dockPanel, { childList: true });
    }
    syncMinimalTabMode();
  });

  const findTerminalWidget = (
    name: string
  ): MainAreaWidget<ITerminal.ITerminal> | undefined =>
    tracker.find(value => value.content.session.name === name);

  const getTerminalStatus = (name: string): TerminalStatus => {
    const widget = findTerminalWidget(name);
    if (!widget || widget.isDisposed) {
      return 'background';
    }
    const connStatus = widget.content.session.connectionStatus;
    if (connStatus === 'disconnected') {
      return 'disconnected';
    }
    if (connStatus === 'connecting') {
      return 'reconnecting';
    }
    if (app.shell.currentWidget === widget) {
      return 'focused';
    }
    return 'open';
  };

  let layoutCycleIndex = 0;
  let clearPaneOverlay: (() => void) | null = null;

  const findMainDockPanel = (): DockPanel | null => {
    const candidates: Array<Widget | null | undefined> = [
      app.shell.currentWidget,
      tracker.currentWidget
    ];
    for (const candidate of candidates) {
      if (candidate?.parent instanceof DockPanel) {
        return candidate.parent;
      }
    }
    for (const w of app.shell.widgets('main')) {
      if (w.parent instanceof DockPanel) {
        return w.parent;
      }
    }
    let found: DockPanel | null = null;
    tracker.forEach(w => {
      if (!found && w.parent instanceof DockPanel) {
        found = w.parent;
      }
    });
    return found;
  };

  const getVisibleTerminalPanes = (): MainAreaWidget<ITerminal.ITerminal>[] => {
    const visible: MainAreaWidget<ITerminal.ITerminal>[] = [];
    tracker.forEach(widget => {
      if (widget.isDisposed || !widget.isVisible) {
        return;
      }
      const rect = widget.node.getBoundingClientRect();
      if (rect.width > 20 && rect.height > 20) {
        visible.push(widget);
      }
    });
    return visible.sort((a, b) => {
      const ra = a.node.getBoundingClientRect();
      const rb = b.node.getBoundingClientRect();
      if (Math.abs(ra.top - rb.top) > 24) {
        return ra.top - rb.top;
      }
      return ra.left - rb.left;
    });
  };

  const sanitizeDockAreaConfig = (
    area: DockLayout.AreaConfig | null,
    seen: Set<Widget> = new Set()
  ): DockLayout.AreaConfig | null => {
    if (!area) {
      return null;
    }
    if (area.type === 'tab-area') {
      const prevCurrent =
        area.currentIndex >= 0 && area.currentIndex < area.widgets.length
          ? area.widgets[area.currentIndex]
          : null;
      const widgets: Widget[] = [];
      for (const widget of area.widgets) {
        if (!widget.isDisposed && !seen.has(widget)) {
          seen.add(widget);
          widgets.push(widget);
        }
      }
      if (widgets.length === 0) {
        return null;
      }
      const nextCurrent = prevCurrent ? widgets.indexOf(prevCurrent) : -1;
      const currentIndex =
        nextCurrent >= 0
          ? nextCurrent
          : Math.min(Math.max(0, area.currentIndex), widgets.length - 1);
      return { type: 'tab-area', widgets, currentIndex };
    }
    const children: DockLayout.AreaConfig[] = [];
    const sizes: number[] = [];
    for (let i = 0; i < area.children.length; i++) {
      const child = sanitizeDockAreaConfig(area.children[i], seen);
      if (!child) {
        continue;
      }
      const size = Math.abs(area.sizes[i] ?? 0);
      if (child.type === 'tab-area' || child.orientation !== area.orientation) {
        children.push(child);
        sizes.push(size);
      } else {
        children.push(...child.children);
        sizes.push(...child.sizes);
      }
    }
    if (children.length === 0) {
      return null;
    }
    if (children.length === 1) {
      return children[0];
    }
    const total = sizes.reduce((sum, s) => sum + s, 0);
    const normalizedSizes =
      total > 0
        ? sizes.map(s => s / total)
        : Array.from({ length: children.length }, () => 1 / children.length);
    return {
      type: 'split-area',
      orientation: area.orientation,
      children,
      sizes: normalizedSizes
    };
  };

  let restoreFromZoom: (options?: { preserveSelected?: boolean }) => void;

  const onZoomWidgetDisposed = (sender: Widget): void => {
    zoomWatchedWidgets.delete(sender);
    if (!zoomedDock || zoomedDock.isDisposed) {
      clearZoomState();
      return;
    }
    const wasVisible =
      sender.isVisible ||
      app.shell.currentWidget === sender ||
      sender === zoomedActiveWidget;
    const remainingCount = Array.from(zoomedDock.widgets()).filter(
      w => !w.isDisposed && w !== sender
    ).length;
    if (wasVisible || remainingCount <= 1) {
      if (!zoomUnzoomScheduled) {
        zoomUnzoomScheduled = true;
        // Wait for Widget.dispose() to finish unparenting before restoring.
        queueMicrotask(() => {
          if (zoomUnzoomScheduled && zoomedDock && !zoomedDock.isDisposed) {
            restoreFromZoom({ preserveSelected: false });
          }
        });
      }
    }
  };

  const watchZoomWidgets = (dock: DockPanel): void => {
    for (const widget of dock.widgets()) {
      if (!widget.isDisposed && !zoomWatchedWidgets.has(widget)) {
        zoomWatchedWidgets.add(widget);
        widget.disposed.connect(onZoomWidgetDisposed);
      }
    }
  };

  const onZoomDockLayoutModified = (): void => {
    if (!zoomedDock || zoomedDock.isDisposed) {
      clearZoomState();
      return;
    }
    if (zoomedDock.mode !== 'single-document') {
      clearZoomState();
      syncMinimalTabMode();
      sidebar.notifyExternalChange();
      commands.notifyCommandChanged(CommandIDs.toggleZoomPane);
      return;
    }
    watchZoomWidgets(zoomedDock);
    const currentSelected = zoomedDock.selectedWidgets().next().value;
    if (currentSelected && !currentSelected.isDisposed) {
      zoomedActiveWidget = currentSelected;
    }
  };

  const clearZoomState = (): void => {
    if (zoomedDock && !zoomedDock.isDisposed) {
      zoomedDock.layoutModified.disconnect(onZoomDockLayoutModified);
    }
    for (const widget of zoomWatchedWidgets) {
      widget.disposed.disconnect(onZoomWidgetDisposed);
    }
    zoomWatchedWidgets.clear();
    zoomedDock = null;
    savedZoomLayout = null;
    zoomedActiveWidget = null;
    zoomUnzoomScheduled = false;
  };

  restoreFromZoom = (options?: { preserveSelected?: boolean }): void => {
    const dock = zoomedDock;
    const saved = savedZoomLayout;
    const prevZoomed = zoomedActiveWidget;
    clearZoomState();
    if (!dock || dock.isDisposed) {
      return;
    }
    const liveWidgets = Array.from(dock.widgets()).filter(w => !w.isDisposed);
    const selectedBefore = dock.selectedWidgets().next().value ?? null;
    dock.mode = 'multiple-document';

    // Strip disposed widgets so Lumino cannot resurrect closed panes, and
    // re-attach any live widgets opened while zoomed so their tabs survive.
    const inConfig = new Set<Widget>();
    const sanitizedMain = saved
      ? sanitizeDockAreaConfig(saved.main, inConfig)
      : null;
    const extras = liveWidgets.filter(w => !inConfig.has(w));
    if (sanitizedMain) {
      dock.restoreLayout({ main: sanitizedMain });
      const refWidget =
        Array.from(inConfig).find(w => !w.isDisposed && w.parent === dock) ??
        null;
      for (const extra of extras) {
        if (!extra.isDisposed && !extra.parent) {
          dock.addWidget(
            extra,
            refWidget ? { mode: 'tab-after', ref: refWidget } : { mode: 'tab-after' }
          );
        }
      }
    } else if (liveWidgets.length > 0) {
      const idx =
        selectedBefore && !selectedBefore.isDisposed
          ? Math.max(0, liveWidgets.indexOf(selectedBefore))
          : liveWidgets.length - 1;
      dock.restoreLayout({
        main: {
          type: 'tab-area',
          widgets: liveWidgets,
          currentIndex: idx
        }
      });
    }

    const focusCandidate =
      options?.preserveSelected !== false &&
      selectedBefore &&
      !selectedBefore.isDisposed &&
      selectedBefore.parent === dock
        ? selectedBefore
        : prevZoomed && !prevZoomed.isDisposed && prevZoomed.parent === dock
          ? prevZoomed
          : dock.selectedWidgets().next().value
            ? null
            : (liveWidgets.find(w => !w.isDisposed && w.parent === dock) ??
              null);
    if (focusCandidate) {
      dock.activateWidget(focusCandidate);
    }
    syncMinimalTabMode();
    sidebar.notifyExternalChange();
    commands.notifyCommandChanged(CommandIDs.toggleZoomPane);
  };

  const isPaneZoomed = (): boolean => {
    if (
      zoomedDock &&
      (zoomedDock.isDisposed || zoomedDock.mode !== 'single-document')
    ) {
      clearZoomState();
      return false;
    }
    return zoomedDock !== null && zoomedDock.mode === 'single-document';
  };

  const isSyncPanesEnabled = (): boolean => syncPanesEnabled;

  const toggleSyncPanes = (): void => {
    syncPanesEnabled = !syncPanesEnabled;
    syncMinimalTabMode();
    sidebar.notifyExternalChange();
    commands.notifyCommandChanged(CommandIDs.toggleSyncPanes);
  };

  const toggleZoomPane = (targetWidget?: Widget | null): void => {
    const dock =
      targetWidget?.parent instanceof DockPanel
        ? targetWidget.parent
        : (zoomedDock ?? findMainDockPanel());
    if (!dock) {
      return;
    }
    if (isPaneZoomed() && zoomedDock === dock) {
      restoreFromZoom();
      return;
    }
    if (zoomedDock && zoomedDock !== dock) {
      clearZoomState();
    }
    const active =
      targetWidget ?? tracker.currentWidget ?? app.shell.currentWidget;
    if (!active || active.isDisposed) {
      return;
    }
    savedZoomLayout = dock.saveLayout();
    zoomedDock = dock;
    zoomedActiveWidget = active;
    dock.mode = 'single-document';
    dock.activateWidget(active);
    dock.layoutModified.connect(onZoomDockLayoutModified);
    watchZoomWidgets(dock);
    syncMinimalTabMode();
    sidebar.notifyExternalChange();
    commands.notifyCommandChanged(CommandIDs.toggleZoomPane);
  };

  const ensureUnzoomed = (): void => {
    if (isPaneZoomed()) {
      toggleZoomPane();
    }
  };

  const resolveSplitReference = (
    dock: DockPanel | null,
    excludeWidget?: Widget | null,
    explicitRefId?: string
  ): Widget | null => {
    if (!dock) {
      return null;
    }
    const dockWidgets = Array.from(dock.widgets());
    if (explicitRefId) {
      const matched = dockWidgets.find(
        w => w.id === explicitRefId && w !== excludeWidget
      );
      if (matched) {
        return matched;
      }
    }
    const shellCurrent = app.shell.currentWidget;
    if (
      shellCurrent &&
      shellCurrent !== excludeWidget &&
      dockWidgets.includes(shellCurrent)
    ) {
      return shellCurrent;
    }
    const termCurrent = tracker.currentWidget;
    if (
      termCurrent &&
      termCurrent !== excludeWidget &&
      dockWidgets.includes(termCurrent)
    ) {
      return termCurrent;
    }
    const visibleOther = dockWidgets.find(
      w => w !== excludeWidget && w.isVisible
    );
    if (visibleOther) {
      return visibleOther;
    }
    return dockWidgets.find(w => w !== excludeWidget) ?? null;
  };

  const openOrCreateTerminalWidget = async (
    name: string,
    mode?: TerminalSplitMode | 'tab-after',
    ref?: string
  ): Promise<MainAreaWidget<ITerminal.ITerminal> | undefined> => {
    const existing = findTerminalWidget(name);
    const dock = findMainDockPanel();

    if (existing && !existing.isDisposed) {
      if (mode && mode !== 'tab-after') {
        ensureUnzoomed();
        const targetDock =
          existing.parent instanceof DockPanel ? existing.parent : dock;
        const refWidget = resolveSplitReference(targetDock, existing, ref);
        if (targetDock && refWidget) {
          targetDock.addWidget(existing, { mode, ref: refWidget });
          app.shell.activateById(existing.id);
          existing.content.activate();
          existing.update();
          syncMinimalTabMode();
          return existing;
        }
        // Sole widget in workspace: create a brand-new terminal split beside it
        // so "Open Split Right/Down" never silently no-ops.
        const sourceGroup = workspaceModel.findGroupOf(name);
        if (sourceGroup) {
          workspaceModel.setPendingGroup(sourceGroup.id);
        }
        const created = await commands.execute(CommandIDs.createNew, {
          mode,
          ref: existing.id
        });
        return created instanceof MainAreaWidget
          ? (created as MainAreaWidget<ITerminal.ITerminal>)
          : existing;
      }
      app.shell.activateById(existing.id);
      existing.content.activate();
      return existing;
    }

    const refWidget =
      mode && mode !== 'tab-after'
        ? resolveSplitReference(dock, null, ref)
        : null;
    if (mode && mode !== 'tab-after') {
      ensureUnzoomed();
    }
    const created = await commands.execute(CommandIDs.createNew, {
      name,
      ...(mode ? { mode } : {}),
      ...(refWidget ? { ref: refWidget.id } : ref ? { ref } : {})
    });
    return created instanceof MainAreaWidget
      ? (created as MainAreaWidget<ITerminal.ITerminal>)
      : findTerminalWidget(name);
  };

  const swapWidgetsInLayout = (
    dock: DockPanel,
    widgetA: Widget,
    widgetB: Widget
  ): boolean => {
    if (widgetA === widgetB) {
      return false;
    }
    ensureUnzoomed();
    const layout = dock.saveLayout();
    let swappedCount = 0;
    const visit = (area: DockLayout.AreaConfig | null): void => {
      if (!area) {
        return;
      }
      if (area.type === 'tab-area') {
        for (let i = 0; i < area.widgets.length; i++) {
          if (area.widgets[i] === widgetA) {
            area.widgets[i] = widgetB;
            swappedCount++;
          } else if (area.widgets[i] === widgetB) {
            area.widgets[i] = widgetA;
            swappedCount++;
          }
        }
      } else {
        for (const child of area.children) {
          visit(child);
        }
      }
    };
    visit(layout.main);
    if (swappedCount === 2) {
      const sanitizedMain = sanitizeDockAreaConfig(layout.main);
      if (sanitizedMain) {
        dock.restoreLayout({ main: sanitizedMain });
        app.shell.activateById(widgetA.id);
        syncMinimalTabMode();
        return true;
      }
    }
    return false;
  };

  const swapActivePane = (delta: 1 | -1 = 1): void => {
    const visible = getVisibleTerminalPanes();
    if (visible.length < 2) {
      return;
    }
    const activeIdx = Math.max(
      0,
      visible.findIndex(w => w === app.shell.currentWidget)
    );
    const active = visible[activeIdx];
    const target =
      visible[(activeIdx + delta + visible.length) % visible.length];
    const dock =
      active.parent instanceof DockPanel ? active.parent : findMainDockPanel();
    if (dock && active && target) {
      swapWidgetsInLayout(dock, active, target);
    }
  };

  const swapTerminalWithActive = (name: string): void => {
    const dock = findMainDockPanel();
    const target = findTerminalWidget(name);
    const active =
      tracker.currentWidget ??
      (app.shell.currentWidget instanceof MainAreaWidget
        ? app.shell.currentWidget
        : null);
    if (dock && target && active && target !== active) {
      swapWidgetsInLayout(dock, active, target);
    } else if (!target) {
      void openOrCreateTerminalWidget(name, 'split-right');
    }
  };

  const equalizePanes = (): void => {
    const dock = findMainDockPanel();
    if (!dock) {
      return;
    }
    ensureUnzoomed();
    const layout = dock.saveLayout();
    const normalize = (area: DockLayout.AreaConfig | null): void => {
      if (!area || area.type === 'tab-area') {
        return;
      }
      const count = area.children.length;
      if (count > 0) {
        area.sizes = Array.from({ length: count }, () => 1 / count);
      }
      for (const child of area.children) {
        normalize(child);
      }
    };
    const sanitizedMain = sanitizeDockAreaConfig(layout.main);
    if (!sanitizedMain) {
      return;
    }
    normalize(sanitizedMain);
    dock.restoreLayout({ main: sanitizedMain });
    syncMinimalTabMode();
  };

  const breakPaneOut = (name?: string): void => {
    const dock = findMainDockPanel();
    if (!dock) {
      return;
    }
    const target = name
      ? findTerminalWidget(name)
      : (tracker.currentWidget ?? undefined);
    if (!target || target.isDisposed) {
      return;
    }
    ensureUnzoomed();
    const others = Array.from(dock.widgets()).filter(
      w => !w.isDisposed && w !== target
    );
    if (others.length === 0) {
      return;
    }
    dock.mode = 'multiple-document';
    const layout: DockPanel.ILayoutConfig = {
      main: {
        type: 'tab-area',
        widgets: [...others, target],
        currentIndex: others.length
      }
    };
    dock.restoreLayout(layout);
    app.shell.activateById(target.id);
    target.content.activate();
    syncMinimalTabMode();
    sidebar.notifyExternalChange();
  };

  const focusPaneInDirection = (
    direction: 'left' | 'right' | 'up' | 'down'
  ): void => {
    const visible = getVisibleTerminalPanes();
    if (visible.length <= 1) {
      return;
    }
    const current =
      visible.find(w => w === app.shell.currentWidget) ?? visible[0];
    const cr = current.node.getBoundingClientRect();
    const cx = cr.left + cr.width / 2;
    const cy = cr.top + cr.height / 2;

    let best: MainAreaWidget<ITerminal.ITerminal> | null = null;
    let bestScore = Infinity;

    for (const candidate of visible) {
      if (candidate === current) {
        continue;
      }
      const r = candidate.node.getBoundingClientRect();
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      const dx = x - cx;
      const dy = y - cy;

      let primary: number;
      let secondary: number;
      if (direction === 'left') {
        if (dx >= -10) continue;
        primary = -dx;
        secondary = Math.abs(dy);
      } else if (direction === 'right') {
        if (dx <= 10) continue;
        primary = dx;
        secondary = Math.abs(dy);
      } else if (direction === 'up') {
        if (dy >= -10) continue;
        primary = -dy;
        secondary = Math.abs(dx);
      } else {
        if (dy <= 10) continue;
        primary = dy;
        secondary = Math.abs(dx);
      }

      const score = primary + secondary * 2.2;
      if (score < bestScore) {
        bestScore = score;
        best = candidate;
      }
    }

    if (best) {
      app.shell.activateById(best.id);
      best.content.activate();
    }
  };

  const displayPaneNumbers = (): void => {
    if (clearPaneOverlay) {
      clearPaneOverlay();
    }
    const visible = getVisibleTerminalPanes();
    if (visible.length === 0) {
      return;
    }

    const badges: HTMLElement[] = [];
    const cleanup = (): void => {
      window.clearTimeout(timer);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('mousedown', onPointerDown, true);
      for (const el of badges) {
        el.remove();
      }
      clearPaneOverlay = null;
    };

    const focusByIndex = (idx: number): void => {
      const pane = visible[idx];
      cleanup();
      if (pane && !pane.isDisposed) {
        app.shell.activateById(pane.id);
        pane.content.activate();
      }
    };

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        cleanup();
        return;
      }
      if (/^[1-9]$/.test(event.key)) {
        const idx = Number(event.key) - 1;
        if (idx < visible.length) {
          event.preventDefault();
          event.stopPropagation();
          focusByIndex(idx);
        }
      }
    };

    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target as HTMLElement | null;
      if (!target?.closest('.jp-Terminal-paneIndexBadge')) {
        cleanup();
      }
    };

    visible.forEach((pane, idx) => {
      const rect = pane.node.getBoundingClientRect();
      const badge = document.createElement('button');
      badge.type = 'button';
      badge.className =
        pane === app.shell.currentWidget
          ? 'jp-Terminal-paneIndexBadge jp-mod-current'
          : 'jp-Terminal-paneIndexBadge';
      badge.textContent = String(idx + 1);
      badge.style.left = `${Math.round(rect.left + rect.width / 2)}px`;
      badge.style.top = `${Math.round(rect.top + rect.height / 2)}px`;
      badge.title = workspaceModel.getDisplayTitle(pane.content.session.name);
      badge.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        focusByIndex(idx);
      });
      document.body.appendChild(badge);
      badges.push(badge);
    });

    const timer = window.setTimeout(cleanup, 3500);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('mousedown', onPointerDown, true);
    clearPaneOverlay = cleanup;
  };

  const tileTerminalNames = async (
    names: string[],
    preset?: TerminalTilePreset
  ): Promise<void> => {
    if (names.length === 0) {
      return;
    }
    ensureUnzoomed();
    const first = await openOrCreateTerminalWidget(names[0], 'tab-after');
    if (!first) {
      return;
    }
    if (names.length === 1) {
      return;
    }

    if (preset === '2x1') {
      await openOrCreateTerminalWidget(names[1], 'split-bottom', first.id);
      return;
    }

    if (names.length === 2 || preset === '1x2') {
      await openOrCreateTerminalWidget(names[1], 'split-right', first.id);
      return;
    }

    if (names.length === 3 || preset === '1+2') {
      const right = await openOrCreateTerminalWidget(
        names[1],
        'split-right',
        first.id
      );
      if (right) {
        await openOrCreateTerminalWidget(names[2], 'split-bottom', right.id);
      }
      return;
    }

    // 4+ terminals or 2x2 grid: top-left (0), top-right (1), bottom-left (2), bottom-right (3), rest split below
    const topRight = await openOrCreateTerminalWidget(
      names[1],
      'split-right',
      first.id
    );
    const bottomLeft = await openOrCreateTerminalWidget(
      names[2],
      'split-bottom',
      first.id
    );
    let lastRight = topRight;
    if (topRight) {
      lastRight =
        (await openOrCreateTerminalWidget(
          names[3],
          'split-bottom',
          topRight.id
        )) ?? topRight;
    }
    for (let i = 4; i < names.length; i++) {
      const anchor = i % 2 === 0 ? (bottomLeft ?? first) : (lastRight ?? first);
      await openOrCreateTerminalWidget(names[i], 'split-bottom', anchor.id);
    }
  };

  const tileGroupTerminals = async (groupId: string): Promise<void> => {
    const group = workspaceModel.groups.find(g => g.id === groupId);
    if (!group || group.terminalNames.length === 0) {
      return;
    }
    await tileTerminalNames([...group.terminalNames]);
  };

  const applyTilePreset = async (preset: TerminalTilePreset): Promise<void> => {
    const needed = preset === '2x2' ? 4 : preset === '1+2' ? 3 : 2;
    const names = workspaceModel.getAllTerminalNames().slice(0, needed);
    while (names.length < needed) {
      const created = await commands.execute(CommandIDs.createNew, {
        mode: 'tab-after'
      });
      if (created instanceof MainAreaWidget) {
        const termWidget = created as MainAreaWidget<ITerminal.ITerminal>;
        names.push(termWidget.content.session.name);
      } else {
        break;
      }
    }
    await tileTerminalNames(names, preset);
  };

  const cycleLayout = async (): Promise<void> => {
    const presets: TerminalTilePreset[] = ['1x2', '2x1', '1+2', '2x2'];
    const openVisible = getVisibleTerminalPanes().map(
      w => w.content.session.name
    );
    const pool =
      openVisible.length >= 2
        ? openVisible
        : workspaceModel.getAllTerminalNames();
    const usablePresets: TerminalTilePreset[] =
      pool.length >= 4
        ? presets
        : pool.length === 3
          ? ['1x2', '2x1', '1+2']
          : ['1x2', '2x1'];
    const nextPreset = usablePresets[layoutCycleIndex % usablePresets.length];
    layoutCycleIndex += 1;
    if (pool.length >= 2) {
      await tileTerminalNames(pool, nextPreset);
    } else {
      await applyTilePreset(nextPreset);
    }
  };

  const cycleTerminalPane = (delta: 1 | -1): void => {
    const visible = getVisibleTerminalPanes();
    if (visible.length <= 1) {
      return;
    }
    const currentIdx = visible.findIndex(w => w === app.shell.currentWidget);
    const nextIdx =
      currentIdx === -1
        ? 0
        : (currentIdx + delta + visible.length) % visible.length;
    const next = visible[nextIdx];
    if (next) {
      app.shell.activateById(next.id);
      next.content.activate();
    }
  };

  let creatingTerminal = false;
  let lastCreateAt = 0;

  const sidebar = new TerminalSidebarWidget(
    workspaceModel,
    {
      isAvailable: () => true,
      getStatus: getTerminalStatus,
      getAgentInfo,
      createWorktreeTerminal: async (groupId?: string | null) => {
        await createWorktreeTerminal(groupId);
      },
      openGitDiff: openGitDiffForTerminal,
      jumpNextAttention,
      emergencyStopAll,
      handoffToPane,
      launchRecipe,
      requestBrowserNotifications,
      openAlertSettings,
      configureWatchPane,
      shareTerminal,
      copyReadOnlyContext,
      openSiblingShell,
      previewPortForTerminal,
      openSessionPicker,
      restorePreviousSessions,
      openHarnessSetup,
      openAgentRouter,
      openRemoteMachines,
      getPreferences: (): ITerminalPreferences => ({
        interceptShellShortcuts: options.interceptShellShortcuts ?? true,
        confirmBeforeClose,
        macOptionClickForcesSelection:
          options.macOptionClickForcesSelection ?? true,
        copyOnSelect: options.copyOnSelect ?? false,
        pasteWithCtrlV: options.pasteWithCtrlV ?? true,
        renderer: options.renderer ?? 'auto',
        keepAliveInterval: options.keepAliveInterval ?? 30,
        resizeMode: options.resizeMode ?? 'follow-active'
      }),
      setPreference: async (key, value) => {
        try {
          await settingRegistry.set(plugin.id, key, value);
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err));
          Private.showErrorMessage(error);
        }
      },
      openTerminal: (name: string, splitMode?: TerminalSplitMode) => {
        void openOrCreateTerminalWidget(name, splitMode ?? 'tab-after');
      },
      createTerminal: async (
        groupId?: string | null,
        splitMode?: TerminalSplitMode
      ) => {
        const now = Date.now();
        if (creatingTerminal || now - lastCreateAt < 300) {
          return;
        }
        creatingTerminal = true;
        lastCreateAt = now;
        const refWidget =
          tracker.currentWidget ?? app.shell.currentWidget ?? undefined;
        const inheritedGroupId =
          groupId !== undefined
            ? groupId
            : splitMode && tracker.currentWidget
              ? (workspaceModel.findGroupOf(
                  tracker.currentWidget.content.session.name
                )?.id ?? null)
              : null;
        workspaceModel.setPendingGroup(inheritedGroupId);
        try {
          if (splitMode) {
            ensureUnzoomed();
          }
          await commands.execute(CommandIDs.createNew, {
            ...(splitMode ? { mode: splitMode } : {}),
            ...(splitMode && refWidget ? { ref: refWidget.id } : {})
          });
        } catch (error) {
          workspaceModel.setPendingGroup(null);
          throw error;
        } finally {
          creatingTerminal = false;
        }
      },
      tileGroup: tileGroupTerminals,
      applyTilePreset,
      toggleZoomPane: () => toggleZoomPane(),
      isPaneZoomed,
      toggleSyncPanes,
      isSyncPanesEnabled,
      swapActivePane,
      swapTerminalWithActive,
      equalizePanes,
      cycleLayout,
      breakPaneOut,
      displayPaneNumbers,
      toggleSidebar: () => {
        if (commands.hasCommand('application:toggle-zen-sidebar')) {
          void commands.execute('application:toggle-zen-sidebar');
        } else if (commands.hasCommand('application:toggle-left-area')) {
          void commands.execute('application:toggle-left-area');
        }
      },
      reconnectTerminal: async (name: string) => {
        const widget = findTerminalWidget(name);
        if (widget) {
          app.shell.activateById(widget.id);
          if (widget.content.reconnect) {
            await widget.content.reconnect();
          } else {
            await widget.content.session.reconnect();
          }
          widget.content.activate();
        } else {
          await commands.execute(CommandIDs.open, { name });
        }
      },
      refreshTerminal: async (name: string) => {
        const widget = findTerminalWidget(name);
        if (widget) {
          app.shell.activateById(widget.id);
          await widget.content.refresh();
          widget.content.activate();
        } else {
          await commands.execute(CommandIDs.open, { name });
        }
      },
      initCondaInTerminal: async (name: string) => {
        let widget = findTerminalWidget(name);
        if (!widget) {
          widget = (await commands.execute(CommandIDs.open, { name })) as
            | MainAreaWidget<ITerminal.ITerminal>
            | undefined;
        }
        if (widget && !widget.isDisposed) {
          app.shell.activateById(widget.id);
          widget.content.session.send({
            type: 'stdin',
            content: [
              'eval "$(conda shell.$(basename "$SHELL") hook 2>/dev/null || conda shell.bash hook 2>/dev/null)"\r'
            ]
          });
          widget.content.activate();
        }
      },
      shutdownTerminal: async (name: string) => {
        const widget = findTerminalWidget(name);
        await serviceManager.terminals.shutdown(name);
        if (widget && !widget.isDisposed) {
          widget.dispose();
        }
      },
      shutdownTerminals: async (names: string[]) => {
        for (const name of names) {
          const widget = findTerminalWidget(name);
          try {
            await serviceManager.terminals.shutdown(name);
          } catch (err) {
            console.warn(`Failed to shut down terminal ${name}.`, err);
          }
          if (widget && !widget.isDisposed) {
            widget.dispose();
          }
        }
      },
      renameTerminal: (name: string, title: string | null) => {
        workspaceModel.renameTerminal(name, title);
      }
    },
    translator
  );

  if (restorer) {
    restorer.add(sidebar, 'terminal-sidebar');
  }
  app.shell.add(sidebar, 'left', { rank: 150, type: 'Terminals' });

  let topologyCanvasWidget: TopologyCanvasWidget | null = null;
  const openFullTopologyCanvas = async (
    focusNodeId?: string | null
  ): Promise<void> => {
    if (!topologyCanvasWidget || topologyCanvasWidget.isDisposed) {
      const { TopologyCanvasWidget } = await import('./topologycanvas');
      topologyCanvasWidget = new TopologyCanvasWidget(
        serviceManager.serverSettings,
        {
          openTerminal: (name: string) => {
            void openOrCreateTerminalWidget(name, 'tab-after');
          },
          openRemoteMachines,
          openAgentRouter,
          openHarnessSetup
        },
        translator
      );
      topologyCanvasWidget.disposed.connect(() => {
        topologyCanvasWidget = null;
      });
    }
    if (!topologyCanvasWidget.isAttached) {
      app.shell.add(topologyCanvasWidget, 'main');
    }
    if (focusNodeId !== undefined) {
      topologyCanvasWidget.focusNode(focusNodeId);
    }
    app.shell.activateById(topologyCanvasWidget.id);
  };

  const topologySidebarPromise = import('./topologysidebar').then(
    ({ TopologySidebarWidget }) => {
      const topologySidebar = new TopologySidebarWidget(
        serviceManager.serverSettings,
        {
          openTerminal: (name: string) => {
            void openOrCreateTerminalWidget(name, 'tab-after');
          },
          openFullCanvas: openFullTopologyCanvas,
          openRemoteMachines,
          openAgentRouter,
          openHarnessSetup
        },
        translator
      );
      if (restorer) {
        restorer.add(topologySidebar, 'orbit-topology-sidebar');
      }
      app.shell.add(topologySidebar, 'left', {
        rank: 160,
        type: 'OrbitSwitch Topology'
      });
      return topologySidebar;
    }
  );
  void topologySidebarPromise.catch(err => {
    console.warn('Failed to initialize OrbitSwitch Topology sidebar:', err);
  });

  const agentStudioSidebarPromise = import('./agentstudio').then(
    ({ AgentStudioSidebarWidget }) => {
      const studioSidebar = new AgentStudioSidebarWidget(
        serviceManager.serverSettings,
        openHarnessSetup,
        translator
      );
      app.shell.add(studioSidebar, 'left', {
        rank: 170,
        type: 'Agent Studio'
      });

      // Treat the Activity Bar key icon as a direct full-screen launcher so
      // clicking it never opens a redundant second Agent Studio sidebar.
      const interceptStudioTab = (ev: Event): void => {
        const target = ev.target;
        if (!(target instanceof Element)) {
          return;
        }
        const tab = target.closest(
          '.lm-TabBar-tab[data-id="jp-orbit-agent-studio-sidebar"]'
        );
        if (!tab) {
          return;
        }
        ev.preventDefault();
        ev.stopPropagation();
        if (ev.type === 'click') {
          void openHarnessSetup(undefined, 'overview');
        }
      };
      app.shell.node.addEventListener('pointerdown', interceptStudioTab, true);
      app.shell.node.addEventListener('mousedown', interceptStudioTab, true);
      app.shell.node.addEventListener('click', interceptStudioTab, true);
      studioSidebar.disposed.connect(() => {
        app.shell.node.removeEventListener(
          'pointerdown',
          interceptStudioTab,
          true
        );
        app.shell.node.removeEventListener(
          'mousedown',
          interceptStudioTab,
          true
        );
        app.shell.node.removeEventListener('click', interceptStudioTab, true);
      });
      return studioSidebar;
    }
  );
  void agentStudioSidebarPromise.catch(err => {
    console.warn('Failed to initialize Agent Studio sidebar:', err);
  });

  let sidebarNotifyQueued = false;
  const notifySidebar = () => {
    if (sidebarNotifyQueued) {
      return;
    }
    sidebarNotifyQueued = true;
    window.requestAnimationFrame(() => {
      sidebarNotifyQueued = false;
      sidebar.notifyExternalChange();
      syncMinimalTabMode();
    });
  };
  notifySettingsChanged = notifySidebar;
  tracker.currentChanged.connect((_, widget) => {
    if (widget && !widget.isDisposed) {
      const tName = widget.content.session.name;
      tabTitleAlerts?.clearAlert(tName);
      dismissPaneToasts(tName);
    }
    notifySidebar();
  });
  app.shell.currentChanged?.connect((_, change) => {
    const cur = change?.newValue;
    if (cur && tracker.has(cur as MainAreaWidget<ITerminal.ITerminal>)) {
      const termWidget = cur as MainAreaWidget<ITerminal.ITerminal>;
      const tName = termWidget.content.session.name;
      tabTitleAlerts?.clearAlert(tName);
      dismissPaneToasts(tName);
    }
    notifySidebar();
  });
  app.commands.commandChanged.connect((_, args) => {
    if (args.id === 'application:toggle-zen-mode') {
      syncMinimalTabMode();
      scheduleMinimalTabSync();
    }
  });

  const signaler = runningSessionManagers
    ? new RunningTerminalSignaler(
        serviceManager.terminals,
        tracker,
        stateDB as IStateDB<TerminalTitleState> | null,
        workspaceModel
      )
    : null;
  addCommands(
    app,
    tracker,
    settingRegistry,
    translator,
    options,
    signaler,
    workspaceModel,
    sidebar,
    {
      ensureUnzoomed,
      openOrCreateTerminalWidget,
      toggleZoomPane,
      isPaneZoomed,
      toggleSyncPanes,
      isSyncPanesEnabled,
      swapActivePane,
      equalizePanes,
      cycleLayout,
      breakPaneOut,
      displayPaneNumbers,
      focusPaneInDirection,
      cycleTerminalPane,
      tileGroupTerminals,
      applyTilePreset
    }
  );

  // Register Agentic orchestration, Git Worktree, Visual Diff, and Attention Routing commands.
  commands.addCommand(CommandIDs.jumpNextAttention, {
    label: trans.__('Jump to Next Agent Needing Attention'),
    describedBy: { args: { type: 'object', properties: {} } },
    execute: () => {
      jumpNextAttention();
    }
  });
  commands.addCommand(CommandIDs.createWorktree, {
    label: trans.__('New Terminal in Git Worktree…'),
    describedBy: { args: { type: 'object', properties: {} } },
    execute: async () => {
      await createWorktreeTerminal(null);
    }
  });
  commands.addCommand(CommandIDs.openGitDiff, {
    label: trans.__('Open Visual Git Diff'),
    describedBy: { args: { type: 'object', properties: {} } },
    execute: async () => {
      await openGitDiffForTerminal();
    }
  });
  commands.addCommand(CommandIDs.emergencyStopAll, {
    label: trans.__('Emergency Stop All Visible Terminals (^C)'),
    describedBy: { args: { type: 'object', properties: {} } },
    execute: () => {
      emergencyStopAll(null);
    }
  });
  commands.addCommand(CommandIDs.handoffContext, {
    label: trans.__('Send Terminal Output to Another Pane…'),
    describedBy: { args: { type: 'object', properties: {} } },
    execute: async () => {
      await handoffToPane();
    }
  });
  commands.addCommand(CommandIDs.launchRecipe, {
    label: trans.__('Launch Multi-Agent Space Recipe…'),
    describedBy: { args: { type: 'object', properties: {} } },
    execute: async () => {
      const items = [
        trans.__('Agent Trio (1 Lead + 2 Git Worktrees)'),
        trans.__('Dev + Watch (2×2 Grid)'),
        trans.__('Dual Review (Claude + Codex)')
      ];
      const picked = await InputDialog.getItem({
        title: trans.__('Launch Agent Space Recipe'),
        label: trans.__('Choose a multi-pane workspace recipe:'),
        items
      });
      if (!picked.button.accept || !picked.value) {
        return;
      }
      const idx = items.indexOf(picked.value);
      const map: TerminalRecipeId[] = [
        'agent-trio',
        'dev-watch',
        'dual-review'
      ];
      await launchRecipe(map[idx] ?? 'agent-trio');
    }
  });
  const agentStudioCmdIcon = new LabIcon({
    name: 'orbitterm:agent-studio-launcher',
    svgstr: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" class="jp-icon3"><circle cx="8.5" cy="11.5" r="3.5"/><path d="M12 11.5h8.5M17.5 11.5v3M20 11.5v2"/><path d="M5 19.5c1.5-2.1 4.2-3 7-3s5.5.9 7 3" opacity="0.55"/></svg>`
  });
  commands.addCommand('terminal:open-agent-studio', {
    label: trans.__('Agent Studio'),
    caption: trans.__(
      'Open Agent Studio (Accounts, Proxy, Base URL & Harnesses)'
    ),
    icon: agentStudioCmdIcon,
    describedBy: {
      args: {
        type: 'object',
        properties: {
          nodeId: { type: 'string' },
          tab: { type: 'string' }
        }
      }
    },
    execute: async args => {
      const nodeId =
        typeof args.nodeId === 'string' && args.nodeId.trim()
          ? args.nodeId.trim()
          : undefined;
      const rawTab = typeof args.tab === 'string' ? args.tab.trim() : '';
      const tab =
        rawTab === 'harnesses' ||
        rawTab === 'proxy' ||
        rawTab === 'providers' ||
        rawTab === 'accounts'
          ? rawTab
          : undefined;
      await openHarnessSetup(nodeId, tab);
    }
  });
  commands.addCommand('terminal:open-agent-proxy', {
    label: trans.__('Configure Agent Proxy & Network…'),
    describedBy: {
      args: {
        type: 'object',
        properties: { nodeId: { type: 'string' } }
      }
    },
    execute: async args => {
      const nodeId =
        typeof args.nodeId === 'string' && args.nodeId.trim()
          ? args.nodeId.trim()
          : undefined;
      await openHarnessSetup(nodeId, 'proxy');
    }
  });
  commands.addCommand('terminal:setup-agent-harnesses', {
    label: trans.__('Agents, Accounts, API Keys & MCP Setup…'),
    describedBy: { args: { type: 'object', properties: {} } },
    execute: async () => {
      await openHarnessSetup();
    }
  });
  commands.addCommand('terminal:agent-doctor', {
    label: trans.__('Agent & API-Key Doctor (Accounts & Keys)…'),
    describedBy: {
      args: {
        type: 'object',
        properties: { nodeId: { type: 'string' } }
      }
    },
    execute: async args => {
      const nodeId =
        typeof args.nodeId === 'string' && args.nodeId.trim()
          ? args.nodeId.trim()
          : undefined;
      await openHarnessSetup(nodeId);
    }
  });
  commands.addCommand('terminal:open-agent-router', {
    label: trans.__('OrbitSwitch Agent Router…'),
    describedBy: { args: { type: 'object', properties: {} } },
    execute: async () => {
      await openAgentRouter();
    }
  });
  commands.addCommand('terminal:open-topology-sidebar', {
    label: trans.__('Show OrbitSwitch Network Topology Sidebar'),
    describedBy: { args: { type: 'object', properties: {} } },
    execute: async () => {
      const widget = await topologySidebarPromise;
      app.shell.activateById(widget.id);
    }
  });
  commands.addCommand('terminal:open-topology-canvas', {
    label: trans.__('Open OrbitSwitch Full-Screen Topology Map'),
    describedBy: { args: { type: 'object', properties: {} } },
    execute: async () => {
      await openFullTopologyCanvas();
    }
  });
  commands.addCommand(CommandIDs.configureAlerts, {
    label: trans.__('Window Alerts & Webhook Settings…'),
    describedBy: { args: { type: 'object', properties: {} } },
    execute: async () => {
      await openAlertSettings();
    }
  });
  commands.addCommand(CommandIDs.watchPane, {
    label: trans.__('Watch Terminal Pane (Idle / Keyword Alert)…'),
    describedBy: { args: { type: 'object', properties: {} } },
    execute: async () => {
      await configureWatchPane();
    }
  });
  commands.addCommand(CommandIDs.manageRemoteNodes, {
    label: trans.__('Manage Remote Machines (HTTP Hub)…'),
    describedBy: { args: { type: 'object', properties: {} } },
    execute: async () => {
      await openRemoteMachines();
    }
  });

  if (palette) {
    const agenticCategory = trans.__('Terminal');
    for (const id of [
      CommandIDs.jumpNextAttention,
      CommandIDs.createWorktree,
      CommandIDs.openGitDiff,
      CommandIDs.emergencyStopAll,
      CommandIDs.handoffContext,
      CommandIDs.launchRecipe,
      CommandIDs.watchPane,
      CommandIDs.configureAlerts,
      CommandIDs.manageRemoteNodes,
      'terminal:open-agent-studio',
      'terminal:open-agent-proxy',
      'terminal:open-topology-canvas'
    ]) {
      palette.addItem({ command: id, category: agenticCategory });
    }
  }

  // Apply incoming terminal telemetry snapshot (shared by SSE stream & fallback poll).
  let telemetryBusy = false;
  let telemetryInitialized = false;
  let lastTelemetryDigest = '';
  const applyTelemetrySnapshot = (
    latest: Record<string, IServerTerminalTelemetry>
  ): void => {
    const nextDigest = JSON.stringify(latest);
    if (nextDigest === lastTelemetryDigest) {
      return;
    }
    lastTelemetryDigest = nextDigest;
    const prevHooks = new Map<string, number>();
    for (const [k, v] of serverTelemetry.entries()) {
      if (v.hook) {
        prevHooks.set(k, v.hook.updatedAt);
      }
    }
    serverTelemetry.clear();
    const isInitialLoad = !telemetryInitialized;
    telemetryInitialized = true;
    for (const [k, v] of Object.entries(latest)) {
      serverTelemetry.set(k, v);
      if (isInitialLoad || !v.hook || prevHooks.get(k) === v.hook.updatedAt) {
        continue;
      }
      const st = v.hook.state;
      if (st === 'running') {
        // Do not wipe the alert latch or cooldown on transient running ticks,
        // otherwise oscillating agents (e.g. agy) keep re-popping toasts.
        tabTitleAlerts?.clearAlert(k);
        continue;
      }
      const shouldNotify =
        st === 'needs_attention' ||
        st === 'error' ||
        (st === 'done' && alertConfig.notifyOnDone);
      if (shouldNotify) {
        const w = findTerminalWidget(k);
        if (!isPaneVisibleInWindow(w)) {
          triggerWindowAlert(k, st, v.hook.summary || null);
        }
      }
    }
    notifySidebar();
  };

  let lastStoreId: string | null = null;
  let lastUiActionId = 0;
  let uiActionInitialized = false;
  const syncStoreIdentity = (storeId?: string, latestId?: number): void => {
    if (storeId && lastStoreId && storeId !== lastStoreId) {
      // Server restarted with a new in-memory AgentWorkspaceStore; reset sequence cursor.
      lastUiActionId = 0;
    }
    if (storeId) {
      lastStoreId = storeId;
    }
    if (typeof latestId === 'number' && latestId < lastUiActionId) {
      lastUiActionId = 0;
    }
  };

  const applyUiAction = async (act: IUiAction): Promise<void> => {
    if (act.id <= lastUiActionId) {
      return;
    }
    lastUiActionId = act.id;
    const refWidget =
      (act.terminal ? findTerminalWidget(act.terminal) : null) ??
      tracker.currentWidget ??
      app.shell.currentWidget;
    if (act.type === 'open' && act.path) {
      if (commands.hasCommand('docmanager:open')) {
        void commands.execute('docmanager:open', {
          path: act.path,
          options: {
            mode: act.mode ?? 'split-right',
            ref: refWidget?.id
          }
        });
      }
    } else if (act.type === 'diff') {
      const { VisualDiffWidget } = await import('./diffviewer');
      const diffWidget = new VisualDiffWidget(
        act.cwd ?? '',
        serviceManager.serverSettings,
        translator
      );
      app.shell.add(diffWidget, 'main', {
        mode: act.mode ?? 'split-right',
        ref: refWidget?.id
      });
      app.shell.activateById(diffWidget.id);
    } else if (act.type === 'notify' && act.terminal) {
      triggerWindowAlert(act.terminal, 'notify', act.message ?? null);
    } else if (act.type === 'open_terminal' && act.terminal) {
      await serviceManager.terminals.refreshRunning();
      workspaceModel.registerTerminal(act.terminal);
      if (act.title) {
        workspaceModel.renameTerminal(act.terminal, act.title);
      }
      const mode: DockLayout.InsertMode =
        act.splitMode === 'split-bottom'
          ? 'split-bottom'
          : act.splitMode === 'split-right'
            ? 'split-right'
            : 'tab-after';
      await openOrCreateTerminalWidget(act.terminal, mode);
      notifySidebar();
    }
  };

  let uiActionBusy = false;
  const catchUpUiActions = async (): Promise<void> => {
    if (uiActionBusy) {
      return;
    }
    uiActionBusy = true;
    try {
      const res = await fetchUiActions(
        serviceManager.serverSettings,
        lastUiActionId
      );
      syncStoreIdentity(res.storeId, res.latestId);
      if (!uiActionInitialized) {
        uiActionInitialized = true;
        lastUiActionId = res.latestId;
        return;
      }
      for (const act of res.actions) {
        await applyUiAction(act);
      }
      lastUiActionId = Math.max(lastUiActionId, res.latestId);
    } catch {
      // Ignore transient polling errors.
    } finally {
      uiActionBusy = false;
    }
  };

  // Prefer a single authenticated streaming fetch SSE connection (`/lab/api/agent-events`);
  // keep REST polling as a standby fallback when SSE is unavailable or disconnected.
  const disposeSse = connectAgentEventsStream(serviceManager.serverSettings, {
    onOpen: reconnected => {
      if (reconnected && uiActionInitialized) {
        // Replay any UI actions that arrived while the SSE stream was reconnecting.
        void catchUpUiActions();
      }
    },
    onTelemetry: terminals => {
      applyTelemetrySnapshot(terminals);
    },
    onUiActionInit: payload => {
      syncStoreIdentity(payload.storeId, payload.latestId);
      if (!uiActionInitialized) {
        uiActionInitialized = true;
        lastUiActionId = payload.latestId;
      } else if (payload.latestId > lastUiActionId) {
        void catchUpUiActions();
      }
    },
    onUiAction: act => {
      uiActionInitialized = true;
      void applyUiAction(act);
    }
  });

  // Standby fallback polling (only active when SSE is unavailable/disconnected).
  const pollTelemetry = async (): Promise<void> => {
    if (
      isAgentEventsConnected() ||
      telemetryBusy ||
      document.hidden ||
      tracker.size === 0
    ) {
      return;
    }
    telemetryBusy = true;
    try {
      const latest = await fetchTerminalTelemetry(
        serviceManager.serverSettings
      );
      applyTelemetrySnapshot(latest);
    } catch {
      // Ignore transient network errors while polling telemetry.
    } finally {
      telemetryBusy = false;
    }
  };
  const telemetryInterval = window.setInterval(() => {
    void pollTelemetry();
  }, 5000);

  const pollUiActions = async (): Promise<void> => {
    if (isAgentEventsConnected() || document.hidden) {
      return;
    }
    await catchUpUiActions();
  };
  const uiActionsInterval = window.setInterval(() => {
    void pollUiActions();
  }, 3000);

  const cleanupBackgroundStreams = (): void => {
    disposeSse();
    tabTitleAlerts?.dispose();
    tabTitleAlerts = null;
    window.clearInterval(telemetryInterval);
    window.clearInterval(uiActionsInterval);
    window.removeEventListener('beforeunload', cleanupBackgroundStreams);
  };
  window.addEventListener('beforeunload', cleanupBackgroundStreams);

  // iTerm2 + tmux conflict-free split pane keyboard shortcuts when a terminal is focused.
  const isMac =
    typeof navigator !== 'undefined' &&
    /Mac|iPhone|iPad|iPod/i.test(
      `${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`
    );
  window.addEventListener(
    'keydown',
    (event: KeyboardEvent) => {
      const keyLower = event.key.toLowerCase();
      // Global Rex-style Session Picker (⌘K / Ctrl+Shift+K) & Activity Mode (⇧⌘A)
      if (
        ((isMac && event.metaKey && !event.ctrlKey && !event.shiftKey) ||
          (!isMac && event.ctrlKey && event.shiftKey && !event.metaKey)) &&
        !event.altKey &&
        keyLower === 'k'
      ) {
        event.preventDefault();
        event.stopPropagation();
        openSessionPicker();
        return;
      }
      if (
        (isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey) &&
        event.shiftKey &&
        !event.altKey &&
        keyLower === 'a'
      ) {
        event.preventDefault();
        event.stopPropagation();
        sidebar.requestToggleActivityMode();
        return;
      }
      const target = event.target;
      if (!(target instanceof HTMLElement) || !target.closest('.jp-Terminal')) {
        return;
      }
      if (isMac) {
        if (event.metaKey && !event.ctrlKey && !event.altKey) {
          if (!event.shiftKey && keyLower === 'd') {
            event.preventDefault();
            event.stopPropagation();
            void commands.execute(CommandIDs.splitRight);
          } else if (event.shiftKey && keyLower === 'd') {
            event.preventDefault();
            event.stopPropagation();
            void commands.execute(CommandIDs.splitDown);
          } else if (event.shiftKey && event.key === 'Enter') {
            event.preventDefault();
            event.stopPropagation();
            void commands.execute(CommandIDs.toggleZoomPane);
          } else if (!event.shiftKey && event.key === ']') {
            event.preventDefault();
            event.stopPropagation();
            void commands.execute(CommandIDs.focusNextPane);
          } else if (!event.shiftKey && event.key === '[') {
            event.preventDefault();
            event.stopPropagation();
            void commands.execute(CommandIDs.focusPrevPane);
          }
        } else if (
          event.metaKey &&
          event.altKey &&
          !event.ctrlKey &&
          !event.shiftKey
        ) {
          if (event.key === 'ArrowLeft') {
            event.preventDefault();
            event.stopPropagation();
            focusPaneInDirection('left');
          } else if (event.key === 'ArrowRight') {
            event.preventDefault();
            event.stopPropagation();
            focusPaneInDirection('right');
          } else if (event.key === 'ArrowUp') {
            event.preventDefault();
            event.stopPropagation();
            focusPaneInDirection('up');
          } else if (event.key === 'ArrowDown') {
            event.preventDefault();
            event.stopPropagation();
            focusPaneInDirection('down');
          } else if (keyLower === 'i') {
            event.preventDefault();
            event.stopPropagation();
            toggleSyncPanes();
          } else if (keyLower === 'n') {
            event.preventDefault();
            event.stopPropagation();
            displayPaneNumbers();
          } else if (keyLower === 's') {
            event.preventDefault();
            event.stopPropagation();
            swapActivePane(1);
          } else if (keyLower === 'a') {
            event.preventDefault();
            event.stopPropagation();
            jumpNextAttention();
          }
        }
      } else if (event.altKey && !event.ctrlKey && !event.metaKey) {
        if (event.shiftKey && keyLower === 'a') {
          event.preventDefault();
          event.stopPropagation();
          jumpNextAttention();
        } else if (event.shiftKey && keyLower === 'd') {
          event.preventDefault();
          event.stopPropagation();
          void commands.execute(CommandIDs.splitRight);
        } else if (event.shiftKey && keyLower === 'h') {
          event.preventDefault();
          event.stopPropagation();
          void commands.execute(CommandIDs.splitDown);
        } else if (event.shiftKey && keyLower === 'z') {
          event.preventDefault();
          event.stopPropagation();
          void commands.execute(CommandIDs.toggleZoomPane);
        } else if (event.shiftKey && keyLower === 'i') {
          event.preventDefault();
          event.stopPropagation();
          toggleSyncPanes();
        } else if (event.shiftKey && keyLower === 'n') {
          event.preventDefault();
          event.stopPropagation();
          displayPaneNumbers();
        } else if (event.shiftKey && keyLower === 's') {
          event.preventDefault();
          event.stopPropagation();
          swapActivePane(1);
        } else if (!event.shiftKey && event.key === ']') {
          event.preventDefault();
          event.stopPropagation();
          void commands.execute(CommandIDs.focusNextPane);
        } else if (!event.shiftKey && event.key === '[') {
          event.preventDefault();
          event.stopPropagation();
          void commands.execute(CommandIDs.focusPrevPane);
        } else if (!event.shiftKey && event.key === 'ArrowLeft') {
          event.preventDefault();
          event.stopPropagation();
          focusPaneInDirection('left');
        } else if (!event.shiftKey && event.key === 'ArrowRight') {
          event.preventDefault();
          event.stopPropagation();
          focusPaneInDirection('right');
        } else if (!event.shiftKey && event.key === 'ArrowUp') {
          event.preventDefault();
          event.stopPropagation();
          focusPaneInDirection('up');
        } else if (!event.shiftKey && event.key === 'ArrowDown') {
          event.preventDefault();
          event.stopPropagation();
          focusPaneInDirection('down');
        }
      }
    },
    true
  );

  tracker.widgetAdded.connect((_, widget) => {
    const name = widget.content.session.name;
    const widgetCreatedAt = Date.now();
    workspaceModel.registerTerminal(name);
    widget.title.className = widget.title.className
      ? `${widget.title.className} jp-Terminal-tab`
      : 'jp-Terminal-tab';

    // Broadcast stdin to all other visible terminal panes when Sync Panes is active.
    widget.content.inputSent?.connect((_sender, data) => {
      if (alertedPanes.has(name)) {
        clearPaneAlertLatch(name);
      }
      if (!syncPanesEnabled || !widget.isVisible) {
        return;
      }
      for (const peer of getVisibleTerminalPanes()) {
        if (peer !== widget && !peer.isDisposed) {
          peer.content.session.send({ type: 'stdin', content: [data] });
        }
      }
    });

    // Mirror OSC 7501 Program Status Protocol updates to Hub SSE & Activity Mode
    widget.content.programStatusChanged?.connect((_sender, prog) => {
      if (prog) {
        const mapped: ITerminal.AgentState =
          prog.state === 'blocked'
            ? 'needs_attention'
            : prog.state === 'working'
              ? 'running'
              : prog.state;
        const summaryText = prog.msg ?? prog.title ?? '';
        void postTerminalStatus(
          serviceManager.serverSettings,
          name,
          mapped,
          summaryText
        ).catch(() => undefined);
      }
      notifySidebar();
      broadcastAgentSummary();
    });

    // Open inline Remote Port Preview when user clicks `http://localhost:<port>` in terminal
    widget.content.portPreviewRequested?.connect((_sender, req) => {
      void openPortPreview(req.terminal, req.port, req.path);
    });

    // React to zero-config Agent semantic state transitions (BEL/OSC/stdout)
    let prevWidgetAgentState: ITerminal.AgentState =
      widget.content.agentState ?? 'idle';
    widget.content.agentStateChanged?.connect((_sender, change) => {
      const prevState = prevWidgetAgentState;
      prevWidgetAgentState = change.state;
      // Ignore startup / history-replay transitions while a terminal is booting.
      if (Date.now() - widgetCreatedAt < 4000) {
        notifySidebar();
        return;
      }
      if (change.state === 'running') {
        tabTitleAlerts?.clearAlert(name);
        notifySidebar();
        return;
      }
      const paneNotVisible = !isPaneVisibleInWindow(widget);
      if (
        (change.state === 'needs_attention' || change.state === 'error') &&
        paneNotVisible
      ) {
        triggerWindowAlert(name, change.state, change.summary);
      } else if (
        change.state === 'done' &&
        prevState === 'running' &&
        alertConfig.notifyOnDone &&
        paneNotVisible
      ) {
        triggerWindowAlert(name, 'done', change.summary);
      }
      notifySidebar();
    });

    // React to per-pane Watch Mode triggers (idle completion or keyword/regex match)
    widget.content.watchChanged?.connect(() => {
      scheduleMinimalTabSync();
      notifySidebar();
    });
    widget.content.watchTriggered?.connect((_sender, trigger) => {
      triggerWindowAlert(name, 'watch', trigger.summary, trigger.snippet);
      scheduleMinimalTabSync();
      notifySidebar();
    });

    const arcHeader = new ArcTerminalHeader(
      name,
      workspaceModel,
      {
        onToggleSidebar: () => {
          if (commands.hasCommand('application:toggle-zen-sidebar')) {
            void commands.execute('application:toggle-zen-sidebar');
          } else if (commands.hasCommand('application:toggle-left-area')) {
            void commands.execute('application:toggle-left-area');
          }
        },
        onSplitRight: () => {
          void commands.execute(CommandIDs.splitRight, { ref: widget.id });
        },
        onSplitDown: () => {
          void commands.execute(CommandIDs.splitDown, { ref: widget.id });
        },
        onToggleZoom: () => {
          toggleZoomPane(widget);
        },
        onToggleSync: () => {
          toggleSyncPanes();
        },
        isSynced: isSyncPanesEnabled,
        onOpenDiff: () => {
          void openGitDiffForTerminal(name);
        },
        onWatchPane: () => {
          void configureWatchPane(name);
        },
        onShareTerminal: () => {
          void shareTerminal(name);
        },
        onUploadImage: () => {
          widget.content.pickAndAttachImages?.();
        },
        onRedraw: () => {
          widget.content.redraw?.();
        },
        onClearAttention: () => {
          clearPaneAlertLatch(name, { resetCooldown: true, unmute: true });
          widget.content.clearAgentAttention?.();
          void postTerminalStatus(
            serviceManager.serverSettings,
            name,
            'idle',
            ''
          ).catch(() => undefined);
          notifySidebar();
        },
        onRename: () => {
          app.shell.activateById(sidebar.id);
          sidebar.requestRename(name);
        },
        onShutdown: () => {
          // Clicking × in the main workspace hides/minimizes the pane while
          // keeping the terminal session alive in the left sidebar.
          widget.close();
        }
      },
      translator
    );
    arcHeader.setHidden(false);
    widget.contentHeader.addWidget(arcHeader);

    // Throttle shell-title sync so animated TUI title spinners (e.g. agy / Claude
    // Code updating titles 10-30x/sec) never trigger rapid workspace reflows.
    let titleSyncTimer: number | null = null;
    let pendingShellLabel = '';
    widget.title.changed.connect(() => {
      const label = TabBarSvg.titleLabel(widget.title);
      if (
        !label ||
        label === '...' ||
        workspaceModel.getCustomTitle(name) !== undefined
      ) {
        return;
      }
      pendingShellLabel = label;
      if (titleSyncTimer === null) {
        titleSyncTimer = window.setTimeout(() => {
          titleSyncTimer = null;
          if (!widget.isDisposed && pendingShellLabel) {
            workspaceModel.setShellTitle(name, pendingShellLabel);
            arcHeader.refresh();
          }
        }, 600);
      }
    });

    widget.disposed.connect(() => {
      if (titleSyncTimer !== null) {
        window.clearTimeout(titleSyncTimer);
        titleSyncTimer = null;
      }
      notifySidebar();
      scheduleMinimalTabSync();
    });
    widget.content.session.connectionStatusChanged.connect(() => {
      notifySidebar();
    });

    notifySidebar();
    scheduleMinimalTabSync();

    widget.content.escapeHintRequested.connect(() => {
      if (!escapeHintStatus) {
        return;
      }

      if (clearEscapeHintTimeout !== null) {
        window.clearTimeout(clearEscapeHintTimeout);
      }
      escapeHintStatus.model.setActive(true);
      clearEscapeHintTimeout = window.setTimeout(() => {
        escapeHintStatus.model.setActive(false);
        clearEscapeHintTimeout = null;
      }, ESCAPE_HINT_DISPLAY_MS);
    });
  });

  if (mainMenu) {
    // Add "Terminal Theme" menu below "Theme" menu.
    const themeMenu = new Menu({ commands });
    themeMenu.title.label = trans._p('menu', 'Terminal Theme');
    themeMenu.addItem({
      command: CommandIDs.setTheme,
      args: {
        theme: 'inherit',
        displayName: trans.__('Inherit'),
        isPalette: false
      }
    });
    themeMenu.addItem({
      command: CommandIDs.setTheme,
      args: {
        theme: 'light',
        displayName: trans.__('Light'),
        isPalette: false
      }
    });
    themeMenu.addItem({
      command: CommandIDs.setTheme,
      args: { theme: 'dark', displayName: trans.__('Dark'), isPalette: false }
    });

    // Add some commands to the "View" menu.
    mainMenu.settingsMenu.addGroup(
      [
        { command: CommandIDs.increaseFont },
        { command: CommandIDs.decreaseFont },
        { type: 'submenu', submenu: themeMenu }
      ],
      40
    );

    // Add terminal creation to the file menu.
    mainMenu.fileMenu.newMenu.addItem({
      command: CommandIDs.createNew,
      rank: 20
    });

    // Add terminal close-and-shutdown to the file menu.
    mainMenu.fileMenu.closeAndCleaners.add({
      id: CommandIDs.shutdown,
      isEnabled: (w: Widget) => tracker.currentWidget !== null && tracker.has(w)
    });
  }

  if (palette) {
    // Add command palette items.
    [
      CommandIDs.createNew,
      CommandIDs.splitRight,
      CommandIDs.splitDown,
      CommandIDs.splitLeft,
      CommandIDs.splitUp,
      CommandIDs.toggleZoomPane,
      CommandIDs.toggleSyncPanes,
      CommandIDs.displayPanes,
      CommandIDs.swapPaneNext,
      CommandIDs.equalizePanes,
      CommandIDs.cycleLayout,
      CommandIDs.breakPane,
      CommandIDs.focusPaneLeft,
      CommandIDs.focusPaneRight,
      CommandIDs.focusPaneUp,
      CommandIDs.focusPaneDown,
      CommandIDs.focusNextPane,
      CommandIDs.focusPrevPane,
      CommandIDs.showSidebar,
      CommandIDs.rename,
      CommandIDs.newGroup,
      CommandIDs.toggleMinimalTabs,
      CommandIDs.reconnect,
      CommandIDs.refresh,
      CommandIDs.increaseFont,
      CommandIDs.decreaseFont
    ].forEach(command => {
      palette.addItem({ command, category, args: { isPalette: true } });
    });
    (['1x2', '2x1', '1+2', '2x2'] as const).forEach(preset => {
      palette.addItem({
        command: CommandIDs.tileLayout,
        category,
        args: { preset }
      });
    });
    palette.addItem({
      command: CommandIDs.setRenderer,
      category,
      args: { renderer: 'auto' }
    });
    palette.addItem({
      command: CommandIDs.setRenderer,
      category,
      args: { renderer: 'dom' }
    });
    palette.addItem({
      command: CommandIDs.setTheme,
      category,
      args: {
        theme: 'inherit',
        displayName: trans.__('Inherit'),
        isPalette: true
      }
    });
    palette.addItem({
      command: CommandIDs.setTheme,
      category,
      args: { theme: 'light', displayName: trans.__('Light'), isPalette: true }
    });
    palette.addItem({
      command: CommandIDs.setTheme,
      category,
      args: { theme: 'dark', displayName: trans.__('Dark'), isPalette: true }
    });
  }

  // Add a launcher item if the launcher is available.
  if (launcher) {
    launcher.add({
      command: CommandIDs.createNew,
      category: trans.__('Other'),
      rank: 0
    });
    launcher.add({
      command: 'terminal:open-agent-studio',
      category: trans.__('Other'),
      rank: 1
    });
  }

  // Add a sessions manager if the running extension is available
  if (runningSessionManagers && signaler) {
    addRunningSessionManager(runningSessionManagers, app, translator, signaler);
  }

  if (searchRegistry) {
    searchRegistry.add('terminal', TerminalSearchProvider);
  }

  return tracker;
}

/**
 * Add the running terminal manager to the running panel.
 */
function addRunningSessionManager(
  managers: IRunningSessionManagers,
  app: JupyterFrontEnd,
  translator: ITranslator,
  signaler: RunningTerminalSignaler
) {
  const trans = translator.load('jupyterlab');
  const manager = app.serviceManager.terminals;

  class RunningTerminal implements IRunningSessions.IRunningItem {
    constructor(model: Terminal.IModel) {
      this._model = model;
    }
    open() {
      void app.commands.execute('terminal:open', { name: this._model.name });
    }
    icon() {
      return terminalIcon;
    }
    label() {
      return signaler.label(this._model.name);
    }
    shutdown() {
      return manager.shutdown(this._model.name);
    }

    private _model: Terminal.IModel;
  }

  managers.add({
    id: 'jp-running-terminals',
    name: trans.__('Terminals'),
    supportsMultipleViews: false,
    running: () =>
      Array.from(manager.running()).map(model => new RunningTerminal(model)),
    shutdownAll: () => manager.shutdownAll(),
    refreshRunning: () => manager.refreshRunning(),
    runningChanged: signaler.runningChanged,
    shutdownLabel: trans.__('Shut Down'),
    shutdownAllLabel: trans.__('Shut Down All'),
    shutdownAllConfirmationText: trans.__(
      'Are you sure you want to permanently shut down all running terminals?'
    )
  });
}

class RunningTerminalSignaler {
  constructor(
    manager: Terminal.IManager,
    tracker: WidgetTracker<MainAreaWidget<ITerminal.ITerminal>>,
    stateDB: IStateDB<TerminalTitleState> | null,
    workspaceModel: TerminalWorkspaceModel
  ) {
    this._stateDB = stateDB;
    this._workspaceModel = workspaceModel;
    this._saveTitlesThrottler = new Throttler(() => this._saveTitlesNow(), {
      limit: 1000,
      edge: 'trailing'
    });
    this._ready = this._loadTitles(manager).catch(reason => {
      console.warn('Failed to load terminal title state.', reason);
    });
    manager.runningChanged.connect(this._onRunningChanged, this);
    workspaceModel.changed.connect(this._emitRunningChanged, this);
    tracker.widgetAdded.connect((_, widget) => {
      this._watchWidget(widget);
      this._emitRunningChanged();
    });
    tracker.forEach(widget => this._watchWidget(widget));
  }

  get runningChanged(): ISignal<this, void> {
    return this._runningChanged;
  }

  label(name: string): string {
    return (
      this._workspaceModel.getCustomTitle(name) ??
      this._titles.get(name) ??
      `terminals/${name}`
    );
  }

  async title(name: string): Promise<string | undefined> {
    await this._ready;
    return this._workspaceModel.getCustomTitle(name) ?? this._titles.get(name);
  }

  private _watchWidget(widget: MainAreaWidget<ITerminal.ITerminal>): void {
    if (this._widgets.has(widget)) {
      return;
    }

    this._widgets.add(widget);
    widget.disposed.connect(this._unwatchWidget, this);
    void widget.revealed.then(
      () => {
        if (widget.isDisposed) {
          return;
        }
        widget.title.changed.connect(this._syncWidgetTitle, this);
        this._syncWidgetTitle(widget.title);
      },
      () => {
        // MainAreaWidget displays terminal initialization errors.
      }
    );
  }

  private _unwatchWidget(widget: MainAreaWidget<ITerminal.ITerminal>): void {
    widget.title.changed.disconnect(this._syncWidgetTitle, this);
    widget.disposed.disconnect(this._unwatchWidget, this);
    this._widgets.delete(widget);
    this._emitRunningChanged();
  }

  private _syncWidgetTitle(title: Title<Widget>): void {
    void this._ready.then(() => {
      const widget = Array.from(this._widgets).find(
        widget => widget === title.owner
      );
      if (!widget || widget.isDisposed) {
        return;
      }

      const name = widget.content.session.name;
      const label = TabBarSvg.titleLabel(widget.title);
      if (this._titles.get(name) === label) {
        return;
      }

      this._titles.set(name, label);
      this._saveTitles();
      this._emitRunningChanged();
    });
  }

  private _onRunningChanged(
    manager: Terminal.IManager,
    _models: Terminal.IModel[]
  ): void {
    void this._ready.then(() => {
      if (this._pruneTitles(manager.running())) {
        this._saveTitles();
      }
      this._emitRunningChanged();
    });
  }

  private async _loadTitles(manager: Terminal.IManager): Promise<void> {
    if (!this._stateDB) {
      return;
    }

    const saved = await this._stateDB.fetch(TERMINAL_TITLES_STATE_DB_ID);
    const savedTitles = Private.terminalTitleEntries(saved);
    if (savedTitles.length === 0) {
      return;
    }

    for (const [name, label] of savedTitles) {
      if (!this._titles.has(name)) {
        this._titles.set(name, label);
      }
    }
    await manager.ready;
    if (this._pruneTitles(manager.running())) {
      this._saveTitles();
    }
    this._emitRunningChanged();
  }

  private _pruneTitles(models: Iterable<Terminal.IModel>): boolean {
    const names = new Set(Array.from(models, model => model.name));
    let changed = false;
    for (const name of this._titles.keys()) {
      if (!names.has(name)) {
        this._titles.delete(name);
        changed = true;
      }
    }
    return changed;
  }

  private _saveTitles(): void {
    void this._saveTitlesThrottler.invoke();
  }

  private _saveTitlesNow(): void {
    if (!this._stateDB) {
      return;
    }

    const titles: TerminalTitleState = {};
    for (const [name, label] of this._titles) {
      titles[name] = label;
    }

    void this._stateDB
      .save(TERMINAL_TITLES_STATE_DB_ID, titles)
      .catch(reason => {
        console.warn('Failed to save terminal title state.', reason);
      });
  }

  private _emitRunningChanged(): void {
    this._runningChanged.emit(void 0);
  }

  private _stateDB: IStateDB<TerminalTitleState> | null;
  private _workspaceModel: TerminalWorkspaceModel;
  private _ready: Promise<void>;
  private _saveTitlesThrottler: Throttler;
  private _titles = new Map<string, string>();
  private _widgets = new Set<MainAreaWidget<ITerminal.ITerminal>>();
  private _runningChanged = new Signal<this, void>(this);
}

interface ISplitHelpers {
  ensureUnzoomed: () => void;
  openOrCreateTerminalWidget: (
    name: string,
    mode?: TerminalSplitMode | 'tab-after',
    ref?: string
  ) => Promise<MainAreaWidget<ITerminal.ITerminal> | undefined>;
  toggleZoomPane: (target?: Widget | null) => void;
  isPaneZoomed: () => boolean;
  toggleSyncPanes: () => void;
  isSyncPanesEnabled: () => boolean;
  swapActivePane: (delta?: 1 | -1) => void;
  equalizePanes: () => void;
  cycleLayout: () => Promise<void>;
  breakPaneOut: (name?: string) => void;
  displayPaneNumbers: () => void;
  focusPaneInDirection: (direction: 'left' | 'right' | 'up' | 'down') => void;
  cycleTerminalPane: (delta: 1 | -1) => void;
  tileGroupTerminals: (groupId: string) => Promise<void>;
  applyTilePreset: (preset: TerminalTilePreset) => Promise<void>;
}

/**
 * Add the commands for the terminal.
 */
function addCommands(
  app: JupyterFrontEnd,
  tracker: WidgetTracker<MainAreaWidget<ITerminal.ITerminal>>,
  settingRegistry: ISettingRegistry,
  translator: ITranslator,
  options: Partial<ITerminal.IOptions>,
  signaler: RunningTerminalSignaler | null,
  workspaceModel: TerminalWorkspaceModel,
  sidebar: TerminalSidebarWidget,
  splitHelpers: ISplitHelpers
): void {
  const trans = translator.load('jupyterlab');
  const { commands, serviceManager } = app;

  const isEnabled = () =>
    tracker.currentWidget !== null &&
    tracker.currentWidget === app.shell.currentWidget;

  let pendingAnonymousCreate: Promise<
    MainAreaWidget<ITerminal.ITerminal>
  > | null = null;

  // Add terminal commands.
  commands.addCommand(CommandIDs.createNew, {
    label: args =>
      args['isPalette'] ? trans.__('New Terminal') : trans.__('Terminal'),
    caption: trans.__('Start a new terminal session'),
    icon: args => (args['isPalette'] ? undefined : terminalIcon),
    execute: async args => {
      const name = args['name'] as string;
      const cwd = args['cwd'] as string;
      const mode = args['mode'] as TerminalSplitMode | 'tab-after' | undefined;
      const ref = args['ref'] as string | undefined;
      const isAnonymousCreate = !name && !cwd && !mode;
      if (isAnonymousCreate && pendingAnonymousCreate) {
        return pendingAnonymousCreate;
      }

      const runCreate = async (): Promise<
        MainAreaWidget<ITerminal.ITerminal>
      > => {
        const localPath = cwd
          ? serviceManager.contents.localPath(cwd)
          : undefined;

        let session;
        let initialTitle: string | undefined;
        if (name) {
          await serviceManager.terminals.ready;
          await serviceManager.terminals.refreshRunning();
          const names = Array.from(
            serviceManager.terminals.running(),
            model => model.name
          );
          if (names.includes(name)) {
            // we are restoring a terminal widget and the corresponding terminal exists
            // let's connect to it
            initialTitle = await signaler?.title(name);
            session = serviceManager.terminals.connectTo({ model: { name } });
          } else {
            // we are restoring a terminal widget but the corresponding terminal was closed
            // let's start a new terminal with the original name
            session = await serviceManager.terminals.startNew({
              name,
              cwd: localPath
            });
          }
        } else {
          // we are creating a new terminal widget with a new terminal
          // let the server choose the terminal name
          session = await serviceManager.terminals.startNew({ cwd: localPath });
        }

        const customTitle = workspaceModel.getCustomTitle(session.name);
        const term = new XTerm(
          session,
          { ...options, initialTitle, customTitle },
          translator
        );

        term.title.icon = terminalIcon;

        term.title.label = customTitle ?? initialTitle ?? '...';

        const main = new MainAreaWidget({ content: term, reveal: term.ready });
        // Always release the frontend WebSocket TerminalConnection when this
        // pane widget is closed/hidden (`shutdownOnClose: false` keeps the
        // backend PTY alive, while `session.dispose()` prevents leaked sockets).
        main.disposed.connect(() => {
          if (!session.isDisposed && !term.getOption('shutdownOnClose')) {
            session.dispose();
          }
        });
        if (mode && mode !== 'tab-after') {
          splitHelpers.ensureUnzoomed();
        }
        app.shell.add(main, 'main', {
          type: 'Terminal',
          ...(mode ? { mode } : {}),
          ...(ref ? { ref } : {})
        });
        void tracker.add(main);
        app.shell.activateById(main.id);
        return main;
      };

      const promise = runCreate();
      if (isAnonymousCreate) {
        pendingAnonymousCreate = promise;
        void promise.finally(() => {
          pendingAnonymousCreate = null;
        });
      }
      return promise;
    },
    describedBy: {
      args: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: trans.__('Terminal session name')
          },
          cwd: {
            type: 'string',
            description: trans.__('Current working directory for the terminal')
          },
          mode: {
            type: 'string',
            enum: [
              'tab-after',
              'split-right',
              'split-bottom',
              'split-left',
              'split-top'
            ],
            description: trans.__('Dock placement mode for the terminal')
          },
          ref: {
            type: 'string',
            description: trans.__('Reference widget ID to split relative to')
          },
          isPalette: {
            type: 'boolean',
            description: trans.__(
              'Whether the command is called from the command palette'
            )
          }
        }
      }
    }
  });

  commands.addCommand(CommandIDs.open, {
    label: trans.__('Open a terminal by its `name`.'),
    execute: args => {
      const name = args['name'] as string;
      const mode = args['mode'] as TerminalSplitMode | 'tab-after' | undefined;
      const ref = args['ref'] as string | undefined;
      return splitHelpers.openOrCreateTerminalWidget(name, mode, ref);
    },
    describedBy: {
      args: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: trans.__('Terminal session name to open')
          },
          mode: {
            type: 'string',
            enum: [
              'tab-after',
              'split-right',
              'split-bottom',
              'split-left',
              'split-top'
            ],
            description: trans.__('Dock placement mode for opening terminal')
          },
          ref: {
            type: 'string',
            description: trans.__('Reference widget ID to split relative to')
          }
        },
        required: ['name']
      }
    }
  });

  commands.addCommand(CommandIDs.refresh, {
    label: trans.__('Refresh Terminal'),
    caption: trans.__('Refresh the current terminal session'),
    execute: async () => {
      const current = tracker.currentWidget;
      if (!current) {
        return;
      }
      app.shell.activateById(current.id);
      try {
        await current.content.refresh();
        if (current) {
          current.content.activate();
        }
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        Private.showErrorMessage(error);
      }
    },
    icon: args =>
      args['isPalette']
        ? undefined
        : refreshIcon.bindprops({ stylesheet: 'menuItem' }),
    isEnabled,
    describedBy: {
      args: {
        type: 'object',
        properties: {
          isPalette: {
            type: 'boolean',
            description: trans.__(
              'Whether the command is called from the command palette'
            )
          }
        }
      }
    }
  });

  /**
   * Add copy command
   */
  commands.addCommand(CommandIDs.copy, {
    execute: () => {
      const widget = tracker.currentWidget?.content;

      if (!widget) {
        return;
      }

      const text = widget.getSelection();

      if (text) {
        Clipboard.copyToSystem(text);
        // Focus the widget to ensure user can continue typing
        widget.activate();
      }
    },
    isEnabled: () => {
      if (!isEnabled()) {
        return false;
      }

      const widget = tracker.currentWidget?.content;

      if (!widget) {
        return false;
      }

      // Enable command if there is a text selection in the terminal
      return widget.hasSelection();
    },
    icon: copyIcon.bindprops({ stylesheet: 'menuItem' }),
    label: trans.__('Copy'),
    describedBy: {
      args: {
        type: 'object',
        properties: {}
      }
    }
  });

  /**
   * Get the terminal widget the context menu was opened over, falling back
   * to the current terminal.
   */
  const contextMenuTerminal =
    (): MainAreaWidget<ITerminal.ITerminal> | null => {
      const hitNode = app.contextMenuHitTest(node =>
        node.classList.contains('jp-Terminal')
      );
      if (hitNode) {
        const widget = tracker.find(value => value.content.node === hitNode);
        if (widget) {
          return widget;
        }
      }
      return tracker.currentWidget;
    };

  /**
   * Get the URI of the link the context menu was opened over, or `null` if
   * the context menu was not opened over a link.
   */
  const contextMenuLink = (): string | null => {
    const content = contextMenuTerminal()?.content;
    return content instanceof XTerm ? content.contextMenuLink : null;
  };

  /**
   * Add copy link command
   */
  commands.addCommand(CommandIDs.copyLink, {
    execute: () => {
      const link = contextMenuLink();

      if (link) {
        Clipboard.copyToSystem(link);
      }
    },
    isEnabled: () => Boolean(contextMenuLink()),
    // Only show the command when the context menu was opened over a link.
    isVisible: () => Boolean(contextMenuLink()),
    icon: linkIcon.bindprops({ stylesheet: 'menuItem' }),
    label: trans.__('Copy Link Address'),
    describedBy: {
      args: {
        type: 'object',
        properties: {}
      }
    }
  });

  /**
   * Add paste command
   */
  commands.addCommand(CommandIDs.paste, {
    execute: async () => {
      const widget = tracker.currentWidget?.content;

      if (!widget) {
        return;
      }

      // Get data from clipboard
      const clipboard = window.navigator.clipboard;
      const clipboardData: string = await clipboard.readText();

      if (clipboardData) {
        // Paste data to the terminal
        widget.paste(clipboardData);
        // Focus the widget to ensure user can continue typing
        widget.activate();
      }
    },
    isEnabled: () => Boolean(isEnabled() && tracker.currentWidget?.content),
    icon: pasteIcon.bindprops({ stylesheet: 'menuItem' }),
    label: trans.__('Paste'),
    describedBy: {
      args: {
        type: 'object',
        properties: {}
      }
    }
  });

  commands.addCommand(CommandIDs.shutdown, {
    label: trans.__('Shutdown Terminal'),
    execute: () => {
      const current = tracker.currentWidget;
      if (!current) {
        return;
      }

      // The widget is automatically disposed upon session shutdown.
      return current.content.session.shutdown();
    },
    isEnabled,
    describedBy: {
      args: {
        type: 'object',
        properties: {}
      }
    }
  });

  commands.addCommand(CommandIDs.increaseFont, {
    label: trans.__('Increase Terminal Font Size'),
    execute: async () => {
      const { fontSize } = options;
      if (fontSize !== undefined && fontSize < 72) {
        try {
          await settingRegistry.set(plugin.id, 'fontSize', fontSize + 1);
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err));
          Private.showErrorMessage(error);
        }
      }
    },
    describedBy: {
      args: {
        type: 'object',
        properties: {}
      }
    }
  });

  commands.addCommand(CommandIDs.decreaseFont, {
    label: trans.__('Decrease Terminal Font Size'),
    execute: async () => {
      const { fontSize } = options;
      if (fontSize !== undefined && fontSize > 9) {
        try {
          await settingRegistry.set(plugin.id, 'fontSize', fontSize - 1);
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err));
          Private.showErrorMessage(error);
        }
      }
    },
    describedBy: {
      args: {
        type: 'object',
        properties: {}
      }
    }
  });

  const themeDisplayedName = {
    inherit: trans.__('Inherit'),
    light: trans.__('Light'),
    dark: trans.__('Dark')
  };

  commands.addCommand(CommandIDs.setTheme, {
    label: args => {
      if (args.theme === undefined) {
        return trans.__('Set terminal theme to the provided `theme`.');
      }
      const theme = args['theme'] as string;
      const rawTheme = theme[0].toLocaleUpperCase() + theme.slice(1);
      const displayName =
        theme in themeDisplayedName
          ? themeDisplayedName[theme as keyof typeof themeDisplayedName]
          : // Fallback for themes outside `themeDisplayedName`, so there is no
            // literal to extract.
            // eslint-disable-next-line jupyter/no-dynamic-translation
            trans.__(rawTheme);
      return args['isPalette']
        ? trans.__('Use Terminal Theme: %1', displayName)
        : displayName;
    },
    caption: trans.__('Set the terminal theme'),
    isToggled: args => {
      const { theme } = options;
      return args['theme'] === theme;
    },
    execute: async args => {
      const theme = args['theme'] as ITerminal.Theme;
      try {
        await settingRegistry.set(plugin.id, 'theme', theme);
        commands.notifyCommandChanged(CommandIDs.setTheme);
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        Private.showErrorMessage(error);
      }
    },
    describedBy: {
      args: {
        type: 'object',
        properties: {
          theme: {
            type: 'string',
            enum: ['inherit', 'light', 'dark'],
            description: trans.__('Terminal theme to set')
          },
          isPalette: {
            type: 'boolean',
            description:
              'Whether the command is called from the command palette'
          }
        },
        required: ['theme']
      }
    }
  });

  commands.addCommand(CommandIDs.showSidebar, {
    label: trans.__('Show Terminals Sidebar'),
    execute: () => {
      app.shell.activateById(sidebar.id);
    },
    describedBy: {
      args: {
        type: 'object',
        properties: {}
      }
    }
  });

  commands.addCommand(CommandIDs.rename, {
    label: trans.__('Rename Terminal…'),
    isEnabled: () => Boolean(tracker.currentWidget),
    execute: async args => {
      const argName = args['name'];
      const name =
        typeof argName === 'string' && argName.length > 0
          ? argName
          : tracker.currentWidget?.content.session.name;
      if (!name) {
        return;
      }
      const result = await InputDialog.getText({
        title: trans.__('Rename Terminal'),
        label: trans.__('New name (leave empty to reset)'),
        text: workspaceModel.getDisplayTitle(name),
        okLabel: trans.__('Rename')
      });
      if (result.button.accept) {
        workspaceModel.renameTerminal(name, result.value ?? null);
      }
    },
    describedBy: {
      args: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: trans.__('Terminal session name to rename')
          }
        }
      }
    }
  });

  commands.addCommand(CommandIDs.newGroup, {
    label: trans.__('New Terminal Group'),
    execute: () => {
      app.shell.activateById(sidebar.id);
      sidebar.requestNewGroup();
    },
    describedBy: {
      args: {
        type: 'object',
        properties: {}
      }
    }
  });

  commands.addCommand(CommandIDs.toggleMinimalTabs, {
    label: trans.__('Arc Minimal Terminal Tabs'),
    isToggled: () => workspaceModel.minimalTabMode,
    execute: () => {
      workspaceModel.setMinimalTabMode(!workspaceModel.minimalTabMode);
      commands.notifyCommandChanged(CommandIDs.toggleMinimalTabs);
    },
    describedBy: {
      args: {
        type: 'object',
        properties: {}
      }
    }
  });

  commands.addCommand(CommandIDs.reconnect, {
    label: trans.__('Reconnect Terminal (Keep Output)'),
    isEnabled,
    execute: async () => {
      const current = tracker.currentWidget;
      if (!current) {
        return;
      }
      app.shell.activateById(current.id);
      if (current.content.reconnect) {
        await current.content.reconnect();
      } else {
        await current.content.session.reconnect();
      }
      current.content.activate();
    },
    describedBy: {
      args: {
        type: 'object',
        properties: {}
      }
    }
  });

  commands.addCommand(CommandIDs.setRenderer, {
    label: args => {
      const renderer = args['renderer'] as string | undefined;
      if (renderer === 'dom') {
        return trans.__('Use Terminal Renderer: DOM (Crisp Fallback)');
      }
      if (renderer === 'webgl') {
        return trans.__('Use Terminal Renderer: WebGL');
      }
      return trans.__('Use Terminal Renderer: Auto');
    },
    isToggled: args => (options.renderer ?? 'auto') === args['renderer'],
    execute: async args => {
      const renderer = (args['renderer'] as ITerminal.Renderer) ?? 'auto';
      try {
        await settingRegistry.set(plugin.id, 'renderer', renderer);
        commands.notifyCommandChanged(CommandIDs.setRenderer);
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        Private.showErrorMessage(error);
      }
    },
    describedBy: {
      args: {
        type: 'object',
        properties: {
          renderer: {
            type: 'string',
            enum: ['auto', 'webgl', 'dom'],
            description: trans.__('Terminal renderer backend')
          }
        }
      }
    }
  });

  const registerSplitCommand = (
    id: string,
    label: string,
    mode: TerminalSplitMode
  ): void => {
    commands.addCommand(id, {
      label,
      execute: async args => {
        const explicitRef = args['ref'] as string | undefined;
        const refWidget = explicitRef
          ? tracker.find(w => w.id === explicitRef)
          : (tracker.currentWidget ?? app.shell.currentWidget);
        const refId = explicitRef ?? refWidget?.id;
        if (refWidget && refWidget instanceof MainAreaWidget) {
          const maybeTerm = refWidget.content as Partial<ITerminal.ITerminal>;
          const sourceName = maybeTerm.session?.name;
          if (sourceName) {
            const sourceGroup = workspaceModel.findGroupOf(sourceName);
            if (sourceGroup) {
              workspaceModel.setPendingGroup(sourceGroup.id);
            }
          }
        }
        return commands.execute(CommandIDs.createNew, {
          mode,
          ...(refId ? { ref: refId } : {})
        });
      },
      describedBy: {
        args: {
          type: 'object',
          properties: {
            ref: {
              type: 'string',
              description: trans.__('Reference widget ID to split relative to')
            }
          }
        }
      }
    });
  };

  registerSplitCommand(
    CommandIDs.splitRight,
    trans.__('Split Terminal Right'),
    'split-right'
  );
  registerSplitCommand(
    CommandIDs.splitDown,
    trans.__('Split Terminal Down'),
    'split-bottom'
  );
  registerSplitCommand(
    CommandIDs.splitLeft,
    trans.__('Split Terminal Left'),
    'split-left'
  );
  registerSplitCommand(
    CommandIDs.splitUp,
    trans.__('Split Terminal Up'),
    'split-top'
  );

  commands.addCommand(CommandIDs.toggleZoomPane, {
    label: trans.__('Toggle Maximize Terminal Split Pane'),
    isToggled: () => splitHelpers.isPaneZoomed(),
    execute: () => {
      splitHelpers.toggleZoomPane();
      commands.notifyCommandChanged(CommandIDs.toggleZoomPane);
    },
    describedBy: {
      args: {
        type: 'object',
        properties: {}
      }
    }
  });

  commands.addCommand(CommandIDs.focusNextPane, {
    label: trans.__('Focus Next Terminal Pane'),
    execute: () => splitHelpers.cycleTerminalPane(1),
    describedBy: {
      args: {
        type: 'object',
        properties: {}
      }
    }
  });

  commands.addCommand(CommandIDs.focusPrevPane, {
    label: trans.__('Focus Previous Terminal Pane'),
    execute: () => splitHelpers.cycleTerminalPane(-1),
    describedBy: {
      args: {
        type: 'object',
        properties: {}
      }
    }
  });

  commands.addCommand(CommandIDs.tileGroup, {
    label: trans.__('Tile Terminal Group in Split Grid'),
    execute: async args => {
      const groupId = args['groupId'] as string | undefined;
      if (groupId) {
        await splitHelpers.tileGroupTerminals(groupId);
      }
    },
    describedBy: {
      args: {
        type: 'object',
        properties: {
          groupId: {
            type: 'string',
            description: trans.__('Terminal group ID to tile')
          }
        },
        required: ['groupId']
      }
    }
  });

  commands.addCommand(CommandIDs.tileLayout, {
    label: args => {
      const preset = args['preset'] as TerminalTilePreset | undefined;
      if (preset === '2x2') {
        return trans.__('Tile Terminals: 2×2 Quad Grid');
      }
      if (preset === '1+2') {
        return trans.__('Tile Terminals: 1 Main + 2 Stacked');
      }
      if (preset === '2x1') {
        return trans.__('Tile Terminals: 2×1 Top & Bottom');
      }
      return trans.__('Tile Terminals: 1×2 Side by Side');
    },
    execute: async args => {
      const preset =
        (args['preset'] as TerminalTilePreset | undefined) ?? '1x2';
      await splitHelpers.applyTilePreset(preset);
    },
    describedBy: {
      args: {
        type: 'object',
        properties: {
          preset: {
            type: 'string',
            enum: ['1x2', '2x1', '1+2', '2x2'],
            description: trans.__('Split layout preset')
          }
        }
      }
    }
  });

  commands.addCommand(CommandIDs.toggleSyncPanes, {
    label: trans.__('Toggle Synchronize Terminal Panes (Broadcast Input)'),
    isToggled: () => splitHelpers.isSyncPanesEnabled(),
    execute: () => {
      splitHelpers.toggleSyncPanes();
    },
    describedBy: {
      args: {
        type: 'object',
        properties: {}
      }
    }
  });

  commands.addCommand(CommandIDs.swapPaneNext, {
    label: trans.__('Swap Active Terminal Pane with Next'),
    execute: () => splitHelpers.swapActivePane(1),
    describedBy: {
      args: {
        type: 'object',
        properties: {}
      }
    }
  });

  commands.addCommand(CommandIDs.swapPanePrev, {
    label: trans.__('Swap Active Terminal Pane with Previous'),
    execute: () => splitHelpers.swapActivePane(-1),
    describedBy: {
      args: {
        type: 'object',
        properties: {}
      }
    }
  });

  commands.addCommand(CommandIDs.equalizePanes, {
    label: trans.__('Equalize Terminal Split Pane Sizes'),
    execute: () => splitHelpers.equalizePanes(),
    describedBy: {
      args: {
        type: 'object',
        properties: {}
      }
    }
  });

  commands.addCommand(CommandIDs.cycleLayout, {
    label: trans.__('Cycle Terminal Split Layouts'),
    execute: () => splitHelpers.cycleLayout(),
    describedBy: {
      args: {
        type: 'object',
        properties: {}
      }
    }
  });

  commands.addCommand(CommandIDs.breakPane, {
    label: trans.__('Break Terminal Pane Out to Full Tab'),
    execute: () => splitHelpers.breakPaneOut(),
    describedBy: {
      args: {
        type: 'object',
        properties: {}
      }
    }
  });

  commands.addCommand(CommandIDs.displayPanes, {
    label: trans.__('Display Terminal Pane Numbers (1-9 Jump)'),
    execute: () => splitHelpers.displayPaneNumbers(),
    describedBy: {
      args: {
        type: 'object',
        properties: {}
      }
    }
  });

  (
    [
      [CommandIDs.focusPaneLeft, trans.__('Focus Terminal Pane Left'), 'left'],
      [
        CommandIDs.focusPaneRight,
        trans.__('Focus Terminal Pane Right'),
        'right'
      ],
      [CommandIDs.focusPaneUp, trans.__('Focus Terminal Pane Up'), 'up'],
      [CommandIDs.focusPaneDown, trans.__('Focus Terminal Pane Down'), 'down']
    ] as const
  ).forEach(([id, label, dir]) => {
    commands.addCommand(id, {
      label,
      execute: () => splitHelpers.focusPaneInDirection(dir),
      describedBy: {
        args: {
          type: 'object',
          properties: {}
        }
      }
    });
  });

  // All commands with isEnabled defined directly or in a semantic commands
  const commandIds = [
    CommandIDs.refresh,
    CommandIDs.reconnect,
    CommandIDs.copy,
    CommandIDs.paste,
    CommandIDs.shutdown,
    CommandIDs.rename
  ];
  const notify = () => {
    commandIds.forEach(id => commands.notifyCommandChanged(id));
  };
  tracker.currentChanged.connect(notify);
  app.shell.currentChanged?.connect(notify);
}

/**
 * A namespace for private data.
 */
namespace Private {
  /**
   * Whether a setting key is a terminal widget option.
   */
  export function isTerminalOption(
    key: string
  ): key is keyof ITerminal.IOptions {
    return TERMINAL_OPTION_KEYS.has(key);
  }

  /**
   * Get valid terminal title entries from persisted state.
   */
  export function terminalTitleEntries(state: unknown): [string, string][] {
    if (typeof state !== 'object' || state === null || Array.isArray(state)) {
      return [];
    }

    return Object.entries(state).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string'
    );
  }

  /**
   *  Utility function for consistent error reporting
   */
  export function showErrorMessage(error: Error): void {
    console.error(`Failed to configure ${plugin.id}: ${error.message}`);
  }
}

class EscapeHintModel extends VDomModel {
  get isActive(): boolean {
    return this._isActive;
  }

  setActive(active: boolean): void {
    if (this._isActive === active) {
      return;
    }
    this._isActive = active;
    this.stateChanged.emit(undefined);
  }

  private _isActive = false;
}

class EscapeHintStatus extends VDomRenderer<EscapeHintModel> {
  constructor(options: EscapeHintStatus.IOptions) {
    super(new EscapeHintModel());
    this._text = options.text;
    this.addClass('jp-mod-highlighted');
  }

  render() {
    return TextItem({ source: this._text });
  }

  private _text: string;
}

namespace EscapeHintStatus {
  export interface IOptions {
    text: string;
  }
}

interface IArcTerminalHeaderState {
  showSidebarBtn: boolean;
  showZoomBtn: boolean;
  isZoomed: boolean;
  showFocusDot: boolean;
  agent?: IAgentDisplayInfo;
}

/**
 * Calm, Arc-inspired terminal pane bar rendered at the top of every terminal.
 * Builds its DOM once and updates in-place so mousedown focus changes never
 * detach buttons before click events fire.
 */
class ArcTerminalHeader extends Widget {
  constructor(
    name: string,
    model: TerminalWorkspaceModel,
    callbacks: {
      onToggleSidebar: () => void;
      onSplitRight: () => void;
      onSplitDown: () => void;
      onToggleZoom: () => void;
      onToggleSync: () => void;
      isSynced: () => boolean;
      onOpenDiff: () => void;
      onWatchPane: () => void;
      onShareTerminal: () => void;
      onUploadImage: () => void;
      onRedraw: () => void;
      onClearAttention: () => void;
      onRename: () => void;
      onShutdown: () => void;
    },
    translator: ITranslator
  ) {
    super();
    this._name = name;
    this._model = model;
    this._callbacks = callbacks;
    this._trans = translator.load('jupyterlab');
    this.addClass('jp-Terminal-arcHeader');

    const makeIconBtn = (
      svgPaths: string,
      label: string,
      onClick: () => void,
      extraClass?: string
    ): HTMLButtonElement => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = extraClass
        ? `jp-Terminal-arcHeaderIconBtn ${extraClass}`
        : 'jp-Terminal-arcHeaderIconBtn';
      btn.title = label;
      btn.setAttribute('aria-label', label);
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 16 16');
      svg.setAttribute('width', '13');
      svg.setAttribute('height', '13');
      svg.setAttribute('fill', 'none');
      svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-width', '1.4');
      svg.setAttribute('stroke-linecap', 'round');
      svg.setAttribute('stroke-linejoin', 'round');
      svg.setAttribute('aria-hidden', 'true');
      for (const spec of svgPaths.split('|')) {
        if (spec.startsWith('R:')) {
          const [x, y, w, h, rx] = spec.slice(2).split(',');
          const rect = document.createElementNS(
            'http://www.w3.org/2000/svg',
            'rect'
          );
          rect.setAttribute('x', x);
          rect.setAttribute('y', y);
          rect.setAttribute('width', w);
          rect.setAttribute('height', h);
          rect.setAttribute('rx', rx);
          svg.appendChild(rect);
        } else {
          const path = document.createElementNS(
            'http://www.w3.org/2000/svg',
            'path'
          );
          path.setAttribute('d', spec);
          svg.appendChild(path);
        }
      }
      btn.appendChild(svg);
      btn.addEventListener('mousedown', event => {
        event.stopPropagation();
      });
      btn.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        btn.blur();
        onClick();
      });
      return btn;
    };

    // Far-left: Sidebar toggle (shown only on the top-left pane in Full Screen)
    this._sidebarBtn = makeIconBtn(
      'M3 3v10|M6.5 8h6.5|M9.5 5.2L6.5 8l3 2.8',
      this._trans.__('Show / Hide Left Sidebar'),
      () => this._callbacks.onToggleSidebar()
    );
    this.node.appendChild(this._sidebarBtn);

    // Subtle active-pane indicator dot (shown only when multiple panes are split)
    this._focusDot = document.createElement('span');
    this._focusDot.className = 'jp-Terminal-arcHeaderFocusDot';
    this._focusDot.setAttribute('aria-hidden', 'true');
    this.node.appendChild(this._focusDot);

    // Space badge (hidden when ungrouped)
    this._spaceBadge = document.createElement('span');
    this._spaceBadge.className = 'jp-Terminal-arcHeaderSpace';
    this._spaceDot = document.createElement('span');
    this._spaceDot.className = 'jp-TerminalSidebar-colorDot';
    this._spaceLabel = document.createElement('span');
    this._spaceBadge.appendChild(this._spaceDot);
    this._spaceBadge.appendChild(this._spaceLabel);
    this.node.appendChild(this._spaceBadge);

    // Remote machine host badge (hidden for local terminals)
    this._nodeBadge = document.createElement('span');
    this._nodeBadge.className = 'jp-Terminal-arcHeaderNodeBadge';
    this._nodeBadge.style.display = 'none';
    this.node.appendChild(this._nodeBadge);

    // Editable title
    this._titleEl = document.createElement('span');
    this._titleEl.className = 'jp-Terminal-arcHeaderTitle';
    this._titleEl.addEventListener('dblclick', event => {
      event.stopPropagation();
      this._callbacks.onRename();
    });
    this.node.appendChild(this._titleEl);

    // Clickable Git Branch + Diff pill (e.g. "main +42 -8") -> opens Visual Diff panel
    this._gitBtn = document.createElement('button');
    this._gitBtn.type = 'button';
    this._gitBtn.className = 'jp-Terminal-arcHeaderGitPill';
    this._gitBtn.style.display = 'none';
    this._gitBtn.addEventListener('mousedown', event => {
      event.stopPropagation();
    });
    this._gitBtn.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      this._gitBtn.blur();
      this._callbacks.onOpenDiff();
    });
    this.node.appendChild(this._gitBtn);

    // Semantic Agent attention/state badge (hidden when idle)
    this._agentBtn = document.createElement('button');
    this._agentBtn.type = 'button';
    this._agentBtn.className = 'jp-Terminal-arcHeaderAgentPill';
    this._agentBtn.style.display = 'none';
    this._agentBtn.addEventListener('mousedown', event => {
      event.stopPropagation();
    });
    this._agentBtn.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      this._agentBtn.blur();
      this._callbacks.onClearAttention();
    });
    this.node.appendChild(this._agentBtn);

    const spacer = document.createElement('span');
    spacer.className = 'jp-Terminal-arcHeaderSpacer';
    this.node.appendChild(spacer);

    // SYNC ON badge (shown only when Sync Panes is active to avoid resting clutter)
    this._syncBtn = document.createElement('button');
    this._syncBtn.type = 'button';
    this._syncBtn.className = 'jp-Terminal-arcHeaderBtn jp-mod-sync-on';
    this._syncBtn.textContent = this._trans.__('SYNC ON');
    this._syncBtn.title = this._trans.__(
      'Sync Panes active — click to turn off broadcast input (⌥⌘I)'
    );
    this._syncBtn.addEventListener('mousedown', event => {
      event.stopPropagation();
    });
    this._syncBtn.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      this._syncBtn.blur();
      this._callbacks.onToggleSync();
    });
    this.node.appendChild(this._syncBtn);

    // Watch Mode Bell (idle completion / keyword alert for any terminal pane)
    this._watchBtn = makeIconBtn(
      'M8 2a4 4 0 0 0-4 4v2.6L2.8 11h10.4L12 8.6V6a4 4 0 0 0-4-4Z|M6.4 12.6a1.7 1.7 0 0 0 3.2 0',
      this._trans.__('Watch Pane (alert on output stop or keyword)'),
      () => this._callbacks.onWatchPane(),
      'jp-Terminal-arcHeaderWatchBtn'
    );
    this.node.appendChild(this._watchBtn);

    // Share single terminal via scoped link (interactive or view-only)
    this._shareBtn = makeIconBtn(
      'M10.5 3.5a2 2 0 1 1 0 4 2 2 0 0 1 0-4Z|M5.5 6a2 2 0 1 1 0 4 2 2 0 0 1 0-4Z|M10.5 8.5a2 2 0 1 1 0 4 2 2 0 0 1 0-4Z|M7.3 7.1l1.4-.7|M7.3 8.9l1.4.7',
      this._trans.__('Share Single Terminal Link…'),
      () => this._callbacks.onShareTerminal(),
      'jp-Terminal-arcHeaderShareBtn'
    );
    this.node.appendChild(this._shareBtn);

    // Upload Image over HTTP (works on remote servers without SSH / xclip / HTTPS)
    this._imageBtn = makeIconBtn(
      'R:2,3,12,10,1.6|M2.5 11.2l3.1-3.2 2.4 2.4 2.2-2.2 3.3 3|M5.6 6.2h.01',
      this._trans.__(
        'Upload Image to Terminal (works without SSH/xclip; or use ⌘V / Drag & Drop)'
      ),
      () => this._callbacks.onUploadImage()
    );
    this.node.appendChild(this._imageBtn);

    // Force TUI repaint + SIGWINCH size sync (fixes agy / Claude Code / Codex after split/resize)
    this._redrawBtn = makeIconBtn(
      'M13 8a5 5 0 1 1-1.35-3.4|M13 2.5v2.6h-2.6',
      this._trans.__(
        'Redraw & Sync Size (fixes TUI display after split or resize)'
      ),
      () => this._callbacks.onRedraw(),
      'jp-Terminal-arcHeaderRedrawBtn'
    );
    this.node.appendChild(this._redrawBtn);

    // Split Right (left pane + plus on right = unmistakable "add split right")
    this._splitRightBtn = makeIconBtn(
      'R:1.8,2.5,5.2,11,1.4|M11.6 5.5v5|M9.1 8h5',
      this._trans.__('Split New Terminal to Right (⌘D)'),
      () => this._callbacks.onSplitRight(),
      'jp-Terminal-arcHeaderSplitBtn'
    );
    this.node.appendChild(this._splitRightBtn);

    // Split Down (top pane + plus below = unmistakable "add split below")
    this._splitDownBtn = makeIconBtn(
      'R:2,2,12,5,1.4|M8 9.2v4.8|M5.6 11.6h4.8',
      this._trans.__('Split New Terminal Below (⌘⇧D)'),
      () => this._callbacks.onSplitDown(),
      'jp-Terminal-arcHeaderSplitBtn'
    );
    this.node.appendChild(this._splitDownBtn);

    // Per-pane Zoom / Restore toggle (shown only when 2+ panes are split or zoomed)
    this._zoomBtn = makeIconBtn(
      'M9.5 2.5h4v4|M13.5 2.5L9 7|M6.5 13.5h-4v-4|M2.5 13.5L7 9',
      this._trans.__('Zoom Pane (⌘⇧↵)'),
      () => this._callbacks.onToggleZoom(),
      'jp-Terminal-arcHeaderSplitBtn'
    );
    this.node.appendChild(this._zoomBtn);

    // Hide / Minimize pane (keeps backend terminal running; shut down from left sidebar)
    this._closeBtn = makeIconBtn(
      'M4 4l8 8M12 4l-8 8',
      this._trans.__(
        'Hide Pane (keeps terminal running in background; shut down from sidebar)'
      ),
      () => this._callbacks.onShutdown()
    );
    this.node.appendChild(this._closeBtn);

    this.refresh();
  }

  refresh(state?: IArcTerminalHeaderState): void {
    if (this.isDisposed) {
      return;
    }
    if (state) {
      this._lastState = state;
    }
    const effectiveState = this._lastState;

    this._sidebarBtn.style.display = effectiveState.showSidebarBtn
      ? 'inline-flex'
      : 'none';
    this._focusDot.style.display = effectiveState.showFocusDot
      ? 'inline-block'
      : 'none';

    const group = this._model.findGroupOf(this._name);
    if (group) {
      this._spaceBadge.style.display = 'inline-flex';
      this._spaceDot.className = `jp-TerminalSidebar-colorDot jp-mod-color-${group.color}`;
      this._spaceLabel.textContent = group.name;
    } else {
      this._spaceBadge.style.display = 'none';
    }

    const displayTitle = this._model.getDisplayTitle(this._name);
    const fullShellTitle = this._model.getShellTitle(this._name);
    this._titleEl.textContent = displayTitle;
    this._titleEl.title =
      fullShellTitle && fullShellTitle !== displayTitle
        ? `${fullShellTitle} — ${this._trans.__('Double-click to rename')}`
        : this._trans.__('Double-click to rename terminal');

    const agent = effectiveState.agent;
    if (agent?.nodeId) {
      this._nodeBadge.style.display = 'inline-flex';
      this._nodeBadge.textContent = `🌐 ${agent.nodeName || agent.nodeId}`;
      this._nodeBadge.title = this._trans.__(
        'Remote machine: %1',
        agent.nodeName || agent.nodeId
      );
    } else {
      this._nodeBadge.style.display = 'none';
    }
    if (agent?.branch) {
      const added = agent.added ?? 0;
      const deleted = agent.deleted ?? 0;
      const diffPart = added > 0 || deleted > 0 ? ` +${added} -${deleted}` : '';
      this._gitBtn.style.display = 'inline-flex';
      this._gitBtn.textContent = `${agent.isWorktree ? '⎇ ' : ''}${agent.branch}${diffPart}`;
      this._gitBtn.classList.toggle(
        'jp-mod-dirty',
        added > 0 || deleted > 0
      );
      this._gitBtn.title = this._trans.__(
        'Click to open Visual Git Diff (%1)',
        agent.branch
      );
    } else {
      this._gitBtn.style.display = 'none';
    }

    if (agent && agent.state !== 'idle') {
      this._agentBtn.style.display = 'inline-flex';
      this._agentBtn.className = `jp-Terminal-arcHeaderAgentPill jp-mod-${agent.state}`;
      const prefix = agent.agentKind ? `${agent.agentKind} · ` : '';
      if (agent.state === 'needs_attention') {
        this._agentBtn.textContent =
          agent.summary || `${prefix}${this._trans.__('Waiting')}`;
      } else if (agent.state === 'error') {
        this._agentBtn.textContent =
          agent.summary || `${prefix}${this._trans.__('Error')}`;
      } else if (agent.state === 'done') {
        this._agentBtn.textContent = `${prefix}${this._trans.__('Done')}`;
      } else {
        this._agentBtn.textContent = agent.agentKind
          ? `${agent.agentKind} · ${this._trans.__('Working')}`
          : agent.foregroundProcess || this._trans.__('Running');
      }
      this._agentBtn.title =
        agent.summary ||
        this._trans.__('Agent status — click to acknowledge');
    } else if (agent?.agentKind) {
      this._agentBtn.style.display = 'inline-flex';
      this._agentBtn.className = 'jp-Terminal-arcHeaderAgentPill jp-mod-idle';
      this._agentBtn.textContent = `${agent.agentKind} · ${this._trans.__('Ready')}`;
      this._agentBtn.title = this._trans.__(
        '%1 is ready for your next prompt',
        agent.agentKind
      );
    } else {
      this._agentBtn.style.display = 'none';
    }

    const synced = this._callbacks.isSynced();
    this._syncBtn.style.display = synced ? 'inline-flex' : 'none';

    const watching = Boolean(agent?.isWatching);
    this._watchBtn.classList.toggle('jp-mod-watching', watching);
    const watchTitle = watching
      ? this._trans.__(
          'Watching (%1) — click to edit or stop',
          agent?.watchLabel || this._trans.__('active')
        )
      : this._trans.__('Watch Pane (alert when output stops or matches keyword)');
    this._watchBtn.title = watchTitle;
    this._watchBtn.setAttribute('aria-label', watchTitle);

    this._zoomBtn.style.display = effectiveState.showZoomBtn
      ? 'inline-flex'
      : 'none';
    this._zoomBtn.classList.toggle('jp-mod-active', effectiveState.isZoomed);
    const zoomLabel = effectiveState.isZoomed
      ? this._trans.__('Restore Split Panes (⌘⇧↵)')
      : this._trans.__('Zoom Pane (⌘⇧↵)');
    this._zoomBtn.title = zoomLabel;
    this._zoomBtn.setAttribute('aria-label', zoomLabel);
  }

  private _name: string;
  private _model: TerminalWorkspaceModel;
  private _callbacks: {
    onToggleSidebar: () => void;
    onSplitRight: () => void;
    onSplitDown: () => void;
    onToggleZoom: () => void;
    onToggleSync: () => void;
    isSynced: () => boolean;
    onOpenDiff: () => void;
    onWatchPane: () => void;
    onShareTerminal: () => void;
    onUploadImage: () => void;
    onRedraw: () => void;
    onClearAttention: () => void;
    onRename: () => void;
    onShutdown: () => void;
  };
  private _trans: ReturnType<ITranslator['load']>;
  private _lastState: IArcTerminalHeaderState = {
    showSidebarBtn: false,
    showZoomBtn: false,
    isZoomed: false,
    showFocusDot: false
  };
  private _sidebarBtn: HTMLButtonElement;
  private _focusDot: HTMLSpanElement;
  private _spaceBadge: HTMLSpanElement;
  private _spaceDot: HTMLSpanElement;
  private _spaceLabel: HTMLSpanElement;
  private _nodeBadge: HTMLSpanElement;
  private _titleEl: HTMLSpanElement;
  private _gitBtn: HTMLButtonElement;
  private _agentBtn: HTMLButtonElement;
  private _syncBtn: HTMLButtonElement;
  private _watchBtn: HTMLButtonElement;
  private _shareBtn: HTMLButtonElement;
  private _imageBtn: HTMLButtonElement;
  private _redrawBtn: HTMLButtonElement;
  private _splitRightBtn: HTMLButtonElement;
  private _splitDownBtn: HTMLButtonElement;
  private _zoomBtn: HTMLButtonElement;
  private _closeBtn: HTMLButtonElement;
}
