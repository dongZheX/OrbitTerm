// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { Dialog, Notification, showDialog } from '@jupyterlab/apputils';
import { ServerConnection } from '@jupyterlab/services';
import type { Terminal as TerminalNS } from '@jupyterlab/services';
import type { ITranslator, TranslationBundle } from '@jupyterlab/translation';
import { nullTranslator } from '@jupyterlab/translation';
import { PromiseDelegate } from '@lumino/coreutils';
import { Platform } from '@lumino/domutils';
import type { Message } from '@lumino/messaging';
import { MessageLoop } from '@lumino/messaging';
import type { ISignal } from '@lumino/signaling';
import { Signal } from '@lumino/signaling';
import { Widget } from '@lumino/widgets';
import type {
  ITerminalInitOnlyOptions,
  ITerminalOptions,
  Terminal as Xterm
} from '@xterm/xterm';
import type { FitAddon } from '@xterm/addon-fit';
import type { SearchAddon } from '@xterm/addon-search';
import type { Unicode11Addon } from '@xterm/addon-unicode11';
import type { WebLinksAddon } from '@xterm/addon-web-links';
import type { WebglAddon } from '@xterm/addon-webgl';
import { ITerminal } from '.';
import { classifyAgentViewport } from './agentstate';
import { compactTerminalTitle } from './manager';
import {
  extractOsc7501Payloads,
  findLocalhostPortUrls,
  Osc7501Tracker,
  parseOsc7501
} from './osc7501';

/**
 * The class name added to a terminal widget.
 */
const TERMINAL_CLASS = 'jp-Terminal';

/**
 * The class name added to a terminal body.
 */
const TERMINAL_BODY_CLASS = 'jp-Terminal-body';

/**
 * The class name for screen reader only text.
 */
const SR_ONLY_CLASS = 'jp-sr-only';

/**
 * The delay in milliseconds to reset the escape key press.
 */
const ESCAPE_FOCUS_DELAY_MS = 350;

/**
 * Maximum stdout characters flushed per animation frame so high-volume
 * terminal output cannot starve the browser UI thread.
 */
const MAX_STDOUT_CHARS_PER_FRAME = 65536;

/**
 * Interval in milliseconds for gentle background reconnect checks when a
 * terminal WebSocket is disconnected while the page is visible and online.
 */
const DISCONNECTED_RETRY_MS = 15000;

/**
 * A widget which manages a terminal session.
 */
export class Terminal extends Widget implements ITerminal.ITerminal {
  /**
   * Construct a new terminal widget.
   *
   * @param session - The terminal session object.
   *
   * @param options - The terminal configuration options.
   *
   * @param translator - The language translator.
   */
  constructor(
    session: TerminalNS.ITerminalConnection,
    options: Terminal.IOptions = {},
    translator?: ITranslator
  ) {
    super();
    translator = translator || nullTranslator;
    this._trans = translator.load('jupyterlab');
    this.session = session;

    // Initialize settings.
    const { initialTitle, customTitle, ...terminalOptions } = options;
    this._initialTitle = initialTitle;
    this._customTitle =
      customTitle && customTitle.trim().length > 0 ? customTitle.trim() : null;
    this._options = { ...ITerminal.defaultOptions, ...terminalOptions };

    // Track the link under the pointer so that it can be exposed when the
    // context menu is opened (see `contextMenuLink`).
    const setHoveredLink = (link: string | null): void => {
      this._hoveredLink = link;
    };

    const { theme, ...other } = this._options;
    const xtermOptions: ITerminalOptions & ITerminalInitOnlyOptions = {
      theme: Private.getXTermTheme(theme),
      // To support xtermjs SearchAddon coloring and the Unicode 11 addon.
      allowProposedApi: true,
      fontFamily: other.fontFamily,
      fontSize: other.fontSize,
      lineHeight: other.lineHeight,
      scrollback: other.scrollback,
      cursorBlink: other.cursorBlink,
      screenReaderMode: other.screenReaderMode,
      macOptionIsMeta: other.macOptionIsMeta,
      macOptionClickForcesSelection:
        other.macOptionClickForcesSelection ?? true,
      minimumContrastRatio: other.minimumContrastRatio ?? 4.5,
      // Handle OSC 8 escape-sequence hyperlinks.
      linkHandler: {
        activate: (event: MouseEvent, uri: string) => {
          void Private.activateLink(this._trans, uri);
        },
        hover: (event: MouseEvent, uri: string) => {
          setHoveredLink(uri);
        },
        leave: () => {
          setHoveredLink(null);
        }
      }
    };

    this.addClass(TERMINAL_CLASS);

    this._setThemeAttribute(theme);
    this._terminalId = Private.id++;
    this.id = `jp-Terminal-${this._terminalId}`;
    this._escapeInstructionsId = `jp-Terminal-escape-instructions-${this._terminalId}`;
    const escapeInstructions = document.createElement('p');
    escapeInstructions.id = this._escapeInstructionsId;
    escapeInstructions.className = SR_ONLY_CLASS;
    escapeInstructions.textContent = this._trans.__(
      'Press Escape twice to leave terminal focus. Press Enter to return focus to the terminal input.'
    );
    this.node.appendChild(escapeInstructions);

    // Buffer session messages (both text and binary Rust PTY replay/data)
    // while xterm.js loads asynchronously so nothing is dropped or parsed at 80x24.
    let buffer = '';
    const binaryBuffer: Uint8Array[] = [];
    const bufferMessage = (
      sender: TerminalNS.ITerminalConnection,
      msg: TerminalNS.IMessage
    ): void => {
      // eslint-disable-next-line @typescript-eslint/switch-exhaustiveness-check
      switch (msg.type) {
        case 'stdout':
          if (msg.binaryContent && msg.binaryContent.byteLength > 0) {
            binaryBuffer.push(msg.binaryContent);
          } else if (msg.content) {
            buffer += msg.content[0] as string;
          }
          break;
        default:
          break;
      }
    };
    session.messageReceived.connect(bufferMessage, this);
    session.disposed.connect(() => {
      this._stopKeepAlive();
      if (this.getOption('closeOnExit')) {
        this.dispose();
      }
    }, this);
    session.connectionStatusChanged.connect(
      this._onConnectionStatusChanged,
      this
    );

    // Create the xterm.
    Private.createTerminal(xtermOptions, setHoveredLink)
      .then(([term, fitAddon, searchAddon]) => {
        session.messageReceived.disconnect(bufferMessage, this);
        if (this.isDisposed) {
          buffer = '';
          binaryBuffer.length = 0;
          term.dispose();
          this._ready.resolve();
          return;
        }
        this._term = term;
        this._fitAddon = fitAddon;
        this._searchAddon = searchAddon;
        this._initializeTerm();

        this.title.label =
          this._customTitle ?? this._initialTitle ?? this._trans.__('Terminal');
        this._isReady = true;
        this._ready.resolve();

        if (binaryBuffer.length > 0) {
          for (const chunk of binaryBuffer) {
            this._enqueueBinaryOutput(chunk);
          }
          binaryBuffer.length = 0;
        }
        if (buffer) {
          this._enqueueOutput(buffer);
          buffer = '';
        }
        session.messageReceived.connect(this._onMessage, this);

        if (session.connectionStatus === 'connected') {
          this._initialConnection();
        } else {
          session.connectionStatusChanged.connect(
            this._initialConnection,
            this
          );
        }
        this._syncConnectionBanner(session.connectionStatus);
        this._startKeepAlive();
        if (typeof document !== 'undefined' && document.fonts?.ready) {
          void document.fonts.ready.then(() => {
            if (!this.isDisposed && this._isReady) {
              if (this.getOption('theme') === 'inherit') {
                this._term.options.theme = {
                  ...Private.getXTermTheme('inherit')
                };
              }
              this._needsResize = true;
              this.update();
            }
          });
        }
        this.update();
      })
      .catch(reason => {
        console.error('Failed to create a terminal.\n', reason);
        this._ready.reject(reason);
      });
  }

  /**
   * A promise that is fulfilled when the terminal is ready.
   */
  get ready(): Promise<void> {
    return this._ready.promise;
  }

  /**
   * The terminal session associated with the widget.
   */
  readonly session: TerminalNS.ITerminalConnection;

  /**
   * User-defined custom title locked against shell OSC title updates.
   */
  get customTitle(): string | null {
    return this._customTitle;
  }

  /**
   * Set or clear a user-defined custom title for the terminal.
   */
  setCustomTitle(title: string | null): void {
    const trimmed = title?.trim() ?? '';
    this._customTitle = trimmed.length > 0 ? trimmed : null;
    this.title.label =
      this._customTitle ??
      (this._shellTitle ? compactTerminalTitle(this._shellTitle) : null) ??
      this._initialTitle ??
      this._trans.__('Terminal %1', this.session.name);
  }

  /**
   * Get a config option for the terminal.
   */
  getOption<K extends keyof ITerminal.IOptions>(
    option: K
  ): ITerminal.IOptions[K] {
    return this._options[option];
  }

  /**
   * Set a config option for the terminal.
   */
  setOption<K extends keyof ITerminal.IOptions>(
    option: K,
    value: ITerminal.IOptions[K]
  ): void {
    if (
      option !== 'theme' &&
      (this._options[option] === value || option === 'initialCommand')
    ) {
      return;
    }

    this._options[option] = value;
    // eslint-disable-next-line @typescript-eslint/switch-exhaustiveness-check
    switch (option) {
      case 'fontFamily':
        this._term.options.fontFamily = value as string | undefined;
        break;
      case 'fontSize':
        this._term.options.fontSize = value as number | undefined;
        break;
      case 'lineHeight':
        this._term.options.lineHeight = value as number | undefined;
        break;
      case 'screenReaderMode':
        this._term.options.screenReaderMode = value as boolean | undefined;
        break;
      case 'scrollback':
        this._term.options.scrollback = value as number | undefined;
        break;
      case 'theme':
        this._term.options.theme = {
          ...Private.getXTermTheme(value as ITerminal.Theme)
        };
        this._setThemeAttribute(value as ITerminal.Theme);
        this._themeChanged.emit();
        break;
      case 'macOptionIsMeta':
        this._term.options.macOptionIsMeta = value as boolean | undefined;
        break;
      case 'macOptionClickForcesSelection':
        this._term.options.macOptionClickForcesSelection = value as
          | boolean
          | undefined;
        break;
      case 'minimumContrastRatio':
        this._term.options.minimumContrastRatio = value as number | undefined;
        break;
      case 'renderer':
        this._webglContextLost = false;
        if (this._termOpened) {
          if (this.isVisible) {
            this._applyRenderer(value as ITerminal.Renderer);
          } else {
            this._disposeWebglRenderer();
          }
        }
        break;
      case 'keepAliveInterval':
        this._startKeepAlive();
        break;
      case 'resizeMode':
        this._lastSentSize = null;
        this._syncMobileLockButton();
        break;
      default:
        // Do not transmit options not listed above to XTerm
        break;
    }

    this._needsResize = true;
    this.update();
  }

  /**
   * Dispose of the resources held by the terminal widget.
   */
  dispose(): void {
    if (this.isDisposed) {
      return;
    }
    this._stopKeepAlive();
    this._clearAgentSilenceTimer();
    this._clearWatchIdleTimer();
    this._watchTail = '';
    this._watchMatchers = [];
    if (this._titleChangeTimer !== null) {
      window.clearTimeout(this._titleChangeTimer);
      this._titleChangeTimer = null;
    }
    if (this._resizeSendTimer !== null) {
      window.clearTimeout(this._resizeSendTimer);
      this._resizeSendTimer = null;
    }
    if (this._redrawNudgeTimer !== null) {
      window.clearTimeout(this._redrawNudgeTimer);
      this._redrawNudgeTimer = null;
    }
    if (this._escapeResetTimer !== null) {
      window.clearTimeout(this._escapeResetTimer);
      this._escapeResetTimer = null;
    }
    this._clearPendingOutput();
    this._detachRecoveryListeners();
    this._detachMobileViewportListener();
    this._clearImageToast();
    this._hideDropOverlay();
    this._connectionBanner?.remove();
    this._connectionBanner = null;
    this._mobileBar?.remove();
    this._mobileBar = null;
    this._mobileCtrlBtn = null;
    this._mobileLockBtn = null;
    this._imageFileInput?.remove();
    this._imageFileInput = null;
    this._disposeWebglRenderer();
    if (!this.session.isDisposed) {
      if (this.getOption('shutdownOnClose')) {
        this.session.shutdown().catch(reason => {
          console.error(`Terminal not shut down: ${reason}`);
        });
      }
    }
    if (this._isReady && this._term) {
      this._term.dispose();
    }
    super.dispose();
  }

  /**
   * Reconnect the terminal session while preserving scrollback output.
   */
  async reconnect(): Promise<void> {
    if (!this.isDisposed && this._isReady) {
      this._agentSuppressUntil = Date.now() + 3500;
      await this.session.reconnect();
      this._setSessionSize();
      this._term.focus();
    }
  }

  /**
   * Refresh the terminal session.
   *
   * #### Notes
   * Failure to reconnect to the session should be caught appropriately
   */
  async refresh(): Promise<void> {
    if (!this.isDisposed && this._isReady) {
      this._agentSuppressUntil = Date.now() + 3500;
      await this.session.reconnect();
      this._term.clear();
    }
  }

  /**
   * Re-fit, clear stuck TUI sync/style state, and nudge PTY SIGWINCH to force
   * coding-agent TUIs (e.g. agy / Claude Code / Codex) to repaint cleanly
   * without dropping scrollback or reconnecting.
   */
  redraw(): void {
    if (this.isDisposed || !this._isReady || !this._term) {
      return;
    }
    if (this._resizeSendTimer !== null) {
      window.clearTimeout(this._resizeSendTimer);
      this._resizeSendTimer = null;
    }
    if (this._redrawNudgeTimer !== null) {
      window.clearTimeout(this._redrawNudgeTimer);
      this._redrawNudgeTimer = null;
    }
    this._term.write('\x1b[?2026l\x1b[0m');
    if (this._options.autoFit) {
      this._fitAddon.fit();
    }
    this._offsetWidth = this.node.offsetWidth;
    this._offsetHeight = this.node.offsetHeight;
    try {
      this._term.clearTextureAtlas();
    } catch {
      // Ignore when DOM renderer is active.
    }
    const mode = this._options.resizeMode ?? 'follow-active';
    const rows = this._term.rows;
    const cols = this._term.cols;
    if (mode !== 'passive' && rows > 0 && cols > 0) {
      const nudgeCols = cols > 2 ? cols - 1 : cols + 1;
      this.session.send({
        type: 'set_size',
        content: [rows, nudgeCols, this._offsetHeight, this._offsetWidth]
      });
      this._redrawNudgeTimer = window.setTimeout(() => {
        this._redrawNudgeTimer = null;
        if (!this.isDisposed && this._term) {
          this._sendRawSessionSize();
          this._term.refresh(0, Math.max(0, this._term.rows - 1));
        }
      }, 65);
    }
    this._term.refresh(0, Math.max(0, rows - 1));
    this._needsResize = false;
    this._term.focus();
  }

  /**
   * Check if terminal has any text selected.
   */
  hasSelection(): boolean {
    if (!this.isDisposed && this._isReady) {
      return this._term.hasSelection();
    }
    return false;
  }

  /**
   * Paste text into terminal.
   */
  paste(data: string): void {
    if (!this.isDisposed && this._isReady) {
      return this._term.paste(data);
    }
  }

