/*
 * Copyright (c) Jupyter Development Team.
 * Distributed under the terms of the Modified BSD License.
 */

import type {
  JupyterFrontEnd,
  JupyterFrontEndPlugin
} from '@jupyterlab/application';
import { ILabShell } from '@jupyterlab/application';
import { IThemeManager } from '@jupyterlab/apputils';
import type { TranslationBundle } from '@jupyterlab/translation';
import { ITranslator, nullTranslator } from '@jupyterlab/translation';
import { ReactWidget } from '@jupyterlab/ui-components';
import type { Widget } from '@lumino/widgets';
import { DockPanel } from '@lumino/widgets';
import * as React from 'react';

const MENU_COLLAPSED_CLASS = 'jp-mod-menuCollapsed';
const ZEN_MODE_CLASS = 'jp-mod-zenMode';
const MOBILE_VIEWPORT_CLASS = 'jp-mod-mobileViewport';
const MOBILE_DRAWER_OPEN_CLASS = 'jp-mod-mobileDrawerOpen';
const MOBILE_MEDIA_QUERY = '(max-width: 768px)';
const DARK_THEME_NAME = 'JupyterLab Dark';
const LIGHT_THEME_NAME = 'JupyterLab Light';
const UI_THEME_STORAGE_KEY = 'orbitterm:ui-theme';
const UI_THEME_EVENT = 'orbitterm:ui-theme-changed';
type OrbitUiTheme = 'classic' | 'rex';

function readStoredUiTheme(): OrbitUiTheme {
  try {
    const raw = window.localStorage.getItem(UI_THEME_STORAGE_KEY);
    if (raw === 'rex' || raw === 'classic') {
      return raw;
    }
  } catch {
    // Ignore storage access errors.
  }
  return 'classic';
}

function applyUiTheme(theme: OrbitUiTheme): void {
  try {
    document.documentElement.setAttribute('data-orbit-ui-theme', theme);
    window.localStorage.setItem(UI_THEME_STORAGE_KEY, theme);
    window.dispatchEvent(
      new CustomEvent<OrbitUiTheme>(UI_THEME_EVENT, { detail: theme })
    );
  } catch {
    // Ignore DOM/storage access errors.
  }
}

function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') {
    return false;
  }
  const source = `${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`;
  return /Mac|iPhone|iPad|iPod/i.test(source);
}

function isEditableOrTerminalTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  if (target.closest('.jp-Terminal') || target.closest('.cm-editor')) {
    return true;
  }
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    return true;
  }
  return target.isContentEditable;
}

interface IMenuToggleProps {
  expanded: boolean;
  onToggle: () => void;
  trans: TranslationBundle;
}

const MenuToggleButton: React.FC<IMenuToggleProps> = ({
  expanded,
  onToggle,
  trans
}) => {
  return (
    <button
      type="button"
      className={`jp-CommandHeader-pill jp-CommandHeader-menuToggle${
        expanded ? ' jp-mod-active' : ''
      }`}
      aria-expanded={expanded}
      aria-label={trans.__('Toggle Classic Menu Bar')}
      title={
        expanded
          ? trans.__('Collapse classic menu bar')
          : trans.__('Show classic menu bar (File, Edit, View…)')
      }
      onClick={event => {
        event.preventDefault();
        event.currentTarget.blur();
        onToggle();
      }}
    >
      <svg
        className="jp-CommandHeader-icon"
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
      >
        <path
          d="M2.5 4.25h11M2.5 8h11M2.5 11.75h11"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
      </svg>
      <span className="jp-CommandHeader-menuLabel">{trans.__('Menu')}</span>
    </button>
  );
};

interface IOmniSearchProps {
  onActivate: () => void;
  shortcutLabel: string;
  trans: TranslationBundle;
}

