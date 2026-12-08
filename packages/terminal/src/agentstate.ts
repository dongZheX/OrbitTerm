// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import type { ITerminal } from './tokens';

export interface IViewportClassification {
  state: ITerminal.AgentState;
  summary: string | null;
  reason: string;
}

/**
 * Inspect the rendered bottom lines of an xterm viewport to accurately classify
 * interactive Agent CLIs (`agy`, `claude`, `codex`, `gemini`) and shell tasks.
 *
 * Operates on rendered viewport rows (not raw concatenated stdout) so cursor
 * movements, TUI box borders, and prose in earlier conversation history do not
 * cause false positives.
 */
export function classifyAgentViewport(
  lines: string[],
  options: {
    wasRunningMs: number;
    isFocused: boolean;
  }
): IViewportClassification {
  const nonEmpty = lines.map(ln => ln.trim()).filter(ln => ln.length > 0);
  if (nonEmpty.length === 0) {
    return { state: 'idle', summary: null, reason: 'empty' };
  }

  // Only examine the active bottom zone of the terminal where prompts,
  // spinners, approval dialogs, and status bars are rendered.
  const bottom10 = nonEmpty.slice(-10);
  const bottom6 = nonEmpty.slice(-6);
  const bottom10Text = bottom10.join('\n');
  const bottom6Text = bottom6.join('\n');
  const lastLine = bottom6[bottom6.length - 1] ?? '';

  // 1. Approval / Permission / Interactive Choice dialogs (Claude Code, Codex, agy)
  const hasClaudeApproval =
    /do you want to (?:proceed|run|edit|create|make this edit|use|execute)/i.test(
      bottom10Text
    ) ||
    /allow once|always allow|allow for this session|yes, allow/i.test(
      bottom10Text
    );

  const hasCodexApproval =
    /would you like to run the following|approve and run|allow command|yes, proceed|press enter to confirm/i.test(
      bottom10Text
    );

  const hasAgyOrGenericApproval =
    (/\b(?:approve|allow|accept)\b/i.test(bottom10Text) &&
      /\b(?:deny|reject|decline|cancel)\b/i.test(bottom10Text) &&
      /esc|enter|\[y\/n\]|\(y\/n\)|1\.|2\.|↑|↓|tab/i.test(bottom10Text)) ||
    /use ↑\/↓ to navigate|select an option|waiting for (?:user |your )?(?:approval|confirmation|input)/i.test(
      bottom10Text
    ) ||
    /(?:\[y\/n\]|\(y\/n\)|\[yes\/no\])(?:\s*:)?\s*$/i.test(lastLine);

  if (hasClaudeApproval || hasCodexApproval || hasAgyOrGenericApproval) {
    const promptLine =
      bottom10.find(ln =>
        /\?$|do you want|would you like|approve|allow|confirm|select/i.test(ln)
      ) ?? lastLine;
    return {
      state: 'needs_attention',
      summary: promptLine.slice(0, 64) || 'Waiting for approval',
      reason: 'approval-ui'
    };
  }

  // 2. Active Thinking / Streaming / Tool Execution (Claude Code, Codex, agy)
  const hasWorkingIndicator =
    /esc to (?:interrupt|cancel|stop)|ctrl\+c to (?:interrupt|cancel|stop)/i.test(
      bottom6Text
    ) ||
    /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏◐◓◑◒]/.test(bottom6Text) ||
    /(?:^|\s)(?:thinking|working|generating|planning|executing|running command|applying patch|calling tool)(?:\s*[.(…·]|$)/i.test(
      bottom6Text
    ) ||
    /[✳✶✻✽✢]\s*[A-Za-z]+ing[….]/.test(bottom6Text);

  if (hasWorkingIndicator) {
    return {
      state: 'running',
      summary: null,
      reason: 'active-indicator'
    };
  }

  // 3. Explicit fatal / API error banners on the bottom lines (unfocused only)
  const hasFatalError =
    /^api error:|rate limit exceeded|401 unauthorized|500 internal server error|traceback \(most recent call last\):|command not found|exited with code [1-9]/i.test(
      bottom6Text
    );
  const looksLikeHealthyAgentPrompt =
    /\? for shortcuts|shift\+tab|ask anything|type a message|send a message|context left|\/help/i.test(
      bottom6Text
    );
  if (
    hasFatalError &&
    !looksLikeHealthyAgentPrompt &&
    options.wasRunningMs >= 600 &&
    !options.isFocused
  ) {
    return {
      state: 'error',
      summary: lastLine.slice(0, 64) || 'Error',
      reason: 'error-banner'
    };
  }

  // 4. Finished turn returned to idle prompt (Claude Code, Codex, agy, or shell)
  const looksLikeShellOrAgentPrompt =
    looksLikeHealthyAgentPrompt ||
    /^[❯›>$#%]\s*/.test(lastLine) ||
    /[$#❯➜»›>]\s*$/.test(lastLine);

  if (looksLikeShellOrAgentPrompt && options.wasRunningMs >= 2200) {
    return {
      state: options.isFocused ? 'idle' : 'done',
      summary: options.isFocused ? null : 'Finished',
      reason: 'turn-complete'
    };
  }

  // If quiet with no working indicator, settle back to idle instead of sticking on running.
  return {
    state: options.wasRunningMs >= 2500 && !options.isFocused ? 'done' : 'idle',
    summary:
      options.wasRunningMs >= 2500 && !options.isFocused ? 'Finished' : null,
    reason: 'quiet-idle'
  };
}