  /**
   * Get selected text from terminal.
   */
  getSelection(): string | null {
    if (!this.isDisposed && this._isReady) {
      return this._term.getSelection();
    }
    return null;
  }

  /**
   * The URI of the link under the pointer when the context menu was last
   * opened over the terminal, or `null` if the context menu was not opened
   * over a link.
   * Public as needed by the `terminal:copy-link` command.
   */
  get contextMenuLink(): string | null {
    return this._contextMenuLink;
  }

  /**
   * Process a message sent to the widget.
   *
   * @param msg - The message sent to the widget.
   *
   * #### Notes
   * Subclasses may reimplement this method as needed.
   */
  processMessage(msg: Message): void {
    super.processMessage(msg);
    switch (msg.type) {
      case 'fit-request':
        this.onFitRequest(msg);
        break;
      default:
        break;
    }
  }

  /**
   * Return xtermjs SearchAddon.
   * Public as needed by TerminalSearchProvider
   */
  get searchAddon(): SearchAddon {
    return this._searchAddon;
  }

  /**
   * Return terminal theme.
   * Public as needed by TerminalSearchProvider
   */
  getXTermTheme(): ITerminal.IThemeObject {
    const { theme } = this._options;
    return Private.getXTermTheme(theme);
  }

  /**
   * A signal emitted when the terminal theme changes, this includes the when the lab theme
   * changes if the terminal theme is 'inherit'.
   */
  get themeChanged(): ISignal<this, void> {
    return this._themeChanged;
  }

  /**
   * A signal emitted when users should be reminded how to leave terminal focus.
   */
  get escapeHintRequested(): ISignal<this, void> {
    return this._escapeHintRequested;
  }

  /**
   * A signal emitted when user input is sent from this terminal to stdin.
   */
  get inputSent(): ISignal<this, string> {
    return this._inputSent;
  }

  /**
   * Current semantic Agent state inferred from OSC/BEL/stdout signals.
   */
  get agentState(): ITerminal.AgentState {
    return this._agentState;
  }

  /**
   * Short one-line summary for the current Agent state, if available.
   */
  get agentSummary(): string | null {
    return this._agentSummary;
  }

  /**
   * Signal emitted when the terminal's semantic Agent state changes.
   */
  get agentStateChanged(): ISignal<this, ITerminal.IAgentStateChange> {
    return this._agentStateChanged;
  }

  /**
   * Current per-pane Watch mode configuration.
   */
  get watchConfig(): ITerminal.IWatchConfig {
    return { ...this._watchConfig };
  }

  /**
   * Signal emitted when per-pane Watch mode configuration changes.
   */
  get watchChanged(): ISignal<this, ITerminal.IWatchConfig> {
    return this._watchChanged;
  }

  /**
   * Signal emitted when a Watch rule triggers.
   */
  get watchTriggered(): ISignal<this, ITerminal.IWatchTrigger> {
    return this._watchTriggered;
  }

  /**
   * Latest Program Status Protocol (OSC 7501) record for this terminal.
   */
  get programStatus(): ITerminal.IProgramStatus | null {
    return this._programStatus ? { ...this._programStatus } : null;
  }

  /**
   * Signal emitted whenever OSC 7501 program status updates.
   */
  get programStatusChanged(): ISignal<this, ITerminal.IProgramStatus | null> {
    return this._programStatusChanged;
  }

  /**
   * Signal emitted when the user clicks a localhost:<port> URL in this terminal.
   */
  get portPreviewRequested(): ISignal<this, ITerminal.IPortPreviewRequest> {
    return this._portPreviewRequested;
  }

  /**
   * Configure or disable per-pane Watch mode.
   */
  setWatchConfig(config: ITerminal.IWatchConfig): void {
    if (this.isDisposed) {
      return;
    }
    const idleSeconds = Number.isFinite(config.idleSeconds)
      ? Math.max(0, Math.min(3600, Math.round(config.idleSeconds)))
      : 0;
    const keywords = (config.keywords ?? '').trim();
    const enabled = Boolean(config.enabled) && (idleSeconds > 0 || keywords.length > 0);
    this._watchConfig = {
      enabled,
      idleSeconds,
      keywords,
      oneShot: config.oneShot !== false
    };
    this._clearWatchIdleTimer();
    this._watchTail = '';
    this._watchLastKeywordFireAt = 0;
    this._watchMatchers = enabled ? this._compileWatchMatchers(keywords) : [];
    this._watchChanged.emit({ ...this._watchConfig });
  }

  /**
   * Clear transient attention/done badges once the user focuses the pane.
   */
  clearAgentAttention(): void {
    if (
      this._agentState === 'done' ||
      this._agentState === 'needs_attention' ||
      this._agentState === 'error'
    ) {
      this._setAgentState('idle', null, 'cleared');
    }
  }

  /**
   * Extract the most recent plain-text lines from the xterm buffer for handoff.
   */
  getRecentOutput(maxLines = 80): string {
    if (!this._isReady || !this._term) {
      return '';
    }
    let pendingTailText = '';
    if (this._pendingBinaryBytes > 0 || this._pendingOutput.length > 0) {
      // Snapshot plain text of any still-queued bytes before flushing, because
      // xterm's `write()` parses asynchronously on the next tick.
      const parts: string[] = [];
      for (const chunk of this._pendingBinaryChunks) {
        parts.push(this._agentTextDecoder.decode(chunk, { stream: true }));
      }
      parts.push(this._agentTextDecoder.decode());
      if (this._pendingOutput) {
        parts.push(this._pendingOutput);
      }
      pendingTailText = this._stripAnsi(parts.join('')).replace(/\r/g, '\n');
      this._flushAllPendingOutput();
    }
    const buf = this._term.buffer.active;
    const end = buf.length;
    const start = Math.max(0, end - maxLines);
    const lines: string[] = [];
    for (let i = start; i < end; i++) {
      const line = buf.getLine(i);
      if (line) {
        lines.push(line.translateToString(true));
      }
    }
    if (pendingTailText.trim().length > 0) {
      for (const ln of pendingTailText.split('\n')) {
        lines.push(ln.replace(/\s+$/, ''));
      }
    }
    while (lines.length > 0 && lines[lines.length - 1].trim() === '') {
      lines.pop();
    }
    return lines.slice(-maxLines).join('\n');
  }

  /**
   * Open a native image picker, upload selected images over HTTP to the server,
   * and inject their paths into the terminal (works without SSH / xclip / HTTPS).
   */
  pickAndAttachImages(): void {
    if (this.isDisposed || typeof document === 'undefined') {
      return;
    }
    if (!this._imageFileInput) {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = 'image/*';
      input.multiple = true;
      input.className = 'jp-Terminal-mobileFileInput';
      input.addEventListener('change', () => {
        const files = input.files ? Array.from(input.files) : [];
        input.value = '';
        if (files.length > 0) {
          void this._attachImages(files);
        }
      });
      this.node.appendChild(input);
      this._imageFileInput = input;
    }
    this._imageFileInput.click();
  }

  /**
   * Set the size of the terminal when attached if dirty.
   */
  protected onAfterAttach(msg: Message): void {
    this.node.addEventListener('keydown', this, true);
    this.node.addEventListener('paste', this, true);
    this.node.addEventListener('dragenter', this, true);
    this.node.addEventListener('dragover', this, true);
    this.node.addEventListener('dragleave', this, true);
    this.node.addEventListener('drop', this, true);
    this.node.addEventListener('contextmenu', this);
    this._attachRecoveryListeners();
    this._attachMobileViewportListener();
    this.update();
  }

  /**
   * Remove event listeners when the widget is detached.
   */
  protected onBeforeDetach(msg: Message): void {
    this.node.removeEventListener('keydown', this, true);
    this.node.removeEventListener('paste', this, true);
    this.node.removeEventListener('dragenter', this, true);
    this.node.removeEventListener('dragover', this, true);
    this.node.removeEventListener('dragleave', this, true);
    this.node.removeEventListener('drop', this, true);
    this.node.removeEventListener('contextmenu', this);
    this._detachRecoveryListeners();
    this._detachMobileViewportListener();
    this._hideDropOverlay();
    // The pointer leave callback may not fire when the widget is detached
    // while a link is hovered, so reset the hovered link explicitly.
    this._hoveredLink = null;
    this._clearEscapeResetTimer();
    this._escapePressedOnce = false;
    if (this._outputFlushFrame !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(this._outputFlushFrame);
      this._outputFlushFrame = null;
    }
    this._scheduleWebglRelease();
  }

  /**
   * Set the size of the terminal when shown if dirty.
   */
  protected onAfterShow(msg: Message): void {
    this._clearWebglReleaseTimer();
    if (this._termOpened && !this._webglAddon && !this._webglContextLost) {
      this._applyRenderer(this._options.renderer ?? 'auto');
    }
    // Always re-fit before flushing buffered output so TUI frames are parsed
    // at the current viewport columns instead of a stale/80-col width.
    this._needsResize = true;
    this.update();
  }

  /**
   * Pause active GPU WebGL context after a short grace period when hidden so
   * multi-pane sessions never exhaust the browser's WebGL context quota.
   */
  protected onAfterHide(msg: Message): void {
    if (this._outputFlushFrame !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(this._outputFlushFrame);
      this._outputFlushFrame = null;
    }
    this._scheduleWebglRelease();
  }

  /**
   * On resize, use the computed row and column sizes to resize the terminal.
   */
  protected onResize(msg: Widget.ResizeMessage): void {
    this._offsetWidth = msg.width;
    this._offsetHeight = msg.height;
    this._needsResize = true;
    this.update();
  }

  /**
   * A message handler invoked on an `'update-request'` message.
   */
  protected onUpdateRequest(msg: Message): void {
    if (!this.isVisible || !this.isAttached || !this._isReady) {
      return;
    }

    // Open the terminal if necessary.
    if (!this._termOpened) {
      const termHost = document.createElement('div');
      termHost.className = 'jp-Terminal-termHost';
      this.node.appendChild(termHost);
      this._term.open(termHost);
      // Load the renderer addon after open so a failed activation leaves
      // the DOM renderer in place.
      this._applyRenderer(this._options.renderer ?? 'auto');
      this._term.element?.classList.add(TERMINAL_BODY_CLASS);
      this._term.textarea?.setAttribute(
        'aria-describedby',
        this._escapeInstructionsId
      );
      this._term.element
        ?.querySelector('.xterm-viewport')
        ?.setAttribute('aria-describedby', this._escapeInstructionsId);
      this._mountMobileAccessoryBar();
      this._termOpened = true;
      this._needsResize = true;
    }

    if (this._needsResize) {
      this._resizeTerminal();
    }

    if (this._pendingBinaryBytes > 0 || this._pendingOutput.length > 0) {
      this._flushPendingOutput();
    }
  }

  /**
   * A message handler invoked on an `'fit-request'` message.
   */
  protected onFitRequest(msg: Message): void {
    const resize = Widget.ResizeMessage.UnknownSize;
    MessageLoop.sendMessage(this, resize);
  }

  /**
   * Handle `'activate-request'` messages.
   */
  protected onActivateRequest(msg: Message): void {
    this._term?.focus();
    this._syncSizeIfActive();
    if (this._agentState === 'done') {
      this._setAgentState('idle', null, 'viewed');
    }
  }

  private _initialConnection() {
    if (this.isDisposed) {
      return;
    }

    if (this.session.connectionStatus !== 'connected') {
      return;
    }

    if (this._customTitle === null) {
      this.title.label =
        this._initialTitle ?? this._trans.__('Terminal %1', this.session.name);
    } else {
      this.title.label = this._customTitle;
    }
    this._setSessionSize();
    if (this._options.initialCommand) {
      this.session.send({
        type: 'stdin',
        content: [this._options.initialCommand + '\r']
      });
    }

    // Only run this initial connection logic once.
    this.session.connectionStatusChanged.disconnect(
      this._initialConnection,
      this
    );
  }

