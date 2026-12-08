// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { classifyAgentViewport } from '@jupyterlab/terminal';

describe('classifyAgentViewport', () => {
  it('should classify idle Claude Code, Codex, and agy screens as idle', () => {
    expect(
      classifyAgentViewport(
        ['╭──────────────────────────╮', '│ ❯                        │', '╰──────────────────────────╯', '? for shortcuts · shift+tab to cycle'],
        { wasRunningMs: 0, isFocused: true }
      ).state
    ).toBe('idle');

    expect(
      classifyAgentViewport(
        ['› Explain this codebase', '100% context left · ? for shortcuts'],
        { wasRunningMs: 0, isFocused: false }
      ).state
    ).toBe('idle');

    expect(
      classifyAgentViewport(
        ['Antigravity CLI', '❯ Ask anything... (/help for commands)'],
        { wasRunningMs: 0, isFocused: false }
      ).state
    ).toBe('idle');
  });

  it('should keep running during agy, Claude Code, and Codex thinking/working indicators', () => {
    expect(
      classifyAgentViewport(
        ['✳ Thinking… (esc to interrupt · 12s)'],
        { wasRunningMs: 4000, isFocused: false }
      ).state
    ).toBe('running');

    expect(
      classifyAgentViewport(
        ['⠋ Working (8s • esc to interrupt)'],
        { wasRunningMs: 8000, isFocused: false }
      ).state
    ).toBe('running');

    expect(
      classifyAgentViewport(
        ['⠹ Calling tool run_command — Esc to cancel'],
        { wasRunningMs: 3000, isFocused: true }
      ).state
    ).toBe('running');
  });

  it('should detect approval prompts for Claude Code, Codex, and agy', () => {
    expect(
      classifyAgentViewport(
        [
          'Bash command: npm test',
          'Do you want to proceed?',
          '1. Yes',
          '2. Yes, allow for this session',
          '3. No (esc)'
        ],
        { wasRunningMs: 5000, isFocused: false }
      ).state
    ).toBe('needs_attention');

    expect(
      classifyAgentViewport(
        [
          'Would you like to run the following command?',
          'pytest -q',
          'Press enter to confirm or esc to cancel'
        ],
        { wasRunningMs: 5000, isFocused: false }
      ).state
    ).toBe('needs_attention');

    expect(
      classifyAgentViewport(
        [
          'Run command: rm -rf build',
          'Enter: Approve · Esc: Reject'
        ],
        { wasRunningMs: 4000, isFocused: false }
      ).state
    ).toBe('needs_attention');
  });

  it('should not false-trigger needs_attention on conversation prose mentioning approve or error', () => {
    expect(
      classifyAgentViewport(
        [
          'I updated the error handler so users can approve pull requests faster.',
          '❯ Ask anything... (/help for commands)'
        ],
        { wasRunningMs: 0, isFocused: true }
      ).state
    ).toBe('idle');
  });

  it('should mark completed background turns as done and focused turns as idle', () => {
    expect(
      classifyAgentViewport(
        ['All 38 tests passed.', '❯ Ask anything...'],
        { wasRunningMs: 6000, isFocused: false }
      ).state
    ).toBe('done');

    expect(
      classifyAgentViewport(
        ['All 38 tests passed.', '❯ Ask anything...'],
        { wasRunningMs: 6000, isFocused: true }
      ).state
    ).toBe('idle');
  });
});
