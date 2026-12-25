// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import type { IWidgetTracker, MainAreaWidget } from '@jupyterlab/apputils';
import type { Terminal } from '@jupyterlab/services';
import { Token } from '@lumino/coreutils';
import type { ISignal } from '@lumino/signaling';
import type { Widget } from '@lumino/widgets';

/**
 * A class that tracks editor widgets.
 */
export interface ITerminalTracker extends IWidgetTracker<
  MainAreaWidget<ITerminal.ITerminal>
> {}

/**
 * The editor tracker token.
 */
export const ITerminalTracker = new Token<ITerminalTracker>(
  '@jupyterlab/terminal:ITerminalTracker',
  `A widget tracker for terminals.
  Use this if you want to be able to iterate over and interact with terminals
  created by the application.`
);

/**
 * The namespace for terminals. Separated from the widget so it can be lazy
 * loaded.
 */
export namespace ITerminal {
  export interface ITerminal extends Widget {
    /**
     * The terminal session associated with the widget.
     */
    session: Terminal.ITerminalConnection;

    /**
     * Get a config option for the terminal.
     */
    getOption<K extends keyof IOptions>(option: K): IOptions[K];

    /**
     * Set a config option for the terminal.
     */
    setOption<K extends keyof IOptions>(option: K, value: IOptions[K]): void;

    /**
     * Refresh the terminal session (reconnects and clears viewport).
     */
    refresh(): Promise<void>;

    /**
     * Reconnect the terminal session while preserving scrollback output.
     */
    reconnect?(): Promise<void>;

    /**
     * Re-fit, clear stuck TUI modes, and nudge PTY SIGWINCH to repaint cleanly.
     */
    redraw?(): void;

    /**
     * Check if terminal has any text selected.
     */
    hasSelection(): boolean;

    /**
     * Paste text into terminal.
     */
    paste(data: string): void;

    /**
     * Get selected text from terminal.
     */
    getSelection(): string | null;

    /**
     * A signal emitted when the terminal theme changes, this includes the when the lab theme
     * changes if the terminal theme is 'inherit'.
     */
    themeChanged: ISignal<this, void>;

    /**
     * A signal emitted when users should be reminded how to leave terminal focus.
     */
    escapeHintRequested: ISignal<this, void>;

    /**
     * User-defined custom title locked against shell OSC title updates.
     */
    readonly customTitle?: string | null;

    /**
     * Set or clear a user-defined custom title for the terminal.
     */
    setCustomTitle?(title: string | null): void;

    /**
     * A signal emitted whenever user input is sent from this terminal to stdin,
     * enabling tmux-style synchronized pane broadcasting.
     */
    readonly inputSent?: ISignal<this, string>;

    /**
     * Current semantic Agent execution state for this terminal.
     */
    readonly agentState?: AgentState;

    /**
     * Optional one-line summary describing the current Agent activity or prompt.
     */
    readonly agentSummary?: string | null;

    /**
     * Emitted whenever the semantic Agent state or summary changes.
     */
    readonly agentStateChanged?: ISignal<this, IAgentStateChange>;

    /**
     * Clear a pending needs-attention / done alert once the user has inspected it.
     */
    clearAgentAttention?(): void;

    /**
     * Read the last `maxLines` of plain text from the terminal scrollback buffer.
     */
    getRecentOutput?(maxLines?: number): string;

    /**
     * Open a native file picker to upload image(s) to the server and paste their path(s).
     */
    pickAndAttachImages?(): void;

    /**
     * Current per-pane Watch mode configuration (idle / keyword alerts).
     */
    readonly watchConfig?: IWatchConfig;

    /**
     * Configure or disable per-pane Watch mode.
     */
    setWatchConfig?(config: IWatchConfig): void;

    /**
     * Signal emitted when per-pane Watch configuration changes.
     */
    readonly watchChanged?: ISignal<this, IWatchConfig>;

    /**
     * Signal emitted when a Watch rule triggers (idle completion or keyword match).
     */
    readonly watchTriggered?: ISignal<this, IWatchTrigger>;

    /**
     * Latest Program Status Protocol (OSC 7501) record reported by the terminal program.
     */
    readonly programStatus?: IProgramStatus | null;

    /**
     * Signal emitted whenever OSC 7501 program status changes.
     */
    readonly programStatusChanged?: ISignal<this, IProgramStatus | null>;

    /**
     * Signal emitted when the user clicks a localhost:<port> URL inside this terminal.
     */
    readonly portPreviewRequested?: ISignal<this, IPortPreviewRequest>;
  }

  /**
   * Structured program status reported via OSC 7501 (Program Status Protocol).
   */
  export interface IProgramStatus {
    id: string;
    state: 'idle' | 'working' | 'blocked' | 'done' | 'error';
    kind?: string;
    app?: string;
    msg?: string;
    title?: string;
    progress?: number;
    updatedAt: number;
    startedAt: number;
  }

  /**
   * Request to preview a localhost:<port> web server running inside a terminal's host.
   */
  export interface IPortPreviewRequest {
    terminal: string;
    url: string;
    port: number;
    path: string;
  }