  /**
   * Initialize the terminal object.
   */
  private _initializeTerm(): void {
    const term = this._term;
    term.onData((data: string) => {
      if (this.isDisposed) {
        return;
      }
      let payload = data;
      if (this._mobileCtrlArmed && data.length === 1) {
        const lower = data.toLowerCase();
        const code = lower.charCodeAt(0);
        if (code >= 97 && code <= 122) {
          payload = String.fromCharCode(code - 96);
        } else if (data === '[') {
          payload = '\x1b';
        } else if (data === ' ') {
          payload = '\x00';
        }
        this._setMobileCtrlArmed(false);
      }
      this._syncSizeIfActive();
      const now = Date.now();
      this._lastInputAt = now;
      const isSubmit = payload.includes('\r') || payload.includes('\n');
      if (isSubmit) {
        this._lastSubmitAt = now;
      }
      if (
        this._agentState === 'needs_attention' ||
        this._agentState === 'done' ||
        this._agentState === 'error'
      ) {
        this._setAgentState(
          isSubmit ? 'running' : 'idle',
          null,
          'user-input'
        );
      }
      this.session.send({
        type: 'stdin',
        content: [payload]
      });
      this._inputSent.emit(payload);
    });

    term.onBell(() => {
      if (this.isDisposed || Date.now() < this._agentSuppressUntil) {
        return;
      }
      // Ignore shell startup / idle bells in terminals where no command or agent
      // has run yet; only raise attention after actual user or agent activity.
      const hasActivity =
        this._lastSubmitAt > 0 || this._agentRunningSince > 0;
      if (!hasActivity || this._isTerminalFocused()) {
        return;
      }
      this._setAgentState(
        'needs_attention',
        this._trans.__('Waiting for your attention'),
        'bell'
      );
    });

    // Capture iTerm2 OSC 9 and rxvt/Ghostty OSC 777 notifications emitted by
    // Claude Code, Codex, and Gemini CLI when awaiting approval or finished.
    try {
      term.parser.registerOscHandler(9, data => {
        if (Date.now() < this._agentSuppressUntil) {
          return false;
        }
        const text = data.replace(/^4;[^;]*;?/, '').trim();
        if (text && !/^[\d;]+$/.test(text)) {
          this._setAgentState('needs_attention', text.slice(0, 96), 'osc9');
        }
        return false;
      });
      term.parser.registerOscHandler(777, data => {
        if (Date.now() < this._agentSuppressUntil) {
          return false;
        }
        const parts = data.split(';');
        const msg = parts.slice(1).join(' — ').trim();
        if (msg) {
          this._setAgentState('needs_attention', msg.slice(0, 96), 'osc777');
        }
        return false;
      });
      // Program Status Protocol (OSC 7501 — Rex/Ghostty open standard)
      term.parser.registerOscHandler(7501, data => {
        this._handleOsc7501Data(data);
        return true;
      });
    } catch {
      // Ignore if xterm parser is unavailable in test mocks.
    }

    // Detect `http(s)://localhost:<port>` URLs for instant built-in remote port preview.
    try {
      term.registerLinkProvider({
        provideLinks: (bufferLineNumber, callback) => {
          const line = term.buffer.active.getLine(bufferLineNumber - 1);
          if (!line) {
            callback(undefined);
            return;
          }
          const text = line.translateToString(false);
          const found = findLocalhostPortUrls(text);
          if (found.length === 0) {
            callback(undefined);
            return;
          }
          callback(
            found.map(m => ({
              range: {
                start: { x: m.startIndex + 1, y: bufferLineNumber },
                end: { x: m.endIndex, y: bufferLineNumber }
              },
              text: m.url,
              activate: () => {
                this._portPreviewRequested.emit({
                  terminal: this.session.name,
                  url: m.url,
                  port: m.port,
                  path: m.path
                });
              }
            }))
          );
        }
      });
    } catch {
      // Ignore if xterm link provider is unavailable in test mocks.
    }

    term.onTitleChange((title: string) => {
      this._shellTitle = title;
      if (this._customTitle !== null) {
        return;
      }
      if (this._titleChangeTimer !== null) {
        return;
      }
      this._titleChangeTimer = window.setTimeout(() => {
        this._titleChangeTimer = null;
        if (this.isDisposed || this._customTitle !== null || !this._shellTitle) {
          return;
        }
        const compact = compactTerminalTitle(this._shellTitle);
        if (this.title.caption !== this._shellTitle) {
          this.title.caption = this._shellTitle;
        }
        if (this.title.label !== compact) {
          this.title.label = compact;
        }
      }, 400);
    });

    term.onSelectionChange(() => {
      if (this._options.copyOnSelect && term.hasSelection()) {
        const selected = term.getSelection();
        if (selected) {
          void Private.copyToClipboard(selected);
        }
      }
    });

    term.attachCustomKeyEventHandler(event => {
      // Send Shift+Enter as a line feed (\n) rather than carriage
      // return (\r), so terminal applications can distinguish
      // between Enter (execute) and Shift+Enter (newline). Handle
      // only keydown and call preventDefault() so the browser
      // suppresses the follow-up keypress event that xterm.js would
      // otherwise turn into a \r.
      // Skip during IME composition so composed text isn't split by
      // an injected \n.
      if (
        event.type === 'keydown' &&
        event.shiftKey &&
        event.key === 'Enter' &&
        !event.isComposing &&
        event.keyCode !== 229
      ) {
        event.preventDefault();
        this.session.send({
          type: 'stdin',
          content: ['\n']
        });
        return false;
      }

      // Universal Unix terminal clipboard shortcuts: Ctrl+Shift+C / Ctrl+Shift+V
      // and Ctrl+Insert / Shift+Insert, avoiding conflicts with SIGINT and vim Ctrl+V.
      if (
        event.type === 'keydown' &&
        this._options.interceptShellShortcuts !== false
      ) {
        const keyLower = event.key.toLowerCase();
        if (
          (event.ctrlKey &&
            event.shiftKey &&
            !event.altKey &&
            !event.metaKey &&
            keyLower === 'c') ||
          (event.ctrlKey &&
            !event.shiftKey &&
            !event.altKey &&
            !event.metaKey &&
            event.key === 'Insert')
        ) {
          event.preventDefault();
          if (term.hasSelection()) {
            void Private.copyToClipboard(term.getSelection());
          }
          return false;
        }
        if (
          (event.ctrlKey &&
            event.shiftKey &&
            !event.altKey &&
            !event.metaKey &&
            keyLower === 'v') ||
          (!event.ctrlKey &&
            event.shiftKey &&
            !event.altKey &&
            !event.metaKey &&
            event.key === 'Insert')
        ) {
          event.preventDefault();
          void this._pasteFromClipboard();
          return false;
        }
      }

      // On macOS, Cmd+V triggers the native browser paste event (handling images
      // over both HTTP and HTTPS). When users press Ctrl+V (Claude Code's image
      // paste shortcut), intercept it if Async Clipboard API is available so we
      // upload clipboard images over HTTP instead of sending raw \x16 to a remote
      // host that lacks xclip / ssh -X. If no image is in the clipboard, forward
      // \x16 so Vim visual-block mode keeps working.
      if (Platform.IS_MAC) {
        if (
          event.type === 'keydown' &&
          event.ctrlKey &&
          !event.metaKey &&
          !event.altKey &&
          !event.shiftKey &&
          event.key.toLowerCase() === 'v' &&
          typeof navigator.clipboard?.read === 'function'
        ) {
          event.preventDefault();
          event.stopPropagation();
          void this._tryMacCtrlVImageOrForward();
          return false;
        }
        return true;
      }

      if (
        event.ctrlKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === 'c' &&
        term.hasSelection()
      ) {
        // Return so that the usual OS copy happens
        // instead of interrupt signal.
        return false;
      }

      if (
        event.ctrlKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === 'v' &&
        this._options.pasteWithCtrlV
      ) {
        // Return so that the usual paste happens.
        return false;
      }

      return true;
    });
  }

  /**
   * Handle a message from the terminal session.
   * Rapid stdout bursts are coalesced per animation frame to prevent UI jank.
   */
  private _onMessage(
    sender: TerminalNS.ITerminalConnection,
    msg: TerminalNS.IMessage
  ): void {
    // eslint-disable-next-line @typescript-eslint/switch-exhaustiveness-check
    switch (msg.type) {
      case 'stdout':
        if (msg.binaryContent && msg.binaryContent.byteLength > 0) {
          this._enqueueBinaryOutput(msg.binaryContent);
          if (this._shouldDeferOutput()) {
            this._scanHiddenBinaryOsc7501(msg.binaryContent);
          }
          this._observeBinaryStdoutForAgentState(msg.binaryContent);
          if (this._watchConfig.enabled) {
            this._observeWatchBinary(msg.binaryContent);
          }
        } else if (msg.content) {
          const chunk = msg.content[0] as string;
          this._enqueueOutput(chunk);
          if (this._shouldDeferOutput() && chunk.includes('\x1b]7501;')) {
            for (const payload of extractOsc7501Payloads(chunk)) {
              this._handleOsc7501Data(payload);
            }
          }
          this._observeStdoutForAgentState(chunk);
          if (this._watchConfig.enabled) {
            this._observeWatchString(chunk);
          }
        }
        break;
      case 'disconnect':
        this._flushAllPendingOutput();
        this._term.write('\r\n\r\n[Finished… Term Session]\r\n');
        break;
      default:
        break;
    }
  }

  private _shouldDeferOutput(): boolean {
    if (this._termOpened) {
      return !this.isVisible;
    }
    // Defer pre-open output when autoFit is enabled so OP_REPLAY and live TUI
    // frames are parsed after fitAddon.fit() rather than at xterm's default 80x24.
    return Boolean(this._options.autoFit);
  }

  private _enqueueBinaryOutput(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) {
      return;
    }
    if (
      typeof window === 'undefined' ||
      typeof window.requestAnimationFrame !== 'function'
    ) {
      this._term.write(chunk);
      return;
    }
    this._pendingBinaryChunks.push(chunk);
    this._pendingBinaryBytes += chunk.byteLength;

    // While hidden or awaiting initial fit(), buffer bounded output instead of
    // parsing at an unopened 80x24 or stale width (which breaks TUI reflow).
    if (this._shouldDeferOutput()) {
      this._trimHiddenBinaryBuffer();
      return;
    }