const OmniSearchTrigger: React.FC<IOmniSearchProps> = ({
  onActivate,
  shortcutLabel,
  trans
}) => {
  return (
    <div className="jp-CommandHeader-centerWrap">
      <button
        type="button"
        className="jp-CommandHeader-omniPill"
        aria-label={trans.__('Open Command Palette')}
        title={trans.__(
          'Search commands, files, and terminals (%1)',
          shortcutLabel
        )}
        onClick={event => {
          event.preventDefault();
          event.currentTarget.blur();
          onActivate();
        }}
      >
        <svg
          className="jp-CommandHeader-icon"
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
        >
          <circle
            cx="7"
            cy="7"
            r="4.5"
            stroke="currentColor"
            strokeWidth="1.4"
          />
          <path
            d="M10.4 10.4L13.5 13.5"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
          />
        </svg>
        <span className="jp-CommandHeader-omniText">
          {trans.__('Search commands, files, terminals…')}
        </span>
        <kbd className="jp-CommandHeader-kbd">{shortcutLabel}</kbd>
      </button>
    </div>
  );
};

interface IQuickActionsProps {
  isDarkTheme: boolean;
  uiTheme: OrbitUiTheme;
  isZenMode: boolean;
  onNewTerminal: () => void;
  onToggleSidebar: () => void;
  onToggleTheme: () => void;
  onToggleUiTheme: () => void;
  onToggleZen: () => void;
  trans: TranslationBundle;
}

const QuickActionsBar: React.FC<IQuickActionsProps> = ({
  isDarkTheme,
  uiTheme,
  isZenMode,
  onNewTerminal,
  onToggleSidebar,
  onToggleTheme,
  onToggleUiTheme,
  onToggleZen,
  trans
}) => {
  return (
    <div className="jp-CommandHeader-actions">
      <button
        type="button"
        className="jp-CommandHeader-pill jp-CommandHeader-primaryPill"
        title={trans.__('Launch a new terminal')}
        onClick={event => {
          event.preventDefault();
          event.currentTarget.blur();
          onNewTerminal();
        }}
      >
        <svg
          className="jp-CommandHeader-icon"
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M3 4.5L6.5 8L3 11.5M8.5 11.5H13"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
        <span>{trans.__('New Terminal')}</span>
      </button>

      <button
        type="button"
        className="jp-CommandHeader-iconBtn"
        aria-label={trans.__('Toggle Left Sidebar')}
        title={trans.__('Toggle Left Sidebar')}
        onClick={event => {
          event.preventDefault();
          event.currentTarget.blur();
          onToggleSidebar();
        }}
      >
        <svg
          className="jp-CommandHeader-icon"
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
        >
          <rect
            x="2"
            y="2.5"
            width="12"
            height="11"
            rx="2"
            stroke="currentColor"
            strokeWidth="1.35"
          />
          <path d="M5.75 2.5v11" stroke="currentColor" strokeWidth="1.35" />
        </svg>
      </button>

      <button
        type="button"
        className="jp-CommandHeader-iconBtn"
        aria-label={
          isDarkTheme
            ? trans.__('Switch to Light Theme')
            : trans.__('Switch to Dark Theme')
        }
        title={
          isDarkTheme
            ? trans.__('Switch to Light Theme')
            : trans.__('Switch to Dark Theme')
        }
        onClick={event => {
          event.preventDefault();
          event.currentTarget.blur();
          onToggleTheme();
        }}
      >
        {isDarkTheme ? (
          <svg
            className="jp-CommandHeader-icon"
            viewBox="0 0 16 16"
            fill="none"
            aria-hidden="true"
          >
            <circle
              cx="8"
              cy="8"
              r="3"
              stroke="currentColor"
              strokeWidth="1.35"
            />
            <path
              d="M8 1.75v1.5M8 12.75v1.5M1.75 8h1.5M12.75 8h1.5M3.58 3.58l1.06 1.06M11.36 11.36l1.06 1.06M12.42 3.58l-1.06 1.06M4.64 11.36l-1.06 1.06"
              stroke="currentColor"
              strokeWidth="1.35"
              strokeLinecap="round"
            />
          </svg>
        ) : (
          <svg
            className="jp-CommandHeader-icon"
            viewBox="0 0 16 16"
            fill="none"
            aria-hidden="true"
          >
            <path
              d="M12.75 9.85A5 5 0 016.15 3.25a5.25 5.25 0 106.6 6.6z"
              stroke="currentColor"
              strokeWidth="1.35"
              strokeLinejoin="round"
            />
          </svg>
        )}
      </button>

      <button
        type="button"
        className={`jp-CommandHeader-pill jp-CommandHeader-styleBtn${
          uiTheme === 'rex' ? ' jp-mod-active' : ''
        }`}
        aria-label={trans.__('Switch Page Style (Orbit Classic / Rex Studio)')}
        title={
          uiTheme === 'rex'
            ? trans.__('Page Style: Rex Studio — click to switch to Orbit Classic')
            : trans.__('Page Style: Orbit Classic — click to switch to Rex Studio')
        }
        onClick={event => {
          event.preventDefault();
          event.currentTarget.blur();
          onToggleUiTheme();
        }}
      >
        <svg
          className="jp-CommandHeader-icon"
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
        >
          <rect
            x="2"
            y="2.5"
            width="12"
            height="11"
            rx="2.2"
            stroke="currentColor"
            strokeWidth="1.35"
          />
          <path
            d="M2 6h12M6 6v7.5"
            stroke="currentColor"
            strokeWidth="1.25"
          />
        </svg>
        <span>
          {uiTheme === 'rex' ? trans.__('Rex') : trans.__('Classic')}
        </span>
      </button>

      <button
        type="button"
        className={`jp-CommandHeader-pill jp-CommandHeader-zenBtn${
          isZenMode ? ' jp-mod-active' : ''
        }`}
        aria-pressed={isZenMode}
        title={
          isZenMode
            ? trans.__('Exit Full Screen (⌘⇧F)')
            : trans.__('Full Screen (⌘⇧F)')
        }
        onClick={event => {
          event.preventDefault();
          event.currentTarget.blur();
          onToggleZen();
        }}
      >
        <svg
          className="jp-CommandHeader-icon"
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M2.5 6V3.5A1 1 0 013.5 2.5H6M10 2.5h2.5a1 1 0 011 1V6M13.5 10v2.5a1 1 0 01-1 1H10M6 13.5H3.5a1 1 0 01-1-1V10"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinecap="round"
          />
        </svg>
        <span>
          {isZenMode ? trans.__('Exit Full Screen') : trans.__('Full Screen')}
        </span>
      </button>
    </div>
  );
};