  /**
   * Configuration for per-terminal Watch mode ("remind me to look at this pane").
   */
  export interface IWatchConfig {
    enabled: boolean;
    /** Trigger when output goes quiet for N seconds after receiving output (0 disables). */
    idleSeconds: number;
    /** Comma-separated keywords or /regex/flags patterns to match in terminal output. */
    keywords: string;
    /** Auto-disarm after firing once when true (default true). */
    oneShot: boolean;
  }

  /**
   * Payload emitted when a terminal's Watch rule triggers.
   */
  export interface IWatchTrigger {
    reason: 'idle' | 'keyword';
    matchedKeyword?: string;
    summary: string;
    snippet: string;
  }

  /**
   * Semantic execution state for an AI Agent or CLI task running in a terminal.
   */
  export type AgentState =
    | 'idle'
    | 'running'
    | 'needs_attention'
    | 'done'
    | 'error';

  /**
   * Payload emitted when a terminal's semantic Agent state changes.
   */
  export interface IAgentStateChange {
    state: AgentState;
    summary: string | null;
    reason: string;
  }
  /**
   * Options for the terminal widget.
   */
  export interface IOptions {
    /**
     * The font family used to render text.
     */
    fontFamily?: string;

    /**
     * The font size of the terminal in pixels.
     */
    fontSize: number;

    /**
     * The line height used to render text.
     */
    lineHeight?: number;

    /**
     * The theme of the terminal.
     */
    theme: Theme;

    /**
     * The amount of buffer scrollback to be used
     * with the terminal
     */
    scrollback?: number;

    /**
     * Whether to shut down the session when closing a terminal or not.
     */
    shutdownOnClose: boolean;

    /**
     * Whether to close the widget when exiting a terminal or not.
     */
    closeOnExit: boolean;

    /**
     * Whether to blink the cursor. Can only be set at startup.
     */
    cursorBlink: boolean;

    /**
     * An optional command to run when the session starts.
     */
    initialCommand: string;

    /**
     * Whether to enable screen reader support.
     */
    screenReaderMode: boolean;

    /**
     * Whether to enable using Ctrl+V to paste.
     *
     * This setting has no effect on macOS, where Cmd+V is available.
     */
    pasteWithCtrlV: boolean;

    /**
     * Whether to auto-fit the terminal to its host element size.
     */
    autoFit?: boolean;

    /**
     * Treat option as meta key on macOS.
     */
    macOptionIsMeta?: boolean;

    /**
     * Allow holding Option/Alt while dragging to force text selection
     * even when applications such as tmux enable mouse reporting.
     */
    macOptionClickForcesSelection?: boolean;

    /**
     * Keep shell shortcuts (Ctrl+B for tmux, Ctrl+Shift+C/V for copy/paste)
     * inside the focused terminal instead of letting JupyterLab intercept them.
     */
    interceptShellShortcuts?: boolean;

    /**
     * Automatically copy selected terminal text to the clipboard.
     */
    copyOnSelect?: boolean;

    /**
     * Rendering backend for xterm.js ('auto', 'webgl', or 'dom').
     */
    renderer?: Renderer;

    /**
     * Minimum WCAG contrast ratio enforced between terminal text and background.
     */
    minimumContrastRatio?: number;

    /**
     * Keepalive interval in seconds to prevent proxy idle disconnects (0 disables).
     */
    keepAliveInterval?: number;

    /**
     * Controls when this terminal sends PTY resize (`set_size`) messages to the server.
     */
    resizeMode?: ResizeMode;
  }

  /**
   * The default options used for creating terminals.
   */
  export const defaultOptions: IOptions = {
    theme: 'inherit',
    fontFamily: 'Menlo, Consolas, "DejaVu Sans Mono", monospace',
    fontSize: 13,
    lineHeight: 1.0,
    scrollback: 1000,
    shutdownOnClose: false,
    closeOnExit: true,
    cursorBlink: true,
    initialCommand: '',
    screenReaderMode: false, // False by default, can cause scrollbar mouse interaction issues.
    pasteWithCtrlV: true,
    autoFit: true,
    macOptionIsMeta: false,
    macOptionClickForcesSelection: true,
    interceptShellShortcuts: true,
    copyOnSelect: false,
    renderer: 'auto',
    minimumContrastRatio: 4.5,
    keepAliveInterval: 30,
    resizeMode: 'follow-active'
  };

  /**
   * Controls when a terminal widget sends `set_size` (SIGWINCH) to the server PTY.
   */
  export type ResizeMode = 'follow-active' | 'passive' | 'always';

  /**
   * A type for the terminal renderer backend.
   */
  export type Renderer = 'auto' | 'webgl' | 'dom';

  /**
   * A type for the terminal theme.
   */
  export type Theme = 'light' | 'dark' | 'inherit';

  /**
   * A type for the terminal theme.
   */
  export interface IThemeObject {
    foreground: string;
    background: string;
    cursor: string;
    cursorAccent: string;
    selectionBackground: string;
    selectionInactiveBackground: string;
    activeMatchBackground: string;
  }
}