    if (this._outputFlushFrame === null) {
      this._outputFlushFrame = window.requestAnimationFrame(() => {
        this._outputFlushFrame = null;
        this._flushPendingOutput();
      });
    }
  }

  private _trimHiddenBinaryBuffer(): void {
    const maxHiddenBytes = 512 * 1024;
    let droppedAny = false;
    while (
      this._pendingBinaryBytes > maxHiddenBytes &&
      this._pendingBinaryChunks.length > 1
    ) {
      const dropped = this._pendingBinaryChunks.shift();
      if (dropped) {
        droppedAny = true;
        this._pendingBinaryBytes = Math.max(
          0,
          this._pendingBinaryBytes - dropped.byteLength
        );
      }
    }
    if (
      this._pendingBinaryBytes > maxHiddenBytes &&
      this._pendingBinaryChunks.length === 1
    ) {
      const only = this._pendingBinaryChunks[0];
      const trimmed = only.subarray(only.byteLength - maxHiddenBytes);
      this._pendingBinaryChunks[0] = trimmed;
      this._pendingBinaryBytes = trimmed.byteLength;
      droppedAny = true;
    }
    if (droppedAny) {
      this._hiddenOutputDropped = true;
    }
  }

  private _enqueueOutput(chunk: string): void {
    if (!chunk) {
      return;
    }
    if (
      typeof window === 'undefined' ||
      typeof window.requestAnimationFrame !== 'function'
    ) {
      this._term.write(chunk);
      return;
    }
    this._pendingOutput += chunk;
    if (this._shouldDeferOutput()) {
      const maxHiddenChars = 512 * 1024;
      if (this._pendingOutput.length > maxHiddenChars) {
        this._pendingOutput = this._pendingOutput.slice(-maxHiddenChars);
        this._hiddenOutputDropped = true;
      }
      return;
    }
    if (this._outputFlushFrame === null) {
      this._outputFlushFrame = window.requestAnimationFrame(() => {
        this._outputFlushFrame = null;
        this._flushPendingOutput();
      });
    }
  }

  private _clearPendingOutput(): void {
    if (this._outputFlushFrame !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(this._outputFlushFrame);
      this._outputFlushFrame = null;
    }
    this._pendingOutput = '';
    this._pendingBinaryChunks.length = 0;
    this._pendingBinaryBytes = 0;
    this._hiddenOutputDropped = false;
  }

  /**
   * Align a trimmed byte slice past leading UTF-8 continuation bytes and
   * any partial escape sequence so xterm never renders garbled fragments.
   */
  private _alignTrimmedBinaryHead(bytes: Uint8Array): Uint8Array {
    let start = 0;
    // Skip UTF-8 continuation bytes (10xxxxxx).
    while (start < bytes.byteLength && (bytes[start] & 0xc0) === 0x80) {
      start += 1;
    }
    // Prefer aligning to the next DEC Mode 2026 frame start (`\x1b[?2026h`)
    // or line boundary so trimmed TUI output never starts mid-spinner line.
    if (start < bytes.byteLength && bytes[start] !== 0x1b && bytes[start] !== 0x0a) {
      const scanEnd = Math.min(bytes.byteLength, start + 4096);
      let bsuPos = -1;
      let nlPos = -1;
      let crPos = -1;
      for (let i = start; i < scanEnd; i++) {
        const b = bytes[i];
        if (
          bsuPos === -1 &&
          b === 0x1b &&
          i + 7 < scanEnd &&
          bytes[i + 1] === 0x5b &&
          bytes[i + 2] === 0x3f &&
          bytes[i + 3] === 0x32 &&
          bytes[i + 4] === 0x30 &&
          bytes[i + 5] === 0x32 &&
          bytes[i + 6] === 0x36 &&
          bytes[i + 7] === 0x68
        ) {
          bsuPos = i;
          break;
        }
        if (nlPos === -1 && b === 0x0a) {
          nlPos = i + 1;
        }
        if (crPos === -1 && b === 0x0d) {
          crPos = i;
        }
      }
      if (bsuPos !== -1) {
        start = bsuPos;
      } else if (nlPos !== -1) {
        start = nlPos;
      } else if (crPos !== -1) {
        start = crPos;
      }
    }
    return start > 0 ? bytes.subarray(start) : bytes;
  }

  private _alignTrimmedStringHead(text: string): string {
    let start = 0;
    // Skip orphaned UTF-16 low surrogate.
    if (start < text.length) {
      const code = text.charCodeAt(start);
      if (code >= 0xdc00 && code <= 0xdfff) {
        start += 1;
      }
    }
    if (start < text.length && text[start] !== '\x1b' && text[start] !== '\n') {
      const bsu = text.indexOf('\x1b[?2026h', start);
      if (bsu !== -1 && bsu - start < 4096) {
        start = bsu;
      } else {
        const nl = text.indexOf('\n', start);
        if (nl !== -1 && nl - start < 4096) {
          start = nl + 1;
        } else {
          const cr = text.indexOf('\r', start);
          if (cr !== -1 && cr - start < 4096) {
            start = cr;
          }
        }
      }
    }
    return start > 0 ? text.slice(start) : text;
  }

  private _prepareAfterHiddenDrop(): void {
    if (!this._hiddenOutputDropped) {
      return;
    }
    this._hiddenOutputDropped = false;
    // CAN (0x18) returns xterm's VT parser from any OSC/DCS/CSI state to GROUND,
    // ESU closes any interrupted synchronized update, and \r resets column to 0.
    this._term.write('\x18\x1b[?2026l\x1b[0m\r\n');
    if (this._pendingBinaryChunks.length > 0) {
      const head = this._pendingBinaryChunks[0];
      const aligned = this._alignTrimmedBinaryHead(head);
      this._pendingBinaryBytes = Math.max(
        0,
        this._pendingBinaryBytes - (head.byteLength - aligned.byteLength)
      );
      if (aligned.byteLength === 0) {
        this._pendingBinaryChunks.shift();
      } else {
        this._pendingBinaryChunks[0] = aligned;
      }
    }
    if (this._pendingOutput) {
      this._pendingOutput = this._alignTrimmedStringHead(this._pendingOutput);
    }
  }

  private _flushAllPendingOutput(onParsed?: () => void): void {
    if (this._outputFlushFrame !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(this._outputFlushFrame);
      this._outputFlushFrame = null;
    }
    if (this.isDisposed || !this._isReady) {
      this._clearPendingOutput();
      return;
    }

    this._prepareAfterHiddenDrop();

    const hasBinary = this._pendingBinaryBytes > 0;
    const hasText = this._pendingOutput.length > 0;
    if (!hasBinary && !hasText) {
      onParsed?.();
      return;
    }

    if (hasBinary) {
      let payload: Uint8Array;
      if (this._pendingBinaryChunks.length === 1) {
        payload = this._pendingBinaryChunks[0];
      } else {
        payload = new Uint8Array(this._pendingBinaryBytes);
        let offset = 0;
        for (const chunk of this._pendingBinaryChunks) {
          payload.set(chunk, offset);
          offset += chunk.byteLength;
        }
      }
      this._pendingBinaryChunks.length = 0;
      this._pendingBinaryBytes = 0;
      if (!hasText && onParsed) {
        this._term.write(payload, onParsed);
      } else {
        this._term.write(payload);
      }
    }

    if (hasText) {
      const data = this._pendingOutput;
      this._pendingOutput = '';
      if (onParsed) {
        this._term.write(data, onParsed);
      } else {
        this._term.write(data);
      }
    }
  }

  private _flushPendingOutput(): void {
    if (this._outputFlushFrame !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(this._outputFlushFrame);
      this._outputFlushFrame = null;
    }
    if (this.isDisposed || !this._isReady) {
      this._clearPendingOutput();
      return;
    }

    this._prepareAfterHiddenDrop();

    let needMoreFrames = false;

    if (this._pendingBinaryBytes > 0) {
      const budget = 256 * 1024;
      if (this._pendingBinaryChunks.length === 1) {
        const single = this._pendingBinaryChunks[0];
        if (single.byteLength <= budget) {
          this._pendingBinaryChunks.length = 0;
          this._pendingBinaryBytes = 0;
          this._term.write(single);
        } else {
          const slice = single.subarray(0, budget);
          this._pendingBinaryChunks[0] = single.subarray(budget);
          this._pendingBinaryBytes -= budget;
          this._term.write(slice);
          needMoreFrames = true;
        }
      } else {
        const writeLen = Math.min(this._pendingBinaryBytes, budget);
        const merged = new Uint8Array(writeLen);
        let offset = 0;
        while (offset < writeLen && this._pendingBinaryChunks.length > 0) {
          const head = this._pendingBinaryChunks[0];
          const remaining = writeLen - offset;
          if (head.byteLength <= remaining) {
            merged.set(head, offset);
            offset += head.byteLength;
            this._pendingBinaryChunks.shift();
          } else {
            merged.set(head.subarray(0, remaining), offset);
            this._pendingBinaryChunks[0] = head.subarray(remaining);
            offset += remaining;
          }
        }
        this._pendingBinaryBytes = Math.max(
          0,
          this._pendingBinaryBytes - writeLen
        );
        this._term.write(merged);
        if (this._pendingBinaryBytes > 0) {
          needMoreFrames = true;
        }
      }
    }

    if (this._pendingOutput) {
      if (this._pendingOutput.length > MAX_STDOUT_CHARS_PER_FRAME) {
        const slice = this._pendingOutput.slice(0, MAX_STDOUT_CHARS_PER_FRAME);
        this._pendingOutput = this._pendingOutput.slice(
          MAX_STDOUT_CHARS_PER_FRAME
        );
        this._term.write(slice);
        needMoreFrames = true;
      } else {
        const data = this._pendingOutput;
        this._pendingOutput = '';
        this._term.write(data);
      }
    }

    if (
      needMoreFrames &&
      !this._shouldDeferOutput() &&
      typeof window !== 'undefined' &&
      typeof window.requestAnimationFrame === 'function'
    ) {
      this._outputFlushFrame = window.requestAnimationFrame(() => {
        this._outputFlushFrame = null;
        this._flushPendingOutput();
      });
    }
  }

  private async _pasteFromClipboard(): Promise<void> {
    if (navigator.clipboard?.read) {
      try {
        const items = await navigator.clipboard.read();
        const imageBlobs: Blob[] = [];
        for (const item of items) {
          const imageType = item.types.find(type =>
            Private.isSupportedImageMime(type)
          );
          if (imageType) {
            const blob = await item.getType(imageType);
            imageBlobs.push(blob);
          }
        }
        if (imageBlobs.length > 0) {
          await this._attachImages(imageBlobs);
          return;
        }
      } catch {
        // Fall back to text clipboard reading if rich clipboard access is denied.
      }
    }

    try {
      if (navigator.clipboard?.readText) {
        const text = await navigator.clipboard.readText();
        if (text && !this.isDisposed) {
          this.paste(text);
        }
      }
    } catch {
      Notification.warning(
        this._trans.__(
          'Clipboard paste was blocked by the browser. Use browser Paste (Cmd/Ctrl+V) or grant clipboard permission.'
        ),
        { autoClose: 4000 }
      );
    }
  }

  private _evtPaste(event: ClipboardEvent): void {
    const clipboardData = event.clipboardData;
    if (!clipboardData) {
      return;
    }
    const imageBlobs = Private.extractImagesFromClipboard(clipboardData);
    if (imageBlobs.length === 0) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    void this._attachImages(imageBlobs);
  }

  private _evtDragEnter(event: DragEvent): void {
    if (!Private.hasFileDragData(event.dataTransfer)) {
      return;
    }
    event.preventDefault();
    this._dragDepth += 1;
    this._showDropOverlay();
  }

  private _evtDragOver(event: DragEvent): void {
    if (!Private.hasFileDragData(event.dataTransfer)) {
      return;
    }
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'copy';
    }
    this._showDropOverlay();
  }

  private _evtDragLeave(event: DragEvent): void {
    if (!Private.hasFileDragData(event.dataTransfer)) {
      return;
    }
    this._dragDepth = Math.max(0, this._dragDepth - 1);
    if (this._dragDepth === 0) {
      this._hideDropOverlay();
    }
  }

  private _evtDrop(event: DragEvent): void {
    const dataTransfer = event.dataTransfer;
    this._dragDepth = 0;
    this._hideDropOverlay();
    if (!dataTransfer || !dataTransfer.files || dataTransfer.files.length === 0) {
      return;
    }
    const files = Array.from(dataTransfer.files);
    event.preventDefault();
    event.stopPropagation();
    void this._attachFiles(files);
  }

  private async _attachFiles(files: File[]): Promise<void> {
    if (this.isDisposed || !this._isReady || files.length === 0) {
      return;
    }
    const uploadedPaths: string[] = [];
    let lastFilename = '';
    let lastSize = 0;
    let previewBlob: Blob | null = null;

    for (const file of files) {
      try {
        const result = await this._uploadFileToTerminalHost(file, file.name);
        uploadedPaths.push(Private.quoteShellPath(result.path));
        lastFilename = result.filename;
        lastSize = result.size;
        if (!previewBlob && file.type.startsWith('image/')) {
          previewBlob = file;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        Notification.error(
          this._trans.__('Failed to upload file to terminal host: %1', message),
          { autoClose: 5000 }
        );
      }
    }

    if (uploadedPaths.length === 0 || this.isDisposed) {
      return;
    }

    this.paste(`${uploadedPaths.join(' ')} `);
    this._term.focus();

    if (previewBlob) {
      this._showImageToast(
        previewBlob,
        uploadedPaths.length > 1
          ? this._trans.__('%1 files attached', uploadedPaths.length)
          : lastFilename,
        lastSize
      );
    } else {
      Notification.success(
        uploadedPaths.length > 1
          ? this._trans.__(
              'Uploaded %1 files and inserted path(s).',
              uploadedPaths.length
            )
          : this._trans.__(
              'Uploaded "%1" and inserted path.',
              lastFilename
            ),
        { autoClose: 3000 }
      );
    }
  }

  private async _uploadFileToTerminalHost(
    blob: Blob,
    filename?: string
  ): Promise<{ path: string; filename: string; size: number }> {
    const serverSettings = this.session.serverSettings;
    const baseUrl = serverSettings.baseUrl.replace(/\/+$/, '');
    const termEncoded = encodeURIComponent(this.session.name);
    const safeName = filename || (blob instanceof File ? blob.name : 'upload.bin');
    const url = `${baseUrl}/lab/api/terminal-upload/${termEncoded}?filename=${encodeURIComponent(safeName)}`;
    const contentType = blob.type || 'application/octet-stream';

    const response = await ServerConnection.makeRequest(
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': contentType
        },
        body: blob
      },
      serverSettings
    );

    if (!response.ok) {
      let detail = `${response.status} ${response.statusText}`;
      try {
        const errBody: unknown = await response.json();
        if (
          typeof errBody === 'object' &&
          errBody !== null &&
          ('error' in errBody || 'message' in errBody)
        ) {
          const obj = errBody as { error?: unknown; message?: unknown };
          if (typeof obj.error === 'string') {
            detail = obj.error;
          } else if (typeof obj.message === 'string') {
            detail = obj.message;
          }
        }
      } catch {
        // Keep HTTP status fallback.
      }
      throw new Error(detail);
    }

    const payload: unknown = await response.json();
    if (
      typeof payload !== 'object' ||
      payload === null ||
      typeof (payload as { path?: unknown }).path !== 'string'
    ) {
      throw new Error('Unexpected response from terminal upload API.');
    }
    const data = payload as {
      path: string;
      filename?: string;
      size?: number;
    };
    return {
      path: data.path,
      filename: data.filename ?? safeName,
      size: data.size ?? blob.size
    };
  }

  private async _attachImages(blobs: Blob[]): Promise<void> {
    if (this.isDisposed || !this._isReady || blobs.length === 0) {
      return;
    }
    const uploadedPaths: string[] = [];
    let lastFilename = '';
    let lastSize = 0;
    let previewBlob: Blob | null = null;

    for (const blob of blobs) {
      try {
        const result = await this._uploadImageBlob(blob);
        uploadedPaths.push(Private.quoteShellPath(result.path));
        lastFilename = result.filename;
        lastSize = result.size;
        if (!previewBlob) {
          previewBlob = blob;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        Notification.error(
          this._trans.__('Failed to paste image into terminal: %1', message),
          { autoClose: 5000 }
        );
      }
    }

    if (uploadedPaths.length === 0 || this.isDisposed) {
      return;
    }

    // Use xterm's paste() so bracketed-paste TUIs (Claude Code, Codex, Gemini
    // CLI) immediately recognize the pasted image path as an attachment chip.
    this.paste(`${uploadedPaths.join(' ')} `);
    this._term.focus();

    if (previewBlob) {
      this._showImageToast(
        previewBlob,
        uploadedPaths.length > 1
          ? this._trans.__('%1 images attached', uploadedPaths.length)
          : lastFilename,
        lastSize
      );
    }
  }

  private async _uploadImageBlob(
    blob: Blob
  ): Promise<{ path: string; filename: string; size: number }> {
    // Route remote terminals through `/lab/api/terminal-upload/<name>` so pasted
    // screenshots upload directly onto the remote GPU/Linux host!
    if (this.session.name.startsWith('n__')) {
      const ext = Private.resolveImageMimeType(blob).split('/')[1] || 'png';
      return this._uploadFileToTerminalHost(blob, `clipboard.${ext}`);
    }
    const serverSettings = this.session.serverSettings;
    const baseUrl = serverSettings.baseUrl.replace(/\/+$/, '');
    const url = `${baseUrl}/lab/api/terminal-paste-image`;
    const mimeType = Private.resolveImageMimeType(blob);

    const response = await ServerConnection.makeRequest(
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': mimeType
        },
        body: blob
      },
      serverSettings
    );

    if (!response.ok) {
      let detail = `${response.status} ${response.statusText}`;
      try {
        const errBody: unknown = await response.json();
        if (
          typeof errBody === 'object' &&
          errBody !== null &&
          'message' in errBody &&
          typeof (errBody as { message: unknown }).message === 'string'
        ) {
          detail = (errBody as { message: string }).message;
        }
      } catch {
        // Keep HTTP status fallback.
      }
      throw new Error(detail);
    }

    const payload: unknown = await response.json();
    if (
      typeof payload !== 'object' ||
      payload === null ||
      typeof (payload as { path?: unknown }).path !== 'string'
    ) {
      throw new Error('Unexpected response from terminal image paste API.');
    }
    const data = payload as {
      path: string;
      filename?: string;
      size?: number;
    };
    return {
      path: data.path,
      filename: data.filename ?? data.path.split('/').pop() ?? 'image',
      size: data.size ?? blob.size
    };
  }

  private _showDropOverlay(): void {
    if (this.isDisposed || this._dropOverlay) {
      return;
    }
    const overlay = document.createElement('div');
    overlay.className = 'jp-Terminal-dropOverlay';
    const card = document.createElement('div');
    card.className = 'jp-Terminal-dropCard';
    const title = document.createElement('div');
    title.className = 'jp-Terminal-dropTitle';
    title.textContent = this._trans.__('Drop file or image to upload');
    const hint = document.createElement('div');
    hint.className = 'jp-Terminal-dropHint';
    hint.textContent = this._trans.__(
      'Uploads to this terminal host (local or remote) and inserts the path'
    );
    card.appendChild(title);
    card.appendChild(hint);
    overlay.appendChild(card);
    this.node.appendChild(overlay);
    this._dropOverlay = overlay;
  }

  private _hideDropOverlay(): void {
    this._dragDepth = 0;
    if (this._dropOverlay) {
      this._dropOverlay.remove();
      this._dropOverlay = null;
    }
  }

  private _showImageToast(blob: Blob, label: string, sizeBytes: number): void {
    this._clearImageToast();
    if (this.isDisposed) {
      return;
    }
    const toast = document.createElement('div');
    toast.className = 'jp-Terminal-imageToast';
    toast.setAttribute('role', 'status');

    if (
      typeof URL !== 'undefined' &&
      typeof URL.createObjectURL === 'function'
    ) {
      const objectUrl = URL.createObjectURL(blob);
      this._imageToastObjectUrl = objectUrl;
      const thumb = document.createElement('img');
      thumb.className = 'jp-Terminal-imageToastThumb';
      thumb.src = objectUrl;
      thumb.alt = '';
      toast.appendChild(thumb);
    }

    const meta = document.createElement('div');
    meta.className = 'jp-Terminal-imageToastMeta';
    const title = document.createElement('div');
    title.className = 'jp-Terminal-imageToastTitle';
    title.textContent = this._trans.__('Image pasted to terminal');
    const sub = document.createElement('div');
    sub.className = 'jp-Terminal-imageToastSub';
    sub.textContent = `${label} · ${Private.formatByteSize(sizeBytes)}`;
    meta.appendChild(title);
    meta.appendChild(sub);
    toast.appendChild(meta);

    this.node.appendChild(toast);
    this._imageToast = toast;
    this._imageToastTimer = window.setTimeout(() => {
      this._clearImageToast();
    }, 2800);
  }

  private _clearImageToast(): void {
    if (this._imageToastTimer !== null) {
      window.clearTimeout(this._imageToastTimer);
      this._imageToastTimer = null;
    }
    if (this._imageToast) {
      this._imageToast.remove();
      this._imageToast = null;
    }
    if (
      this._imageToastObjectUrl !== null &&
      typeof URL !== 'undefined' &&
      typeof URL.revokeObjectURL === 'function'
    ) {
      URL.revokeObjectURL(this._imageToastObjectUrl);
      this._imageToastObjectUrl = null;
    }
  }

  private _applyRenderer(rendererMode: ITerminal.Renderer): void {
    if (!this._term || this.isDisposed) {
      return;
    }
    this._disposeWebglRenderer();
    if (
      rendererMode === 'dom' ||
      (rendererMode === 'auto' && Private.preferDomRenderer())
    ) {
      return;
    }
    this._attachWebglRenderer();
  }

  private _attachWebglRenderer(): void {
    if (!this._term || this.isDisposed) {
      return;
    }
    // Enforce a bounded WebGL context pool (<= 6) so multi-pane sessions never
    // trigger browser WebGL context eviction storms. First evict hidden owners.
    if (
      !Private.activeWebglOwners.has(this) &&
      Private.activeWebglOwners.size >= Private.MAX_ACTIVE_WEBGL_CONTEXTS
    ) {
      for (const owner of Private.activeWebglOwners) {
        if (!owner.isVisible || !owner.isAttached) {
          owner._disposeWebglRenderer();
          if (
            Private.activeWebglOwners.size < Private.MAX_ACTIVE_WEBGL_CONTEXTS
          ) {
            break;
          }
        }
      }
    }
    if (
      !Private.activeWebglOwners.has(this) &&
      Private.activeWebglOwners.size >= Private.MAX_ACTIVE_WEBGL_CONTEXTS
    ) {
      // Keep the DOM renderer for 7th+ simultaneously visible panes.
      return;
    }

    const addon = Private.createWebglRenderer();
    if (!addon || !this._term || this.isDisposed) {
      return;
    }
    try {
      this._term.loadAddon(addon);
      this._webglAddon = addon;
      Private.activeWebglOwners.add(this);
      addon.onContextLoss(() => {
        // Permanently fall back to DOM renderer for this pane so tab switches
        // do not thrash WebGL context creation on context-constrained GPUs.
        this._webglContextLost = true;
        this._disposeWebglRenderer();
      });
    } catch (error) {
      console.warn(
        'Failed to activate the WebGL renderer, falling back to the DOM renderer.',
        error
      );
      try {
        addon.dispose();
      } catch {
        // Ignore disposal errors on failed WebGL addon activation.
      }
      this._disposeWebglRenderer();
    }
  }

  private _scheduleWebglRelease(): void {
    this._clearWebglReleaseTimer();
    if (!this._webglAddon || typeof window === 'undefined') {
      return;
    }
    this._webglReleaseTimer = window.setTimeout(() => {
      this._webglReleaseTimer = null;
      if (!this.isDisposed && !this.isVisible) {
        this._disposeWebglRenderer();
      }
    }, 2500);
  }

  private _clearWebglReleaseTimer(): void {
    if (this._webglReleaseTimer !== null && typeof window !== 'undefined') {
      window.clearTimeout(this._webglReleaseTimer);
      this._webglReleaseTimer = null;
    }
  }

  private _disposeWebglRenderer(): void {
    this._clearWebglReleaseTimer();
    Private.activeWebglOwners.delete(this);
    if (this._webglAddon) {
      try {
        this._webglAddon.dispose();
      } catch {
        // Ignore disposal errors when WebGL context is already gone.
      }
      this._webglAddon = null;
    }
  }

  private _startKeepAlive(): void {
    this._stopKeepAlive();
    const intervalSec = this._options.keepAliveInterval ?? 30;
    if (intervalSec <= 0 || this.isDisposed) {
      return;
    }
    this._keepAliveTimer = window.setInterval(() => {
      if (
        !this.isDisposed &&
        this._isReady &&
        this.session.connectionStatus === 'connected' &&
        this._canResizePty(false)
      ) {
        // Send heartbeat only from the actively focused viewer so secondary
        // tabs or users with different screen sizes never trigger SIGWINCH wars.
        this._sendRawSessionSize();
      }
    }, intervalSec * 1000);
  }

  private _stopKeepAlive(): void {
    if (this._keepAliveTimer !== null) {
      window.clearInterval(this._keepAliveTimer);
      this._keepAliveTimer = null;
    }
    if (this._disconnectedRetryTimer !== null) {
      window.clearInterval(this._disconnectedRetryTimer);
      this._disconnectedRetryTimer = null;
    }
    if (this._connectionBannerTimer !== null) {
      window.clearTimeout(this._connectionBannerTimer);
      this._connectionBannerTimer = null;
    }
  }

  private _onConnectionStatusChanged(
    _sender: TerminalNS.ITerminalConnection,
    status: TerminalNS.ConnectionStatus
  ): void {
    if (this.isDisposed) {
      return;
    }
    if (status === 'connected') {
      this._sessionEndedOnServer = false;
      this._syncConnectionBanner(status);
      if (this._disconnectedRetryTimer !== null) {
        window.clearInterval(this._disconnectedRetryTimer);
        this._disconnectedRetryTimer = null;
      }
      if (this._isReady) {
        this._setSessionSize();
      }
    } else if (status === 'connecting') {
      this._syncConnectionBanner(status);
    } else if (status === 'disconnected') {
      this._syncConnectionBanner(status);
      void this._probeSessionMissingOnServer().then(isMissing => {
        if (this.isDisposed || this.session.connectionStatus !== 'disconnected') {
          return;
        }
        if (isMissing) {
          this._sessionEndedOnServer = true;
          if (this._disconnectedRetryTimer !== null) {
            window.clearInterval(this._disconnectedRetryTimer);
            this._disconnectedRetryTimer = null;
          }
          this._renderConnectionBanner('disconnected');
          return;
        }
        if (
          this._disconnectedRetryTimer === null &&
          typeof window !== 'undefined'
        ) {
          this._disconnectedRetryTimer = window.setInterval(() => {
            if (
              !this.isDisposed &&
              !this._sessionEndedOnServer &&
              document.visibilityState !== 'hidden' &&
              navigator.onLine !== false &&
              this.session.connectionStatus === 'disconnected'
            ) {
              void this.reconnect().catch(() => {
                // Keep banner visible for manual retry.
              });
            }
          }, DISCONNECTED_RETRY_MS);
        }
      });
    }
  }

  private async _probeSessionMissingOnServer(): Promise<boolean> {
    try {
      const settings = this.session.serverSettings;
      const base = settings.baseUrl.replace(/\/+$/, '');
      const url = `${base}/api/terminals/${encodeURIComponent(this.session.name)}`;
      const response = await ServerConnection.makeRequest(
        url,
        { method: 'GET' },
        settings
      );
      return response.status === 404;
    } catch {
      return false;
    }
  }

  private async _restartDeadSession(): Promise<void> {
    if (this.isDisposed) {
      return;
    }
    const settings = this.session.serverSettings;
    const base = settings.baseUrl.replace(/\/+$/, '');
    const url = `${base}/api/terminals`;
    const resp = await ServerConnection.makeRequest(
      url,
      {
        method: 'POST',
        body: JSON.stringify({ name: this.session.name })
      },
      settings
    );
    if (!resp.ok) {
      throw new Error(`Failed to recreate terminal session (${resp.status})`);
    }
    this._sessionEndedOnServer = false;
    if (this._isReady) {
      this._term.write('\r\n[Started fresh terminal session]\r\n');
    }
    await this.reconnect();
  }

  private _syncConnectionBanner(status: TerminalNS.ConnectionStatus): void {
    if (this._connectionBannerTimer !== null && typeof window !== 'undefined') {
      window.clearTimeout(this._connectionBannerTimer);
      this._connectionBannerTimer = null;
    }

    if (status === 'connected') {
      if (this._connectionBanner) {
        this._connectionBanner.remove();
        this._connectionBanner = null;
      }
      return;
    }

    // Avoid flashing the "Reconnecting…" banner during normal initial opens or
    // brief sub-second network blips.
    if (
      status === 'connecting' &&
      !this._connectionBanner &&
      typeof window !== 'undefined'
    ) {
      this._connectionBannerTimer = window.setTimeout(() => {
        this._connectionBannerTimer = null;
        if (!this.isDisposed && this.session.connectionStatus === 'connecting') {
          this._renderConnectionBanner('connecting');
        }
      }, 1500);
      return;
    }

    this._renderConnectionBanner(status);
  }

  private _renderConnectionBanner(status: TerminalNS.ConnectionStatus): void {
    if (status === 'connected') {
      return;
    }
    if (!this._connectionBanner) {
      const banner = document.createElement('div');
      banner.className = 'jp-Terminal-connectionBanner';
      banner.setAttribute('role', 'status');
      this.node.insertBefore(banner, this.node.firstChild);
      this._connectionBanner = banner;
    }

    this._connectionBanner.className = `jp-Terminal-connectionBanner jp-mod-${status}`;
    this._connectionBanner.textContent = '';

    const message = document.createElement('span');
    message.className = 'jp-Terminal-connectionMessage';
    if (status === 'disconnected' && this._sessionEndedOnServer) {
      message.textContent = this._trans.__(
        'Terminal session ended (server was restarted or closed).'
      );
    } else {
      message.textContent =
        status === 'connecting'
          ? this._trans.__('Reconnecting to terminal session…')
          : this._trans.__(
              'Connection interrupted. Your background session may still be running.'
            );
    }
    this._connectionBanner.appendChild(message);

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'jp-Terminal-connectionBtn';
    if (status === 'disconnected' && this._sessionEndedOnServer) {
      button.textContent = this._trans.__('Restart Shell');
      button.addEventListener('click', () => {
        void this._restartDeadSession().catch(reason => {
          console.warn('Failed to restart terminal session.', reason);
        });
      });
    } else {
      button.textContent =
        status === 'connecting'
          ? this._trans.__('Retry Now')
          : this._trans.__('Reconnect');
      button.addEventListener('click', () => {
        void this.reconnect().catch(reason => {
          console.warn('Manual terminal reconnect failed.', reason);
        });
      });
    }
    this._connectionBanner.appendChild(button);
  }

  private _attachRecoveryListeners(): void {
    if (this._recoveryListenersAttached || typeof window === 'undefined') {
      return;
    }
    window.addEventListener('online', this._onNetworkOrVisibilityRecover);
    window.addEventListener('focus', this._onWindowFocusSync);
    document.addEventListener(
      'visibilitychange',
      this._onNetworkOrVisibilityRecover
    );
    this._recoveryListenersAttached = true;
  }

  private _detachRecoveryListeners(): void {
    if (!this._recoveryListenersAttached || typeof window === 'undefined') {
      return;
    }
    window.removeEventListener('online', this._onNetworkOrVisibilityRecover);
    window.removeEventListener('focus', this._onWindowFocusSync);
    document.removeEventListener(
      'visibilitychange',
      this._onNetworkOrVisibilityRecover
    );
    this._recoveryListenersAttached = false;
  }

  private _onWindowFocusSync = (): void => {
    if (this.isDisposed || !this.isVisible || !this._termOpened) {
      return;
    }
    this._syncSizeIfActive();
  };

  private _onNetworkOrVisibilityRecover = (): void => {
    if (this.isDisposed || document.visibilityState === 'hidden') {
      return;
    }
    if (this.isVisible && this._termOpened) {
      this._syncSizeIfActive();
    }
    if (this.session.connectionStatus !== 'disconnected') {
      return;
    }
    void this.reconnect().catch(() => {
      // Banner stays visible with manual Reconnect button.
    });
  };

  /**
   * Resize the terminal based on computed geometry.
   */
  private _resizeTerminal() {
    if (
      typeof window !== 'undefined' &&
      window.devicePixelRatio !== this._lastDevicePixelRatio
    ) {
      this._lastDevicePixelRatio = window.devicePixelRatio;
      try {
        this._term.clearTextureAtlas();
      } catch {
        // Ignore when DOM renderer is active.
      }
    }
    const mode = this._options.resizeMode ?? 'follow-active';
    const canResizeNow = this._canResizePty(this._lastSentSize === null);
    // Keep xterm.js cols locked to PTY cols while unfocused/hidden in
    // follow-active mode so incoming TUI frames are never parsed at a drifted width.
    if (
      mode === 'follow-active' &&
      this._lastSentSize !== null &&
      !canResizeNow
    ) {
      this._needsResize = true;
      return;
    }
    if (this._options.autoFit) {
      this._fitAddon.fit();
    }
    if (this._offsetWidth === -1) {
      this._offsetWidth = this.node.offsetWidth;
    }
    if (this._offsetHeight === -1) {
      this._offsetHeight = this.node.offsetHeight;
    }
    this._setSessionSize();
    this._needsResize = false;
  }

  /**
   * Whether this widget currently owns terminal keyboard focus.
   */
  private _isTerminalFocused(): boolean {
    if (typeof document === 'undefined') {
      return true;
    }
    const active = document.activeElement;
    return active instanceof Node && this.node.contains(active);
  }

  /**
   * Decide whether this terminal instance should send `set_size` (SIGWINCH)
   * to the shared server PTY without fighting other connected viewers.
   */
  private _canResizePty(allowInitialUnfocused: boolean): boolean {
    const mode = this._options.resizeMode ?? 'follow-active';
    if (mode === 'passive') {
      return false;
    }
    if (mode === 'always') {
      return true;
    }
    if (!this.isVisible) {
      return false;
    }
    if (typeof document !== 'undefined') {
      if (document.visibilityState === 'hidden') {
        return false;
      }
      if (!allowInitialUnfocused && !document.hasFocus()) {
        return false;
      }
    }
    return true;
  }

  /**
   * Sync PTY size when the user explicitly interacts with this terminal pane.
   */
  private _syncSizeIfActive(): void {
    if (this.isDisposed || !this._isReady || !this._termOpened) {
      return;
    }
    const mode = this._options.resizeMode ?? 'follow-active';
    if (mode === 'passive') {
      return;
    }
    if (this._needsResize) {
      this._resizeTerminal();
      return;
    }
    if (
      !this._lastSentSize ||
      this._lastSentSize.rows !== this._term.rows ||
      this._lastSentSize.cols !== this._term.cols
    ) {
      this._sendRawSessionSize();
    }
  }

  /**
   * Transmit the current terminal dimensions to the backend PTY.
   */
  private _sendRawSessionSize(): void {
    if (this.isDisposed || !this._term) {
      return;
    }
    const rows = this._term.rows;
    const cols = this._term.cols;
    this._lastSentSize = { rows, cols };
    this.session.send({
      type: 'set_size',
      content: [rows, cols, this._offsetHeight, this._offsetWidth]
    });
  }

  /**
   * Set the size of the terminal in the session, respecting `resizeMode` so
   * background tabs or passive viewers on different screen sizes do not fight.
   */
  private _setSessionSize(): void {
    if (this.isDisposed || !this._term) {
      return;
    }
    const allowInitial = this._lastSentSize === null;
    if (!this._canResizePty(allowInitial)) {
      return;
    }
    if (
      this._lastSentSize &&
      this._lastSentSize.rows === this._term.rows &&
      this._lastSentSize.cols === this._term.cols
    ) {
      return;
    }
    // Send immediately on the leading edge for local terminals (sidebar toggle,
    // tab switch, fullscreen) so xterm.js and PTY cols stay locked together,
    // while using trailing settle for high-RTT remote nodes to avoid SIGWINCH storms.
    const isRemote = this.session.name.startsWith('n__');
    const settleMs = isRemote ? 320 : 90;
    if (allowInitial || (!isRemote && this._resizeSendTimer === null)) {
      this._sendRawSessionSize();
      if (allowInitial) {
        return;
      }
      this._resizeSendTimer = window.setTimeout(() => {
        this._resizeSendTimer = null;
        if (this.isDisposed || !this._term) {
          return;
        }
        if (!this._canResizePty(false)) {
          return;
        }
        if (
          this._lastSentSize &&
          this._lastSentSize.rows === this._term.rows &&
          this._lastSentSize.cols === this._term.cols
        ) {
          return;
        }
        this._sendRawSessionSize();
      }, settleMs);
      return;
    }
    if (this._resizeSendTimer !== null) {
      window.clearTimeout(this._resizeSendTimer);
    }
    this._resizeSendTimer = window.setTimeout(() => {
      this._resizeSendTimer = null;
      if (this.isDisposed || !this._term) {
        return;
      }
      if (!this._canResizePty(false)) {
        return;
      }
      if (
        this._lastSentSize &&
        this._lastSentSize.rows === this._term.rows &&
        this._lastSentSize.cols === this._term.cols
      ) {
        return;
      }
      this._sendRawSessionSize();
    }, settleMs);
  }

  private _setThemeAttribute(theme: string | null | undefined) {
    if (this.isDisposed) {
      return;
    }

    this.node.setAttribute(
      'data-term-theme',
      theme ? theme.toLowerCase() : 'inherit'
    );
  }

  /**
   * Handle the `keydown` event for the widget.
   */
  private _evtKeyDown(event: KeyboardEvent): void {
    const xtermViewport = this._term.element?.querySelector(
      '.xterm-viewport'
    ) as HTMLElement | null;
    const xtermTextarea = this._term.textarea;
    const activeElement = document.activeElement as HTMLElement | null;
    const viewportFocused =
      !!activeElement &&
      !!xtermViewport &&
      (activeElement === xtermViewport ||
        xtermViewport.contains(activeElement));
    const textareaFocused = !!xtermTextarea && activeElement === xtermTextarea;

    // Prevent JupyterLab global shortcuts (Ctrl+B sidebar toggle, Ctrl+Shift+C
    // command palette, Alt+W close tab) from hijacking shell / tmux / copy-paste
    // keys while the terminal has focus.
    if (
      (textareaFocused || viewportFocused) &&
      this._options.interceptShellShortcuts !== false
    ) {
      const keyLower = event.key.toLowerCase();
      const isCtrlB =
        event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        !event.shiftKey &&
        keyLower === 'b';
      const isCtrlW =
        event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        !event.shiftKey &&
        keyLower === 'w';
      const isAltW =
        event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey &&
        keyLower === 'w';
      const isCtrlShiftCopyPaste =
        event.ctrlKey &&
        event.shiftKey &&
        !event.metaKey &&
        !event.altKey &&
        (keyLower === 'c' || keyLower === 'v');
      if (isCtrlB || isCtrlW || isAltW || isCtrlShiftCopyPaste) {
        event.stopPropagation();
      }
    }

    if (event.key === 'Escape') {
      if (!textareaFocused) {
        this._clearEscapeResetTimer();
        this._escapePressedOnce = false;
        return;
      }
      if (!this._escapePressedOnce) {
        this._escapePressedOnce = true;
        this._scheduleEscapeReset();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      this._clearEscapeResetTimer();
      this._escapePressedOnce = false;
      if (xtermTextarea) {
        // This ensures pressing Tab does not return to the textarea and avoids
        // becoming a tab trap.
        xtermTextarea.tabIndex = -1;
      }
      xtermViewport?.setAttribute('tabindex', '0');
      xtermViewport?.focus();
      return;
    }

    this._clearEscapeResetTimer();
    this._escapePressedOnce = false;

    if (viewportFocused && event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      if (xtermTextarea) {
        xtermTextarea.tabIndex = 0;
        xtermTextarea.focus();
      }
      return;
    }

    if (viewportFocused && event.key === 'Tab' && xtermTextarea) {
      xtermTextarea.tabIndex = -1;
    }

    // The viewport is not a native scroll container, so translate the
    // scrolling keys into xterm.js scroll API calls.
    if (viewportFocused) {
      let handled = true;
      switch (event.key) {
        case 'ArrowUp':
          this._term.scrollLines(-1);
          break;
        case 'ArrowDown':
          this._term.scrollLines(1);
          break;
        case 'PageUp':
          this._term.scrollPages(-1);
          break;
        case 'PageDown':
          this._term.scrollPages(1);
          break;
        case 'Home':
          this._term.scrollToTop();
          break;
        case 'End':
          this._term.scrollToBottom();
          break;
        default:
          handled = false;
      }
      if (handled) {
        event.preventDefault();
        event.stopPropagation();
      }
    }
  }

  private _scheduleEscapeReset(): void {
    this._clearEscapeResetTimer();
    this._escapeResetTimer = window.setTimeout(() => {
      this._escapePressedOnce = false;
      this._escapeHintRequested.emit();
      this._escapeResetTimer = null;
    }, ESCAPE_FOCUS_DELAY_MS);
  }

  private _clearEscapeResetTimer(): void {
    if (this._escapeResetTimer !== null) {
      window.clearTimeout(this._escapeResetTimer);
      this._escapeResetTimer = null;
    }
  }

  private _contextMenuLink: string | null = null;
  private _fitAddon: FitAddon;
  private _hoveredLink: string | null = null;
  private _searchAddon: SearchAddon;
  private _needsResize = true;
  private _offsetWidth = -1;
  private _offsetHeight = -1;
  private _options: ITerminal.IOptions;
  private _initialTitle: string | undefined;
  private _customTitle: string | null = null;
  private _shellTitle: string | null = null;
  private _isReady = false;
  private _ready = new PromiseDelegate<void>();
  private _term: Xterm;
  private _termOpened = false;
  private _trans: TranslationBundle;
  private _themeChanged = new Signal<this, void>(this);
  private _escapeHintRequested = new Signal<this, void>(this);
  private _clearAgentSilenceTimer(): void {
    if (this._agentSilenceTimer !== null) {
      window.clearTimeout(this._agentSilenceTimer);
      this._agentSilenceTimer = null;
    }
  }

  private _setAgentState(
    state: ITerminal.AgentState,
    summary: string | null,
    reason: string
  ): void {
    if (this._agentState === state && this._agentSummary === summary) {
      return;
    }
    this._agentState = state;
    this._agentSummary = summary;
    if (state === 'running') {
      if (this._agentRunningSince === 0) {
        this._agentRunningSince = Date.now();
      }
    } else if (state === 'idle' || state === 'done') {
      this._agentRunningSince = 0;
    }
    this._agentStateChanged.emit({ state, summary, reason });
  }

  private _stripAnsi(input: string): string {
    let out = '';
    let i = 0;
    while (i < input.length) {
      const code = input.charCodeAt(i);
      if (code === 27) {
        const next = input.charCodeAt(i + 1);
        if (next === 91) {
          // CSI: ESC [ ... final byte 0x40..0x7E
          i += 2;
          while (i < input.length) {
            const c = input.charCodeAt(i);
            i += 1;
            if (c >= 64 && c <= 126) {
              break;
            }
          }
          continue;
        }
        if (next === 93) {
          // OSC: ESC ] ... BEL or ST (ESC \)
          i += 2;
          while (i < input.length) {
            const c = input.charCodeAt(i);
            if (c === 7) {
              i += 1;
              break;
            }
            if (c === 27 && input.charCodeAt(i + 1) === 92) {
              i += 2;
              break;
            }
            i += 1;
          }
          continue;
        }
        i += 2;
        continue;
      }
      out += input[i];
      i += 1;
    }
    return out;
  }

  private _getViewportBottomLines(count = 16): string[] {
    if (!this._isReady || !this._term) {
      return [];
    }
    const buf = this._term.buffer.active;
    const end = Math.min(buf.length, buf.viewportY + this._term.rows);
    const start = Math.max(0, end - count);
    const lines: string[] = [];
    for (let i = start; i < end; i++) {
      const line = buf.getLine(i);
      if (line) {
        lines.push(line.translateToString(true));
      }
    }
    return lines;
  }

  private _observeBinaryStdoutForAgentState(chunk: Uint8Array): void {
    if (chunk.byteLength === 0 || this.isDisposed) {
      return;
    }
    const now = Date.now();
    if (now < this._agentSuppressUntil) {
      return;
    }
    const shouldAnalyze =
      now - this._lastAgentSampleAt >= 280 || this._agentState !== 'running';
    if (shouldAnalyze) {
      const tail =
        chunk.byteLength > 768
          ? chunk.subarray(chunk.byteLength - 768)
          : chunk;
      const sample = this._agentTextDecoder.decode(tail, { stream: false });
      this._observeStdoutForAgentState(sample);
      return;
    }
    if (
      this._agentSilenceTimer === null ||
      now - this._lastSilenceResetAt >= 400
    ) {
      this._lastSilenceResetAt = now;
      this._clearAgentSilenceTimer();
      this._agentSilenceTimer = window.setTimeout(() => {
        this._agentSilenceTimer = null;
        this._evaluateAgentSilence();
      }, 1800);
    }
  }

  private _observeStdoutForAgentState(chunk: string): void {
    if (!chunk || this.isDisposed) {
      return;
    }
    const now = Date.now();
    if (now < this._agentSuppressUntil) {
      return;
    }
    // Sample only the tail of each chunk so rapid TUI redraws (e.g. agy / Claude
    // Code streaming at 60 FPS) never block the main thread with ANSI stripping.
    const sample = chunk.length > 768 ? chunk.slice(-768) : chunk;
    const shouldAnalyze =
      now - this._lastAgentSampleAt >= 280 || this._agentState !== 'running';
    if (shouldAnalyze) {
      this._lastAgentSampleAt = now;
      const plain = this._stripAnsi(sample).replace(/\r/g, '\n');

      // Surface a one-time actionable hint if Claude Code complains about remote xclip/SSH.
      if (
        !this._shownSshClipboardTip &&
        /can't read your clipboard over ssh/i.test(plain)
      ) {
        this._shownSshClipboardTip = true;
        Notification.info(
          this._trans.__(
            'Tip: Press Cmd+V (Mac), drag & drop an image, or click the Image icon in the pane bar to upload screenshots directly over HTTP — no ssh -X or xclip needed.'
          ),
          { autoClose: 8000 }
        );
      }

      // Ignore TUI input-box redraws right after non-Enter typing so typing a
      // prompt inside agy / Claude Code / Codex does not falsely mark Running.
      const recentlyTypedWithoutSubmit =
        now - this._lastInputAt < 500 && now - this._lastSubmitAt > 800;
      const isAutonomousBurst =
        !recentlyTypedWithoutSubmit && plain.trim().length >= 3;

      if (isAutonomousBurst && this._agentState !== 'needs_attention') {
        const recentlySubmitted = now - this._lastSubmitAt < 2500;
        this._autonomousBurstCount += 1;
        if (recentlySubmitted || this._autonomousBurstCount >= 2) {
          if (this._agentRunningSince === 0) {
            this._agentRunningSince = now;
          }
          if (this._agentState !== 'running') {
            this._setAgentState('running', null, 'stdout');
          }
        }
      }
    }

    // Only reschedule silence evaluation at most every 400ms to avoid timer churn.
    if (
      this._agentSilenceTimer === null ||
      now - this._lastSilenceResetAt >= 400
    ) {
      this._lastSilenceResetAt = now;
      this._clearAgentSilenceTimer();
      this._agentSilenceTimer = window.setTimeout(() => {
        this._agentSilenceTimer = null;
        this._evaluateAgentSilence();
      }, 1800);
    }
  }

  private _handleOsc7501Data(data: string): void {
    const parsed = parseOsc7501(data);
    if (!parsed) {
      return;
    }
    if (parsed.kind === 'query') {
      try {
        this.session.send({ type: 'stdin', content: ['\x1b]7501;ok\x1b\\'] });
      } catch {
        // Ignore if session is not connected yet.
      }
      return;
    }
    const primary = this._osc7501.apply(parsed.record);
    this._programStatus = primary;
    this._programStatusChanged.emit(primary ? { ...primary } : null);
    if (primary) {
      const mappedState: ITerminal.AgentState =
        primary.state === 'blocked'
          ? 'needs_attention'
          : primary.state === 'working'
            ? 'running'
            : primary.state;
      const summary =
        primary.msg ||
        primary.title ||
        (primary.progress !== undefined ? `${primary.progress}%` : null);
      this._setAgentState(mappedState, summary, 'osc7501');
    }
  }

  private _scanHiddenBinaryOsc7501(chunk: Uint8Array): void {
    // Fast byte scan for ESC ] 7 5 0 1 ; (0x1b 0x5d 0x37 0x35 0x30 0x31 0x3b)
    // so non-OSC chunks allocate nothing.
    let found = false;
    const limit = chunk.byteLength - 7;
    for (let i = 0; i <= limit; i++) {
      if (
        chunk[i] === 0x1b &&
        chunk[i + 1] === 0x5d &&
        chunk[i + 2] === 0x37 &&
        chunk[i + 3] === 0x35 &&
        chunk[i + 4] === 0x30 &&
        chunk[i + 5] === 0x31 &&
        chunk[i + 6] === 0x3b
      ) {
        found = true;
        break;
      }
    }
    if (!found) {
      return;
    }
    const decoded = new TextDecoder('utf-8', { fatal: false }).decode(chunk);
    for (const payload of extractOsc7501Payloads(decoded)) {
      this._handleOsc7501Data(payload);
    }
  }

  private _evaluateAgentSilence(): void {
    if (this.isDisposed) {
      return;
    }
    this._autonomousBurstCount = 0;
    // Authoritative OSC 7501 non-idle status should not be downgraded by viewport heuristics.
    if (this._programStatus && this._programStatus.state !== 'idle') {
      return;
    }
    const classify = (): void => {
      if (this.isDisposed) {
        return;
      }
      const lines = this._getViewportBottomLines(16);
      const wasRunningMs =
        this._agentRunningSince > 0 ? Date.now() - this._agentRunningSince : 0;
      const verdict = classifyAgentViewport(lines, {
        wasRunningMs,
        isFocused: this._isTerminalFocused()
      });
      this._setAgentState(verdict.state, verdict.summary, verdict.reason);

      // While an Agent's viewport still displays an active thinking/working
      // indicator during a quiet LLM pause, re-check periodically until it completes.
      if (verdict.state === 'running') {
        this._clearAgentSilenceTimer();
        this._agentSilenceTimer = window.setTimeout(() => {
          this._agentSilenceTimer = null;
          this._evaluateAgentSilence();
        }, 1800);
      }
    };
    // Flush all paused bytes and wait for xterm's async parser callback so
    // viewport classification always inspects the freshest lines.
    if (this._pendingBinaryBytes > 0 || this._pendingOutput.length > 0) {
      this._flushAllPendingOutput(classify);
    } else {
      classify();
    }
  }

  private _clearWatchIdleTimer(): void {
    if (this._watchIdleTimer !== null && typeof window !== 'undefined') {
      window.clearTimeout(this._watchIdleTimer);
      this._watchIdleTimer = null;
    }
  }

  private _compileWatchMatchers(
    raw: string
  ): Array<{ label: string; regex: RegExp | null; needle: string }> {
    const out: Array<{ label: string; regex: RegExp | null; needle: string }> =
      [];
    for (const part of raw.split(/[\n,]+/)) {
      const token = part.trim();
      if (!token) {
        continue;
      }
      if (token.startsWith('/') && token.lastIndexOf('/') > 0) {
        const lastSlash = token.lastIndexOf('/');
        const pattern = token.slice(1, lastSlash);
        const rawFlags = token.slice(lastSlash + 1);
        const safeFlags = rawFlags.replace(/[^ims]/g, '') || 'i';
        try {
          out.push({
            label: token,
            regex: new RegExp(pattern, safeFlags),
            needle: ''
          });
          continue;
        } catch {
          // Invalid regex falls back to literal case-insensitive substring match.
        }
      }
      out.push({ label: token, regex: null, needle: token.toLowerCase() });
    }
    return out;
  }

  private _observeWatchBinary(chunk: Uint8Array): void {
    if (!this._watchConfig.enabled || this.isDisposed) {
      return;
    }
    const text = this._watchTextDecoder.decode(chunk, { stream: true });
    if (text) {
      this._observeWatchString(text);
    }
  }

  private _observeWatchString(chunk: string): void {
    if (!this._watchConfig.enabled || !chunk || this.isDisposed) {
      return;
    }
    const plain = this._stripAnsi(chunk).replace(/\r/g, '\n');
    if (plain.trim().length === 0) {
      return;
    }

    const searchWindow = this._watchTail.slice(-160) + plain;
    this._watchTail = (this._watchTail + plain).slice(-2048);

    if (this._watchMatchers.length > 0) {
      const now = Date.now();
      if (now - this._watchLastKeywordFireAt >= 4000) {
        const lowerWindow = searchWindow.toLowerCase();
        for (const matcher of this._watchMatchers) {
          const hit = matcher.regex
            ? matcher.regex.test(searchWindow)
            : lowerWindow.includes(matcher.needle);
          if (hit) {
            this._watchLastKeywordFireAt = now;
            this._fireWatchTrigger('keyword', matcher.label);
            return;
          }
        }
      }
    }

    if (this._watchConfig.idleSeconds > 0 && typeof window !== 'undefined') {
      this._clearWatchIdleTimer();
      this._watchIdleTimer = window.setTimeout(() => {
        this._watchIdleTimer = null;
        this._fireWatchTrigger('idle');
      }, this._watchConfig.idleSeconds * 1000);
    }
  }

  private _fireWatchTrigger(
    reason: 'idle' | 'keyword',
    matchedKeyword?: string
  ): void {
    if (this.isDisposed || !this._watchConfig.enabled) {
      return;
    }
    this._clearWatchIdleTimer();
    const snippet = this.getRecentOutput(8);
    const summary =
      reason === 'keyword' && matchedKeyword
        ? this._trans.__('Watch matched "%1"', matchedKeyword)
        : this._trans.__(
            'Watch: output quiet for %1s',
            this._watchConfig.idleSeconds
          );
    if (this._watchConfig.oneShot) {
      this._watchConfig = { ...this._watchConfig, enabled: false };
      this._watchMatchers = [];
      this._watchChanged.emit({ ...this._watchConfig });
    }
    this._watchTriggered.emit({
      reason,
      matchedKeyword,
      summary,
      snippet
    });
  }

  private async _tryMacCtrlVImageOrForward(): Promise<void> {
    if (this.isDisposed) {
      return;
    }
    try {
      if (typeof navigator.clipboard?.read === 'function') {
        const items = await navigator.clipboard.read();
        const imageBlobs: Blob[] = [];
        for (const item of items) {
          const imageType = item.types.find(type => type.startsWith('image/'));
          if (imageType) {
            imageBlobs.push(await item.getType(imageType));
          }
        }
        if (imageBlobs.length > 0) {
          await this._attachImages(imageBlobs);
          return;
        }
      }
    } catch {
      // Fall through and send raw Ctrl+V (\x16) if clipboard read was denied.
    }
    if (!this.isDisposed) {
      this._syncSizeIfActive();
      this.session.send({ type: 'stdin', content: ['\x16'] });
      this._inputSent.emit('\x16');
    }
  }

  private _inputSent = new Signal<this, string>(this);
  private _agentStateChanged = new Signal<this, ITerminal.IAgentStateChange>(
    this
  );
  private _watchChanged = new Signal<this, ITerminal.IWatchConfig>(this);
  private _watchTriggered = new Signal<this, ITerminal.IWatchTrigger>(this);
  private _watchConfig: ITerminal.IWatchConfig = {
    enabled: false,
    idleSeconds: 10,
    keywords: '',
    oneShot: true
  };
  private _watchMatchers: Array<{
    label: string;
    regex: RegExp | null;
    needle: string;
  }> = [];
  private _watchIdleTimer: number | null = null;
  private _watchTail = '';
  private _watchLastKeywordFireAt = 0;
  private _watchTextDecoder = new TextDecoder('utf-8', { fatal: false });
  private _agentState: ITerminal.AgentState = 'idle';
  private _agentSummary: string | null = null;
  private _agentRunningSince = 0;
  private _agentSuppressUntil = Date.now() + 3500;
  private _lastInputAt = 0;
  private _lastSubmitAt = 0;
  private _autonomousBurstCount = 0;
  private _lastAgentSampleAt = 0;
  private _lastSilenceResetAt = 0;
  private _agentSilenceTimer: number | null = null;
  private _titleChangeTimer: number | null = null;
  private _resizeSendTimer: number | null = null;
  private _redrawNudgeTimer: number | null = null;
  private _shownSshClipboardTip = false;
  private _imageFileInput: HTMLInputElement | null = null;
  private _escapePressedOnce = false;
  private _escapeResetTimer: number | null = null;
  private _keepAliveTimer: number | null = null;
  private _disconnectedRetryTimer: number | null = null;
  private _lastDevicePixelRatio =
    typeof window !== 'undefined' ? window.devicePixelRatio : 1;
  private _pendingOutput = '';
  private _pendingBinaryChunks: Uint8Array[] = [];
  private _pendingBinaryBytes = 0;
  private _hiddenOutputDropped = false;
  private _agentTextDecoder = new TextDecoder('utf-8', { fatal: false });
  private _outputFlushFrame: number | null = null;
  private _webglAddon: WebglAddon | null = null;
  private _webglContextLost = false;
  private _webglReleaseTimer: number | null = null;
  private _sendMobileSequence(sequence: string): void {
    if (this.isDisposed) {
      return;
    }
    this._syncSizeIfActive();
    this.session.send({
      type: 'stdin',
      content: [sequence]
    });
    this._inputSent.emit(sequence);
    this._term?.focus();
  }

  private _setMobileCtrlArmed(armed: boolean): void {
    this._mobileCtrlArmed = armed;
    if (this._mobileCtrlBtn) {
      this._mobileCtrlBtn.classList.toggle('jp-mod-active', armed);
      this._mobileCtrlBtn.setAttribute('aria-pressed', String(armed));
    }
  }

  private _syncMobileLockButton(): void {
    if (!this._mobileLockBtn) {
      return;
    }
    const isPassive = this._options.resizeMode === 'passive';
    this._mobileLockBtn.classList.toggle('jp-mod-active', isPassive);
    this._mobileLockBtn.textContent = isPassive
      ? this._trans.__('Lock')
      : this._trans.__('Fit');
    this._mobileLockBtn.title = isPassive
      ? this._trans.__(
          'Passive size lock on (won’t squash desktop PTY) — tap to Fit screen'
        )
      : this._trans.__(
          'Auto-fit PTY to phone width — tap to Lock size for desktop viewers'
        );
  }

  private _mountMobileAccessoryBar(): void {
    if (this._mobileBar || typeof document === 'undefined') {
      return;
    }
    const bar = document.createElement('div');
    bar.className = 'jp-Terminal-mobileBar';
    bar.setAttribute('role', 'toolbar');
    bar.setAttribute('aria-label', this._trans.__('Mobile Terminal Keys'));

    const makeKeyBtn = (
      label: string,
      title: string,
      onPress: () => void,
      extraClass?: string
    ): HTMLButtonElement => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = extraClass
        ? `jp-Terminal-mobileKey ${extraClass}`
        : 'jp-Terminal-mobileKey';
      btn.textContent = label;
      btn.title = title;
      btn.setAttribute('aria-label', title);
      // Prevent focus theft so iOS/Android soft keyboards stay open.
      btn.addEventListener('mousedown', event => {
        event.preventDefault();
      });
      btn.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        onPress();
      });
      return btn;
    };

    bar.appendChild(
      makeKeyBtn('Esc', this._trans.__('Send Escape'), () =>
        this._sendMobileSequence('\x1b')
      )
    );
    bar.appendChild(
      makeKeyBtn('Tab', this._trans.__('Send Tab'), () =>
        this._sendMobileSequence('\t')
      )
    );

    const ctrlBtn = makeKeyBtn(
      'Ctrl',
      this._trans.__('Toggle Ctrl modifier for next key'),
      () => {
        this._setMobileCtrlArmed(!this._mobileCtrlArmed);
        this._term?.focus();
      }
    );
    ctrlBtn.setAttribute('aria-pressed', 'false');
    this._mobileCtrlBtn = ctrlBtn;
    bar.appendChild(ctrlBtn);

    bar.appendChild(
      makeKeyBtn(
        '^C',
        this._trans.__('Interrupt (Ctrl+C)'),
        () => this._sendMobileSequence('\x03'),
        'jp-mod-danger'
      )
    );
    bar.appendChild(
      makeKeyBtn('↑', this._trans.__('Up Arrow'), () =>
        this._sendMobileSequence('\x1b[A')
      )
    );
    bar.appendChild(
      makeKeyBtn('↓', this._trans.__('Down Arrow'), () =>
        this._sendMobileSequence('\x1b[B')
      )
    );
    bar.appendChild(
      makeKeyBtn('←', this._trans.__('Left Arrow'), () =>
        this._sendMobileSequence('\x1b[D')
      )
    );
    bar.appendChild(
      makeKeyBtn('→', this._trans.__('Right Arrow'), () =>
        this._sendMobileSequence('\x1b[C')
      )
    );
    bar.appendChild(
      makeKeyBtn('/', this._trans.__('Slash (/)'), () =>
        this._sendMobileSequence('/')
      )
    );
    bar.appendChild(
      makeKeyBtn('-', this._trans.__('Dash (-)'), () =>
        this._sendMobileSequence('-')
      )
    );
    bar.appendChild(
      makeKeyBtn('|', this._trans.__('Pipe (|)'), () =>
        this._sendMobileSequence('|')
      )
    );

    bar.appendChild(
      makeKeyBtn(
        this._trans.__('Img'),
        this._trans.__('Upload photo/screenshot to terminal'),
        () => {
          this.pickAndAttachImages();
        },
        'jp-mod-accent'
      )
    );

    bar.appendChild(
      makeKeyBtn('A-', this._trans.__('Decrease font size'), () => {
        const next = Math.max(10, (this._options.fontSize ?? 13) - 1);
        this.setOption('fontSize', next);
      })
    );
    bar.appendChild(
      makeKeyBtn('A+', this._trans.__('Increase font size'), () => {
        const next = Math.min(20, (this._options.fontSize ?? 13) + 1);
        this.setOption('fontSize', next);
      })
    );

    const lockBtn = makeKeyBtn(
      this._trans.__('Fit'),
      this._trans.__('Toggle PTY resize lock'),
      () => {
        const nextMode =
          this._options.resizeMode === 'passive' ? 'follow-active' : 'passive';
        this.setOption('resizeMode', nextMode);
        this._syncMobileLockButton();
        if (nextMode !== 'passive') {
          this._needsResize = true;
          this._resizeTerminal();
        }
      }
    );
    this._mobileLockBtn = lockBtn;
    this._syncMobileLockButton();
    bar.appendChild(lockBtn);

    this.node.appendChild(bar);
    this._mobileBar = bar;
  }

  private _attachMobileViewportListener(): void {
    if (
      typeof window === 'undefined' ||
      !window.visualViewport ||
      this._mobileViewportListener
    ) {
      return;
    }
    const vv = window.visualViewport;
    const onViewportChange = (): void => {
      if (this.isDisposed) {
        return;
      }
      const inset = Math.max(
        0,
        Math.round(window.innerHeight - vv.height - vv.offsetTop)
      );
      const effectiveInset = inset > 80 ? inset : 0;
      this.node.style.setProperty(
        '--jp-mobile-kb-offset',
        `${effectiveInset}px`
      );
      if (this._isReady && this.isVisible) {
        this._needsResize = true;
        this.update();
        if (effectiveInset > 0) {
          this._term?.scrollToBottom();
        }
      }
    };
    this._mobileViewportListener = onViewportChange;
    vv.addEventListener('resize', onViewportChange);
    vv.addEventListener('scroll', onViewportChange);
  }

  private _detachMobileViewportListener(): void {
    if (
      typeof window !== 'undefined' &&
      window.visualViewport &&
      this._mobileViewportListener
    ) {
      window.visualViewport.removeEventListener(
        'resize',
        this._mobileViewportListener
      );
      window.visualViewport.removeEventListener(
        'scroll',
        this._mobileViewportListener
      );
      this._mobileViewportListener = null;
    }
    this.node.style.removeProperty('--jp-mobile-kb-offset');
  }

  private _osc7501 = new Osc7501Tracker();
  private _programStatus: ITerminal.IProgramStatus | null = null;
  private _programStatusChanged = new Signal<
    this,
    ITerminal.IProgramStatus | null
  >(this);
  private _portPreviewRequested = new Signal<
    this,
    ITerminal.IPortPreviewRequest
  >(this);
  private _connectionBanner: HTMLElement | null = null;
  private _connectionBannerTimer: number | null = null;
  private _sessionEndedOnServer = false;
  private _dropOverlay: HTMLElement | null = null;
  private _dragDepth = 0;
  private _imageToast: HTMLElement | null = null;
  private _imageToastTimer: number | null = null;
  private _imageToastObjectUrl: string | null = null;
  private _mobileBar: HTMLElement | null = null;
  private _mobileCtrlBtn: HTMLButtonElement | null = null;
  private _mobileLockBtn: HTMLButtonElement | null = null;
  private _mobileCtrlArmed = false;
  private _mobileViewportListener: (() => void) | null = null;
  private _recoveryListenersAttached = false;
  private _lastSentSize: { rows: number; cols: number } | null = null;
  private _terminalId: number;
  private _escapeInstructionsId: string;

  /**
   * Handle the DOM events for the widget.
   *
   * @param event -The DOM event sent to the widget.
   *
   * #### Notes
   * This method implements the DOM `EventListener` interface and is
   * called in response to events on the terminal widget's node. It should
   * not be called directly by user code.
   */
  handleEvent(event: Event): void {
    switch (event.type) {
      case 'keydown':
        this._evtKeyDown(event as KeyboardEvent);
        break;
      case 'paste':
        this._evtPaste(event as ClipboardEvent);
        break;
      case 'dragenter':
        this._evtDragEnter(event as DragEvent);
        break;
      case 'dragover':
        this._evtDragOver(event as DragEvent);
        break;
      case 'dragleave':
        this._evtDragLeave(event as DragEvent);
        break;
      case 'drop':
        this._evtDrop(event as DragEvent);
        break;
      case 'contextmenu':
        // Capture the hovered link when the context menu is being opened,
        // as the pointer leaves the link once the menu is displayed.
        this._contextMenuLink = this._hoveredLink;
        break;
      default:
        break;
    }
  }
}