class CommandHeaderMenuWidget extends ReactWidget {
  constructor(
    private readonly _getExpanded: () => boolean,
    private readonly _onToggle: () => void,
    private readonly _trans: TranslationBundle
  ) {
    super();
    this.id = 'jp-CommandHeader-menuToggleWidget';
    this.addClass('jp-CommandHeader-slot');
  }

  protected render(): React.ReactElement {
    return (
      <MenuToggleButton
        expanded={this._getExpanded()}
        onToggle={this._onToggle}
        trans={this._trans}
      />
    );
  }
}

class CommandHeaderOmniWidget extends ReactWidget {
  constructor(
    private readonly _onActivate: () => void,
    private readonly _shortcutLabel: string,
    private readonly _trans: TranslationBundle
  ) {
    super();
    this.id = 'jp-CommandHeader-omniWidget';
    this.addClass('jp-CommandHeader-centerSlot');
  }

  protected render(): React.ReactElement {
    return (
      <OmniSearchTrigger
        onActivate={this._onActivate}
        shortcutLabel={this._shortcutLabel}
        trans={this._trans}
      />
    );
  }
}

class CommandHeaderActionsWidget extends ReactWidget {
  constructor(
    private readonly _getState: () => {
      isDarkTheme: boolean;
      uiTheme: OrbitUiTheme;
      isZenMode: boolean;
    },
    private readonly _handlers: {
      onNewTerminal: () => void;
      onToggleSidebar: () => void;
      onToggleTheme: () => void;
      onToggleUiTheme: () => void;
      onToggleZen: () => void;
    },
    private readonly _trans: TranslationBundle
  ) {
    super();
    this.id = 'jp-CommandHeader-actionsWidget';
    this.addClass('jp-CommandHeader-slot');
  }

  protected render(): React.ReactElement {
    const { isDarkTheme, uiTheme, isZenMode } = this._getState();
    return (
      <QuickActionsBar
        isDarkTheme={isDarkTheme}
        uiTheme={uiTheme}
        isZenMode={isZenMode}
        onNewTerminal={this._handlers.onNewTerminal}
        onToggleSidebar={this._handlers.onToggleSidebar}
        onToggleTheme={this._handlers.onToggleTheme}
        onToggleUiTheme={this._handlers.onToggleUiTheme}
        onToggleZen={this._handlers.onToggleZen}
        trans={this._trans}
      />
    );
  }
}