/**
 * A namespace for terminal widget options.
 */
export namespace Terminal {
  export interface IOptions extends Partial<ITerminal.IOptions> {
    /**
     * The restored title to use until the terminal sends a new title.
     */
    initialTitle?: string;

    /**
     * Optional user-defined custom title that is not overwritten by shell title updates.
     */
    customTitle?: string;
  }
}

/**
 * A namespace for private data.
 */
namespace Private {
  /**
   * An incrementing counter for ids.
   */
  export let id = 0;

  /**
   * The light terminal theme.
   */
  export const lightTheme: ITerminal.IThemeObject = {
    foreground: '#000',
    background: '#fff',
    cursor: '#616161', // md-grey-700
    cursorAccent: '#F5F5F5', // md-grey-100
    selectionBackground: 'rgba(97, 97, 97, 0.3)', // md-grey-700
    selectionInactiveBackground: 'rgba(189, 189, 189, 0.3)', // md-grey-400
    activeMatchBackground: '#ffee58' // md-yellow-400
  };

  /**
   * The dark terminal theme.
   */
  export const darkTheme: ITerminal.IThemeObject = {
    foreground: '#fff',
    background: '#000',
    cursor: '#fff',
    cursorAccent: '#000',
    selectionBackground: 'rgba(255, 255, 255, 0.3)',
    selectionInactiveBackground: 'rgba(238, 238, 238, 0.3)', // md-grey-200
    activeMatchBackground: '#F57F17' // md-yellow-900
  };

  /**
   * The current theme.
   */
  export const inheritTheme = (): ITerminal.IThemeObject => {
    const bodyStyle = getComputedStyle(document.body);
    const rawBg = bodyStyle.getPropertyValue('--jp-layout-color0').trim();
    const rawFg = bodyStyle.getPropertyValue('--jp-ui-font-color0').trim();
    const background = rawBg || '#090b0f';
    const darkBg = isDark(background);
    const fallbackFg = darkBg ? '#e4e6f0' : '#1a1b23';
    const foreground =
      rawFg && rawFg.toLowerCase() !== background.toLowerCase()
        ? rawFg
        : fallbackFg;
    const rawCursor = bodyStyle.getPropertyValue('--jp-ui-font-color1').trim();
    const cursor = rawCursor || foreground;

    let activeMatchBackground = '#ffee58'; // md-yellow-400 for light mode background
    if (darkBg) {
      activeMatchBackground = '#F57F17'; // md-yellow-900 for dark mode background
    }

    const ansiDark = {
      black: '#1a1d29',
      red: '#ff8a80',
      green: '#7dd8a4',
      yellow: '#ffd08a',
      blue: '#8ab4f8',
      magenta: '#d8bbf8',
      cyan: '#79d8cc',
      white: '#d4d8e8',
      brightBlack: '#6b7391',
      brightRed: '#ffb4ab',
      brightGreen: '#a5e9c0',
      brightYellow: '#ffe0b2',
      brightBlue: '#b1c5ff',
      brightMagenta: '#efdbff',
      brightCyan: '#a2ebe1',
      brightWhite: '#f3f5fc'
    };

    const ansiLight = {
      black: '#1a1b23',
      red: '#ba1a1a',
      green: '#1b7f4b',
      yellow: '#9e5c00',
      blue: '#2948a8',
      magenta: '#7b4ca8',
      cyan: '#006684',
      white: '#525566',
      brightBlack: '#757787',
      brightRed: '#d32f2f',
      brightGreen: '#2b8a57',
      brightYellow: '#b86e00',
      brightBlue: '#4355b9',
      brightMagenta: '#9462c2',
      brightCyan: '#00796b',
      brightWhite: '#11131a'
    };

    return {
      ...(darkBg ? ansiDark : ansiLight),
      foreground,
      background,
      cursor,
      cursorAccent:
        bodyStyle.getPropertyValue('--jp-ui-inverse-font-color0').trim() ||
        background,
      selectionBackground:
        bodyStyle.getPropertyValue('--jp-layout-color3').trim() ||
        (darkBg ? 'rgba(177, 197, 255, 0.28)' : 'rgba(67, 85, 185, 0.24)'),
      selectionInactiveBackground:
        bodyStyle.getPropertyValue('--jp-layout-color2').trim() ||
        (darkBg ? 'rgba(177, 197, 255, 0.16)' : 'rgba(67, 85, 185, 0.14)'),
      activeMatchBackground
    };
  };