/**
 * Unified modern command header plugin: collapses classic menus behind a
 * top-left pill, adds a centered Cmd/Ctrl+K command bar trigger, and surfaces
 * quick-action pills (New Terminal, Sidebar, Theme, Zen Focus Mode).
 */
export const commandHeader: JupyterFrontEndPlugin<void> = {
  id: '@jupyterlab/application-extension:command-header',
  description:
    'Provides a modern unified command header with collapsible menu bar, omni search pill, and quick workspace actions.',
  autoStart: true,
  requires: [ILabShell],
  optional: [IThemeManager, ITranslator],
  activate: (
    app: JupyterFrontEnd,
    labShell: ILabShell,
    themeManager: IThemeManager | null,
    translator: ITranslator | null
  ) => {
    const trans = (translator ?? nullTranslator).load('jupyterlab');
    const isMac = isMacPlatform();
    const shortcutLabel = isMac ? '⌘K' : 'Ctrl+K';

    let menuExpanded = false;
    let zenMode = false;
    let isMobileViewport = window.matchMedia(MOBILE_MEDIA_QUERY).matches;
    let mobileDrawerOpen = false;
    let mobileBackdrop: HTMLElement | null = null;
    let mobileHiddenBottomPanel: Widget | null = null;
    let leftWasCollapsedBeforeZen = false;
    let rightWasCollapsedBeforeZen = true;
    let zenDock: HTMLElement | null = null;
    let zenSidebarBtn: HTMLButtonElement | null = null;
    let zenRevealTimer: number | null = null;
    let zenHideTimer: number | null = null;
    let zenTopEdgeListener: ((event: MouseEvent) => void) | null = null;
    let hiddenShellWidgets: Widget[] = [];
    let hiddenDockTabBars: Widget[] = [];
    let activeZenDock: DockPanel | null = null;

    const findDescendantById = (
      root: Widget,
      targetId: string
    ): Widget | null => {
      for (const child of root.children()) {
        if (child.id === targetId) {
          return child;
        }
        const nested = findDescendantById(child, targetId);
        if (nested) {
          return nested;
        }
      }
      return null;
    };

    const hideDockTabBarsForZen = (dock: DockPanel): void => {
      for (const bar of dock.tabBars()) {
        if (!bar.isHidden) {
          bar.hide();
          if (!hiddenDockTabBars.includes(bar)) {
            hiddenDockTabBars.push(bar);
          }
        }
      }
      dock.fit();
      dock.update();
    };

    const onZenDockLayoutModified = (dock: DockPanel): void => {
      if (zenMode) {
        hideDockTabBarsForZen(dock);
      }
    };

    const applyZenChromeVisibility = (enabled: boolean): void => {
      if (enabled) {
        hiddenShellWidgets = [];
        hiddenDockTabBars = [];

        // Move activity bars to the top of their side panel so Files / Terminals /
        // Running stay right at top-left eye level inside Zen Mode, and collapsing
        // the sidebar still yields 100% edge-to-edge fullscreen.
        labShell.updateConfig({ activityBarPosition: 'top' });

        const topPanel = findDescendantById(labShell, 'jp-top-panel');
        const bottomPanel = findDescendantById(labShell, 'jp-bottom-panel');
        for (const w of [topPanel, bottomPanel]) {
          if (w && !w.isHidden) {
            w.hide();
            hiddenShellWidgets.push(w);
          }
        }

        const dockCandidate = findDescendantById(
          labShell,
          'jp-main-dock-panel'
        );
        if (dockCandidate instanceof DockPanel) {
          activeZenDock = dockCandidate;
          hideDockTabBarsForZen(dockCandidate);
          dockCandidate.layoutModified.connect(onZenDockLayoutModified);
        }
      } else {
        labShell.updateConfig({
          activityBarPosition: isMobileViewport ? 'top' : 'side'
        });

        if (activeZenDock) {
          activeZenDock.layoutModified.disconnect(onZenDockLayoutModified);
          for (const bar of hiddenDockTabBars) {
            if (!bar.isDisposed) {
              bar.show();
            }
          }
          if (!activeZenDock.isDisposed) {
            activeZenDock.fit();
            activeZenDock.update();
          }
          activeZenDock = null;
        }
        hiddenDockTabBars = [];

        for (const w of hiddenShellWidgets) {
          if (!w.isDisposed) {
            w.show();
          }
        }
        hiddenShellWidgets = [];
      }
    };

    const syncMenuState = (): void => {
      labShell.node.classList.toggle(MENU_COLLAPSED_CLASS, !menuExpanded);
      menuWidget.update();
    };

    const isDarkTheme = (): boolean => {
      if (themeManager?.theme) {
        return !themeManager.isLight(themeManager.theme);
      }
      return document.body.dataset.jpThemeLight !== 'true';
    };

    const toggleMenu = (): void => {
      menuExpanded = !menuExpanded;
      syncMenuState();
    };

    const triggerShellRelayout = (): void => {
      window.requestAnimationFrame(() => {
        labShell.fit();
        labShell.update();
        if (activeZenDock && !activeZenDock.isDisposed) {
          activeZenDock.fit();
          activeZenDock.update();
        }
        window.dispatchEvent(new Event('resize'));
      });
    };

    const syncZenBarLabels = (): void => {
      if (zenSidebarBtn) {
        const collapsed = isMobileViewport
          ? !mobileDrawerOpen
          : labShell.leftCollapsed;
        zenSidebarBtn.textContent = collapsed
          ? trans.__('Show Sidebar')
          : trans.__('Hide Sidebar');
        zenSidebarBtn.classList.toggle('jp-mod-active', !collapsed);
      }
    };

    const clearZenTimers = (): void => {
      if (zenRevealTimer !== null) {
        window.clearTimeout(zenRevealTimer);
        zenRevealTimer = null;
      }
      if (zenHideTimer !== null) {
        window.clearTimeout(zenHideTimer);
        zenHideTimer = null;
      }
    };

    const setZenDockRevealed = (revealed: boolean): void => {
      if (!zenDock) {
        return;
      }
      zenDock.classList.toggle('jp-mod-revealed', revealed);
    };

    const flashZenDock = (durationMs = 2400): void => {
      clearZenTimers();
      setZenDockRevealed(true);
      zenRevealTimer = window.setTimeout(() => {
        zenRevealTimer = null;
        if (zenDock && !zenDock.matches(':hover')) {
          setZenDockRevealed(false);
        }
      }, durationMs);
    };

    const removeZenFloatingBar = (): void => {
      clearZenTimers();
      if (zenTopEdgeListener) {
        window.removeEventListener('mousemove', zenTopEdgeListener);
        zenTopEdgeListener = null;
      }
      if (zenDock) {
        zenDock.remove();
        zenDock = null;
        zenSidebarBtn = null;
      }
    };

    const mountZenFloatingBar = (): void => {
      removeZenFloatingBar();
      const dock = document.createElement('div');
      dock.className = 'jp-ZenMode-dock';

      const handle = document.createElement('button');
      handle.type = 'button';
      handle.className = 'jp-ZenMode-handle';
      handle.title = trans.__('Show Full Screen Controls');
      handle.setAttribute('aria-label', trans.__('Show Full Screen Controls'));
      const grip = document.createElement('span');
      grip.className = 'jp-ZenMode-handleGrip';
      grip.setAttribute('aria-hidden', 'true');
      handle.appendChild(grip);
      handle.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        const next = !dock.classList.contains('jp-mod-revealed');
        clearZenTimers();
        setZenDockRevealed(next);
      });
      dock.appendChild(handle);

      const bar = document.createElement('div');
      bar.className = 'jp-ZenMode-floatingBar';
      bar.setAttribute('role', 'toolbar');
      bar.setAttribute('aria-label', trans.__('Full Screen Controls'));

      const sidebarBtn = document.createElement('button');
      sidebarBtn.type = 'button';
      sidebarBtn.className = 'jp-ZenMode-btn';
      sidebarBtn.title = trans.__('Show / Hide Left Sidebar');
      sidebarBtn.addEventListener('click', event => {
        event.preventDefault();
        sidebarBtn.blur();
        toggleSidebar();
      });
      bar.appendChild(sidebarBtn);
      zenSidebarBtn = sidebarBtn;

      const exitBtn = document.createElement('button');
      exitBtn.type = 'button';
      exitBtn.className = 'jp-ZenMode-btn jp-mod-exit';
      exitBtn.textContent = trans.__('Exit Full Screen');
      exitBtn.title = trans.__('Exit Full Screen (⌘⇧F)');
      exitBtn.addEventListener('click', event => {
        event.preventDefault();
        exitBtn.blur();
        setZenMode(false);
      });
      bar.appendChild(exitBtn);

      dock.appendChild(bar);
      dock.addEventListener('mouseenter', () => {
        clearZenTimers();
        setZenDockRevealed(true);
      });
      dock.addEventListener('mouseleave', () => {
        clearZenTimers();
        zenHideTimer = window.setTimeout(() => {
          zenHideTimer = null;
          setZenDockRevealed(false);
        }, 420);
      });

      document.body.appendChild(dock);
      zenDock = dock;
      syncZenBarLabels();

      zenTopEdgeListener = (event: MouseEvent) => {
        if (!zenDock) {
          return;
        }
        if (event.clientY <= 12) {
          clearZenTimers();
          setZenDockRevealed(true);
        } else if (
          event.clientY > 64 &&
          zenDock.classList.contains('jp-mod-revealed') &&
          !zenDock.matches(':hover') &&
          zenRevealTimer === null &&
          zenHideTimer === null
        ) {
          zenHideTimer = window.setTimeout(() => {
            zenHideTimer = null;
            if (zenDock && !zenDock.matches(':hover')) {
              setZenDockRevealed(false);
            }
          }, 420);
        }
      };
      window.addEventListener('mousemove', zenTopEdgeListener, { passive: true });
      flashZenDock(2400);
    };

    const setMobileDrawerOpen = (open: boolean): void => {
      if (!isMobileViewport) {
        mobileDrawerOpen = false;
        labShell.node.classList.remove(MOBILE_DRAWER_OPEN_CLASS);
        if (mobileBackdrop) {
          mobileBackdrop.remove();
          mobileBackdrop = null;
        }
        return;
      }
      mobileDrawerOpen = open;
      labShell.node.classList.toggle(MOBILE_DRAWER_OPEN_CLASS, open);
      if (open) {
        labShell.expandLeft();
        if (!mobileBackdrop) {
          const backdrop = document.createElement('div');
          backdrop.className = 'jp-MobileDrawer-backdrop';
          backdrop.addEventListener('click', () => {
            setMobileDrawerOpen(false);
          });
          document.body.appendChild(backdrop);
          mobileBackdrop = backdrop;
        }
      } else {
        labShell.collapseLeft();
        if (mobileBackdrop) {
          mobileBackdrop.remove();
          mobileBackdrop = null;
        }
      }
      syncZenBarLabels();
    };

    const applyMobileViewportState = (mobile: boolean): void => {
      isMobileViewport = mobile;
      labShell.node.classList.toggle(MOBILE_VIEWPORT_CLASS, mobile);
      document.body.classList.toggle(MOBILE_VIEWPORT_CLASS, mobile);
      if (mobile) {
        labShell.updateConfig({ activityBarPosition: 'top' });
        labShell.collapseRight();
        const bottomPanel = findDescendantById(labShell, 'jp-bottom-panel');
        if (bottomPanel && !bottomPanel.isHidden) {
          bottomPanel.hide();
          mobileHiddenBottomPanel = bottomPanel;
        }
        setMobileDrawerOpen(false);
      } else {
        setMobileDrawerOpen(false);
        if (
          mobileHiddenBottomPanel &&
          !mobileHiddenBottomPanel.isDisposed &&
          !zenMode
        ) {
          mobileHiddenBottomPanel.show();
        }
        mobileHiddenBottomPanel = null;
        labShell.updateConfig({
          activityBarPosition: zenMode ? 'top' : 'side'
        });
      }
      triggerShellRelayout();
    };

    const mobileMediaQuery = window.matchMedia(MOBILE_MEDIA_QUERY);
    mobileMediaQuery.addEventListener('change', event => {
      applyMobileViewportState(event.matches);
    });
    void app.restored.then(() => {
      applyMobileViewportState(mobileMediaQuery.matches);
    });

    labShell.currentChanged.connect(() => {
      if (isMobileViewport && mobileDrawerOpen) {
        setMobileDrawerOpen(false);
      }
      if (zenMode) {
        syncZenBarLabels();
      }
    });

    document.addEventListener('fullscreenchange', () => {
      syncZenBarLabels();
      triggerShellRelayout();
    });

    const setZenMode = (
      enabled: boolean,
      options?: { keepSidebar?: boolean; nativeFullscreen?: boolean }
    ): void => {
      if (zenMode === enabled) {
        if (
          enabled &&
          options?.keepSidebar === false &&
          !labShell.leftCollapsed
        ) {
          labShell.collapseLeft();
          syncZenBarLabels();
          triggerShellRelayout();
        }
        return;
      }
      zenMode = enabled;
      labShell.node.classList.toggle(ZEN_MODE_CLASS, zenMode);
      applyZenChromeVisibility(zenMode);
      if (zenMode) {
        leftWasCollapsedBeforeZen = labShell.leftCollapsed;
        rightWasCollapsedBeforeZen = labShell.rightCollapsed;
        labShell.collapseRight();
        if (isMobileViewport) {
          setMobileDrawerOpen(false);
        } else if (options?.keepSidebar === false) {
          labShell.collapseLeft();
        } else {
          labShell.expandLeft();
        }
        mountZenFloatingBar();
        if (options?.nativeFullscreen && !document.fullscreenElement) {
          void document.documentElement
            .requestFullscreen?.()
            .catch(() => undefined);
        }
      } else {
        removeZenFloatingBar();
        if (document.fullscreenElement) {
          void document.exitFullscreen?.().catch(() => undefined);
        }
        if (isMobileViewport) {
          labShell.updateConfig({ activityBarPosition: 'top' });
          setMobileDrawerOpen(false);
          labShell.collapseRight();
        } else {
          if (leftWasCollapsedBeforeZen) {
            labShell.collapseLeft();
          } else {
            labShell.expandLeft();
          }
          if (!rightWasCollapsedBeforeZen) {
            labShell.expandRight();
          }
        }
      }
      actionsWidget.update();
      app.commands.notifyCommandChanged('application:toggle-zen-mode');
      triggerShellRelayout();
    };

    const toggleZen = (options?: {
      keepSidebar?: boolean;
      nativeFullscreen?: boolean;
    }): void => {
      setZenMode(!zenMode, options);
    };

    const activateCommandPalette = (): void => {
      if (app.commands.hasCommand('apputils:activate-command-palette')) {
        void app.commands.execute('apputils:activate-command-palette');
      }
    };

    const createTerminal = (): void => {
      if (app.commands.hasCommand('terminal:create-new')) {
        void app.commands.execute('terminal:create-new');
      }
    };

    const toggleSidebar = (): void => {
      if (isMobileViewport) {
        setMobileDrawerOpen(!mobileDrawerOpen);
        return;
      }
      if (labShell.leftCollapsed) {
        labShell.expandLeft();
      } else {
        labShell.collapseLeft();
      }
      if (zenMode) {
        syncZenBarLabels();
      }
    };

    const syncColorSchemeAttr = (): void => {
      const scheme = isDarkTheme() ? 'dark' : 'light';
      document.documentElement.setAttribute('data-orbit-color-scheme', scheme);
    };

    let uiTheme: OrbitUiTheme = readStoredUiTheme();
    document.documentElement.setAttribute('data-orbit-ui-theme', uiTheme);
    syncColorSchemeAttr();

    const toggleUiTheme = (): void => {
      uiTheme = uiTheme === 'rex' ? 'classic' : 'rex';
      applyUiTheme(uiTheme);
      actionsWidget.update();
    };

    const toggleTheme = (): void => {
      const targetTheme = isDarkTheme() ? LIGHT_THEME_NAME : DARK_THEME_NAME;
      if (themeManager) {
        void themeManager.setTheme(targetTheme);
      } else if (app.commands.hasCommand('apputils:change-theme')) {
        void app.commands.execute('apputils:change-theme', {
          theme: targetTheme
        });
      }
    };

    const menuWidget = new CommandHeaderMenuWidget(
      () => menuExpanded,
      toggleMenu,
      trans
    );
    const omniWidget = new CommandHeaderOmniWidget(
      activateCommandPalette,
      shortcutLabel,
      trans
    );
    const actionsWidget = new CommandHeaderActionsWidget(
      () => ({
        isDarkTheme: isDarkTheme(),
        uiTheme,
        isZenMode: zenMode
      }),
      {
        onNewTerminal: createTerminal,
        onToggleSidebar: toggleSidebar,
        onToggleTheme: toggleTheme,
        onToggleUiTheme: toggleUiTheme,
        onToggleZen: toggleZen
      },
      trans
    );

    labShell.add(menuWidget, 'top', { rank: 50 });
    labShell.add(omniWidget, 'top', { rank: 500 });
    labShell.add(actionsWidget, 'top', { rank: 850 });

    syncMenuState();

    themeManager?.themeChanged.connect(() => {
      syncColorSchemeAttr();
      actionsWidget.update();
    });

    const bodySchemeObserver = new MutationObserver(() => {
      syncColorSchemeAttr();
      actionsWidget.update();
    });
    bodySchemeObserver.observe(document.body, {
      attributes: true,
      attributeFilter: ['data-jp-theme-light']
    });
    void app.restored.then(() => {
      syncColorSchemeAttr();
      actionsWidget.update();
    });

    window.addEventListener(UI_THEME_EVENT, (event: Event) => {
      const detail = (event as CustomEvent<OrbitUiTheme>).detail;
      if (detail === 'rex' || detail === 'classic') {
        uiTheme = detail;
        actionsWidget.update();
      }
    });

    app.commands.addCommand('application:toggle-ui-style', {
      label: trans.__('Switch Page Style (Orbit Classic / Rex Studio)'),
      describedBy: {
        args: {
          type: 'object',
          properties: {}
        }
      },
      execute: () => {
        toggleUiTheme();
      }
    });

    app.commands.addCommand('application:toggle-classic-menu', {
      label: trans.__('Toggle Classic Menu Bar'),
      describedBy: {
        args: {
          type: 'object',
          properties: {}
        }
      },
      isToggled: () => menuExpanded,
      execute: () => {
        toggleMenu();
      }
    });

    app.commands.addCommand('application:toggle-zen-mode', {
      label: trans.__('Toggle Full Screen Mode'),
      describedBy: {
        args: {
          type: 'object',
          properties: {
            enabled: {
              type: 'boolean',
              description: trans.__('Explicitly enable or disable Zen mode')
            },
            keepSidebar: {
              type: 'boolean',
              description: trans.__('Whether to keep the left sidebar visible')
            }
          }
        }
      },
      isToggled: () => zenMode,
      execute: args => {
        const enabledArg = args?.['enabled'];
        const keepSidebar =
          typeof args?.['keepSidebar'] === 'boolean'
            ? args['keepSidebar']
            : true;
        if (typeof enabledArg === 'boolean') {
          setZenMode(enabledArg, { keepSidebar });
        } else {
          toggleZen({ keepSidebar });
        }
      }
    });

    app.commands.addCommand('application:toggle-zen-sidebar', {
      label: trans.__('Toggle Sidebar in Full Screen Mode'),
      describedBy: {
        args: {
          type: 'object',
          properties: {}
        }
      },
      execute: () => {
        toggleSidebar();
      }
    });

    // Global Cmd+K / Ctrl+K omni command palette and Cmd+Shift+F Arc Fullscreen shortcut.
    window.addEventListener(
      'keydown',
      (event: KeyboardEvent) => {
        const accel = isMac
          ? event.metaKey && !event.ctrlKey
          : event.ctrlKey && !event.metaKey;
        const keyLower = event.key.toLowerCase();
        if (
          accel &&
          !event.altKey &&
          !event.shiftKey &&
          keyLower === 'k' &&
          !isEditableOrTerminalTarget(event.target)
        ) {
          event.preventDefault();
          event.stopPropagation();
          activateCommandPalette();
          return;
        }
        const isFullscreenShortcut = isMac
          ? event.metaKey &&
            event.shiftKey &&
            !event.ctrlKey &&
            !event.altKey &&
            keyLower === 'f'
          : event.altKey &&
            event.shiftKey &&
            !event.ctrlKey &&
            !event.metaKey &&
            keyLower === 'f';
        if (isFullscreenShortcut) {
          event.preventDefault();
          event.stopPropagation();
          toggleZen({ keepSidebar: true });
        }
      },
      true
    );
  }
};