  export function getXTermTheme(
    theme: ITerminal.Theme
  ): ITerminal.IThemeObject {
    switch (theme) {
      case 'light':
        return lightTheme;
      case 'dark':
        return darkTheme;
      case 'inherit':
      default:
        return inheritTheme();
    }
  }

  /**
   * Whether a CSS color is dark.
   *
   * A color that the browser rejects counts as light.
   */
  function isDark(color: string): boolean {
    // Drop this fallback and `parseColor()` once LTS versions of browsers
    // support `contrast-color()`.
    if (!CSS.supports('color', 'contrast-color(white)')) {
      return isDarkByLuma(color);
    }
    const probe = document.createElement('div');
    probe.style.color = `contrast-color(${color})`;
    if (!probe.style.color) {
      return false;
    }
    document.body.appendChild(probe);
    // `contrast-color()` gives white for a dark color.
    const dark = getComputedStyle(probe).color === 'rgb(255, 255, 255)';
    probe.remove();
    return dark;
  }

  /**
   * Whether a CSS color is dark, by its Rec. 709 luma.
   *
   * A color that `parseColor()` rejects counts as light.
   */
  function isDarkByLuma(color: string): boolean {
    const rgba = parseColor(color);
    if (!rgba) {
      return false;
    }
    const { red, green, blue } = rgba;
    return (red * 2126 + green * 7152 + blue * 722) / 10000 < 128;
  }

  /**
   * A color as red, green, blue and alpha channels.
   */
  interface IRGBA {
    /**
     * The red channel, from 0 to 255.
     */
    red: number;

    /**
     * The green channel, from 0 to 255.
     */
    green: number;

    /**
     * The blue channel, from 0 to 255.
     */
    blue: number;

    /**
     * The alpha channel, from 0 (transparent) to 1 (opaque).
     */
    alpha: number;
  }

  /**
   * Parse a CSS color with the browser.
   *
   * Keep in sync with `parseColor()` in `@jupyterlab/terminal-extension`.
   *
   * @param color - The CSS color, such as the value of a theme variable.
   * @returns The color in sRGB, or `null` when the browser does not accept it.
   */
  function parseColor(color: string): IRGBA | null {
    const context = document.createElement('canvas').getContext('2d');
    if (!context) {
      return null;
    }
    // A canvas keeps its previous fill style when given an invalid color.
    context.fillStyle = '#000000';
    context.fillStyle = color;
    let parsed = context.fillStyle;
    context.fillStyle = '#ffffff';
    context.fillStyle = color;
    if (typeof parsed !== 'string' || context.fillStyle !== parsed) {
      return null;
    }
    // Chromium and WebKit read back colors such as `oklch()` in their own
    // syntax, and a mix in sRGB as `color(srgb r g b / a)`.
    if (!parsed.startsWith('#') && !parsed.startsWith('rgba(')) {
      context.fillStyle = `color-mix(in srgb, ${parsed}, ${parsed})`;
      parsed = context.fillStyle as string;
    }
    // Opaque colors read back as `#rrggbb`, others as `rgba(r, g, b, a)`.
    if (parsed.startsWith('#')) {
      const value = parseInt(parsed.slice(1), 16);
      return {
        red: (value >> 16) & 255,
        green: (value >> 8) & 255,
        blue: value & 255,
        alpha: 1
      };
    }
    if (parsed.startsWith('rgba(')) {
      const channels = parsed.slice('rgba('.length, -1).split(',');
      const [red, green, blue, alpha] = channels.map(Number);
      return { red, green, blue, alpha };
    }
    if (!parsed.startsWith('color(srgb ')) {
      return null;
    }
    // Channels go from 0 to 1 and can be outside the sRGB gamut; `none` is 0.
    const toByte = (channel: string) =>
      Math.round(Math.min(Math.max(Number(channel) || 0, 0), 1) * 255);
    const [channels, alpha = '1'] = parsed
      .slice('color(srgb '.length, -1)
      .split(' / ');
    const [red, green, blue] = channels.split(' ').map(toByte);
    return { red, green, blue, alpha: Number(alpha) || 0 };
  }
}

/**
 * Utility functions for creating a Terminal widget
 */
namespace Private {
  export const MAX_ACTIVE_WEBGL_CONTEXTS = 6;
  export const activeWebglOwners = new Set<Terminal>();
  let Xterm_: typeof Xterm;
  let FitAddon_: typeof FitAddon;
  let WeblinksAddon_: typeof WebLinksAddon;
  let SearchAddon_: typeof SearchAddon;
  let Unicode11Addon_: typeof Unicode11Addon;
  let WebglAddon_: typeof WebglAddon | undefined;
  let initPromise: Promise<void> | undefined;

  /**
   * Detect if the browser supports WebGL2 or not, which the xterm.js
   * WebGL addon requires.
   *
   * Reference: https://developer.mozilla.org/en-US/docs/Web/API/WebGL_API/By_example/Detect_WebGL
   */
  function hasWebGL2Context(): boolean {
    // Create canvas element. The canvas is not added to the
    // document itself, so it is never displayed in the
    // browser window.
    const canvas = document.createElement('canvas');

    // Get WebGL2RenderingContext from canvas element.
    const gl = canvas.getContext('webgl2');

    // Report the result.
    try {
      return gl instanceof WebGL2RenderingContext;
    } catch (error) {
      return false;
    }
  }

  /**
   * Load the xterm.js modules, at most once.
   */
  async function initialize(): Promise<void> {
    const [xterm_, fitAddon_, weblinksAddon_, searchAddon_, unicode11Addon_] =
      await Promise.all([
        import('@xterm/xterm'),
        import('@xterm/addon-fit'),
        import('@xterm/addon-web-links'),
        import('@xterm/addon-search'),
        import('@xterm/addon-unicode11')
      ]);
    Xterm_ = xterm_.Terminal;
    FitAddon_ = fitAddon_.FitAddon;
    WeblinksAddon_ = weblinksAddon_.WebLinksAddon;
    SearchAddon_ = searchAddon_.SearchAddon;
    Unicode11Addon_ = unicode11Addon_.Unicode11Addon;
    if (hasWebGL2Context()) {
      try {
        const webglAddon_ = await import('@xterm/addon-webgl');
        WebglAddon_ = webglAddon_.WebglAddon;
      } catch (error) {
        console.warn(
          'Failed to load the WebGL renderer, falling back to the DOM renderer.',
          error
        );
      }
    }
  }

  /**
   * Prefer the crisp DOM renderer in Firefox where WebGL2 glyph atlases are
   * prone to fractional-DPI blurriness.
   */
  export function preferDomRenderer(): boolean {
    if (typeof navigator === 'undefined') {
      return false;
    }
    return /firefox/i.test(navigator.userAgent);
  }

  /**
   * Create a new WebGL renderer addon instance if available.
   */
  export function createWebglRenderer(): WebglAddon | null {
    if (!WebglAddon_) {
      return null;
    }
    try {
      return new WebglAddon_();
    } catch (error) {
      console.warn(
        'Failed to create the WebGL renderer, falling back to the DOM renderer.',
        error
      );
      return null;
    }
  }

  /**
   * Copy text to clipboard using the Async Clipboard API with a safe DOM fallback.
   */
  export async function copyToClipboard(text: string): Promise<void> {
    if (!text) {
      return;
    }
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return;
      }
    } catch {
      // Fall through to temporary textarea copy.
    }
    try {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      textarea.remove();
    } catch {
      // Ignore clipboard failure in restricted contexts.
    }
  }

  /**
   * Create a xterm.js terminal asynchronously.
   *
   * @param options - The xterm.js terminal options.
   *
   * @param onLinkHover - A callback invoked with the URI of the link under
   * the pointer, or `null` when the pointer leaves the link.
   */
  export async function createTerminal(
    options: ITerminalOptions & ITerminalInitOnlyOptions,
    onLinkHover: (link: string | null) => void
  ): Promise<[Xterm, FitAddon, SearchAddon]> {
    if (!initPromise) {
      initPromise = initialize();
      // Allow a later terminal to retry if the modules failed to load, for
      // example because of a transient network failure.
      initPromise.catch(() => {
        initPromise = undefined;
      });
    }
    await initPromise;

    const term = new Xterm_(options);
    const fitAddon = new FitAddon_();
    term.loadAddon(fitAddon);
    const searchAddon = new SearchAddon_();
    term.loadAddon(
      new WeblinksAddon_(undefined, {
        hover: (event: MouseEvent, uri: string) => {
          onLinkHover(uri);
        },
        leave: () => {
          onLinkHover(null);
        }
      })
    );
    term.loadAddon(searchAddon);
    term.loadAddon(new Unicode11Addon_());
    term.unicode.activeVersion = '11';
    return [term, fitAddon, searchAddon];
  }

  const ALLOWED_IMAGE_MIME_TYPES = new Set([
    'image/png',
    'image/jpeg',
    'image/jpg',
    'image/webp',
    'image/gif',
    'image/bmp',
    'image/tiff',
    'image/svg+xml'
  ]);

  const IMAGE_EXT_MIME_MAP: Record<string, string> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
    bmp: 'image/bmp',
    tif: 'image/tiff',
    tiff: 'image/tiff',
    svg: 'image/svg+xml'
  };

  export function isSupportedImageMime(mimeType: string): boolean {
    const normalized = mimeType.split(';', 1)[0].trim().toLowerCase();
    return ALLOWED_IMAGE_MIME_TYPES.has(normalized);
  }

  export function resolveImageMimeType(blob: Blob): string {
    const normalized = (blob.type || '').split(';', 1)[0].trim().toLowerCase();
    if (ALLOWED_IMAGE_MIME_TYPES.has(normalized)) {
      return normalized;
    }
    if ('name' in blob && typeof (blob as File).name === 'string') {
      const ext = (blob as File).name.split('.').pop()?.toLowerCase() ?? '';
      if (ext in IMAGE_EXT_MIME_MAP) {
        return IMAGE_EXT_MIME_MAP[ext];
      }
    }
    return 'image/png';
  }

  export function extractImagesFromClipboard(
    clipboardData: DataTransfer
  ): Blob[] {
    const blobs: Blob[] = [];
    if (clipboardData.items && clipboardData.items.length > 0) {
      for (let i = 0; i < clipboardData.items.length; i++) {
        const item = clipboardData.items[i];
        if (item.kind === 'file' && isSupportedImageMime(item.type)) {
          const file = item.getAsFile();
          if (file) {
            blobs.push(file);
          }
        }
      }
    }
    if (
      blobs.length === 0 &&
      clipboardData.files &&
      clipboardData.files.length > 0
    ) {
      return extractImagesFromFileList(clipboardData.files);
    }
    return blobs;
  }

  export function extractImagesFromFileList(files: FileList): File[] {
    const images: File[] = [];
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      if (!file) {
        continue;
      }
      if (isSupportedImageMime(file.type)) {
        images.push(file);
        continue;
      }
      const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
      if (ext in IMAGE_EXT_MIME_MAP) {
        images.push(file);
      }
    }
    return images;
  }

  export function hasFileDragData(dataTransfer: DataTransfer | null): boolean {
    if (!dataTransfer) {
      return false;
    }
    return Array.from(dataTransfer.types ?? []).includes('Files');
  }

  /**
   * Quote a filesystem path only when it contains whitespace or shell
   * metacharacters so agent CLIs like Claude Code can parse clean paths directly.
   */
  export function quoteShellPath(filePath: string): string {
    if (/^[\w./:@%+=,-]+$/.test(filePath)) {
      return filePath;
    }
    return `'${filePath.replace(/'/g, "'\\''")}'`;
  }

  export function formatByteSize(bytes: number): string {
    if (bytes < 1024) {
      return `${bytes} B`;
    }
    if (bytes < 1024 * 1024) {
      return `${Math.round(bytes / 1024)} KB`;
    }
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  /**
   * The URI schemes that an activated link is allowed to open.
   *
   * Non-HTTP OSC 8 hyperlinks are already discarded by xterm.js (see the
   * `allowNonHttpProtocols` option of its link handler API), and
   * automatically detected web links are matched with an `https?://`
   * pattern, so this list is a second line of defense, as recommended by
   * the xterm.js documentation.
   */
  const ALLOWED_LINK_SCHEMES = ['http:', 'https:'];

  /**
   * Open a link that was activated in the terminal.
   *
   * Like the default OSC 8 hyperlink activation behavior of xterm.js, the
   * user is asked to confirm before navigating: the target URI of an
   * escape-sequence hyperlink can be unrelated to the displayed text. The
   * target is also required to use one of the allowed URI schemes, as a
   * second line of defense against unsafe navigation targets such as
   * `javascript:` links.
   */
  export async function activateLink(
    trans: TranslationBundle,
    uri: string
  ): Promise<void> {
    let scheme: string;
    try {
      scheme = new URL(uri).protocol;
    } catch {
      console.warn(`Not opening a link with an invalid URI: ${uri}`);
      return;
    }
    if (!ALLOWED_LINK_SCHEMES.includes(scheme)) {
      console.warn(`Not opening a link with a disallowed scheme: ${uri}`);
      return;
    }
    const { button } = await showDialog({
      title: trans.__('Open Link?'),
      body: trans.__(
        'Do you want to navigate to %1? This link could potentially be dangerous.',
        uri
      ),
      buttons: [
        Dialog.cancelButton(),
        Dialog.warnButton({ label: trans.__('Open') })
      ]
    });
    if (!button.accept) {
      return;
    }
    const newWindow = window.open();
    if (newWindow) {
      try {
        newWindow.opener = null;
      } catch {
        // no-op, Electron can throw
      }
      newWindow.location.href = uri;
    } else {
      Notification.error(
        trans.__(
          'Failed to open the link: the popup was blocked by the browser.'
        ),
        { autoClose: 5000 }
      );
    }
  }
}
