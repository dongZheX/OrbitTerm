// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import React from 'react';

export type ProgramIconKind =
  | 'claude'
  | 'agy'
  | 'codex'
  | 'gemini'
  | 'docker'
  | 'k8s'
  | 'git'
  | 'python'
  | 'node'
  | 'vim'
  | 'shell';

export function resolveProgramIconKind(opts: {
  app?: string | null;
  agentKind?: string | null;
  foregroundProcess?: string | null;
  title?: string | null;
}): ProgramIconKind {
  const hay = [opts.app, opts.agentKind, opts.foregroundProcess, opts.title]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  if (hay.includes('claude')) {
    return 'claude';
  }
  if (hay.includes('agy') || hay.includes('antigravity')) {
    return 'agy';
  }
  if (hay.includes('codex') || hay.includes('openai')) {
    return 'codex';
  }
  if (hay.includes('gemini')) {
    return 'gemini';
  }
  if (hay.includes('docker') || hay.includes('podman')) {
    return 'docker';
  }
  if (hay.includes('kubectl') || hay.includes('k9s') || hay.includes('k8s')) {
    return 'k8s';
  }
  if (hay.includes('lazygit') || hay.includes('git')) {
    return 'git';
  }
  if (
    hay.includes('python') ||
    hay.includes('pytest') ||
    hay.includes('torch') ||
    hay.includes('train') ||
    hay.includes('uv')
  ) {
    return 'python';
  }
  if (
    hay.includes('vite') ||
    hay.includes('node') ||
    hay.includes('pnpm') ||
    hay.includes('npm') ||
    hay.includes('bun') ||
    hay.includes('next') ||
    hay.includes('turbo')
  ) {
    return 'node';
  }
  if (hay.includes('nvim') || hay.includes('neovim') || hay.includes('vim')) {
    return 'vim';
  }
  return 'shell';
}

export function formatElapsedShort(
  sinceMs: number | undefined | null,
  nowMs: number = Date.now()
): string {
  if (sinceMs == null || Number.isNaN(sinceMs) || sinceMs <= 0) {
    return '';
  }
  const diffSec = Math.max(0, Math.floor((nowMs - sinceMs) / 1000));
  if (diffSec < 60) {
    return `${Math.max(1, diffSec)}s`;
  }
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) {
    return `${mins}m`;
  }
  const hrs = Math.floor(mins / 60);
  if (hrs < 48) {
    return `${hrs}h`;
  }
  return `${Math.floor(hrs / 24)}d`;
}

/**
 * Crisp glass-capsule program badge inspired by Rex (Superlogical).
 */
export function ProgramIconCapsule({
  kind,
  size = 'md'
}: {
  kind: ProgramIconKind;
  size?: 'sm' | 'md';
}): React.ReactElement {
  const dim = size === 'sm' ? 12 : 14;
  return (
    <span
      className={`jp-OrbitProgIcon jp-mod-${kind} jp-mod-size-${size}`}
      aria-hidden="true"
    >
      {kind === 'claude' && (
        <svg viewBox="0 0 16 16" width={dim} height={dim} fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">
          <path d="M8 2.2v11.6M2.2 8h11.6M3.9 3.9l8.2 8.2M12.1 3.9l-8.2 8.2" />
        </svg>
      )}
      {kind === 'agy' && (
        <svg viewBox="0 0 16 16" width={dim} height={dim} fill="currentColor">
          <path d="M8 1.5l1.9 4.6L14.5 8l-4.6 1.9L8 14.5l-1.9-4.6L1.5 8l4.6-1.9L8 1.5z" />
        </svg>
      )}
      {kind === 'codex' && (
        <svg viewBox="0 0 16 16" width={dim} height={dim} fill="none" stroke="currentColor" strokeWidth="1.5">
          <circle cx="8" cy="8" r="5.2" />
          <path d="M8 2.8v10.4M3.5 5.4l9 5.2M12.5 5.4l-9 5.2" />
        </svg>
      )}
      {kind === 'gemini' && (
        <svg viewBox="0 0 16 16" width={dim} height={dim} fill="currentColor">
          <path d="M8 2C8 5.3 10.7 8 14 8c-3.3 0-6 2.7-6 6 0-3.3-2.7-6-6-6 3.3 0 6-2.7 6-6z" />
        </svg>
      )}
      {kind === 'docker' && (
        <svg viewBox="0 0 16 16" width={dim} height={dim} fill="currentColor">
          <rect x="3" y="6" width="2.4" height="2.2" rx="0.4" />
          <rect x="6.2" y="6" width="2.4" height="2.2" rx="0.4" />
          <rect x="9.4" y="6" width="2.4" height="2.2" rx="0.4" />
          <rect x="6.2" y="3.2" width="2.4" height="2.2" rx="0.4" />
          <path d="M2 9.2h11.8c-.4 2.7-2.4 4.3-5.8 4.3-3.6 0-5.7-1.6-6-4.3z" />
        </svg>
      )}
      {kind === 'k8s' && (
        <svg viewBox="0 0 16 16" width={dim} height={dim} fill="none" stroke="currentColor" strokeWidth="1.5">
          <polygon points="8,2 13.2,5 13.2,11 8,14 2.8,11 2.8,5" />
          <circle cx="8" cy="8" r="1.8" fill="currentColor" />
        </svg>
      )}
      {kind === 'git' && (
        <svg viewBox="0 0 16 16" width={dim} height={dim} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
          <circle cx="5" cy="4" r="1.6" />
          <circle cx="5" cy="12" r="1.6" />
          <circle cx="11.2" cy="7.2" r="1.6" />
          <path d="M5 5.6v4.8M5 8.2c2.2 0 4.6-.4 4.8-1" />
        </svg>
      )}
      {kind === 'python' && (
        <svg viewBox="0 0 16 16" width={dim} height={dim} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <path d="M5.5 4.2C5.5 3 6.5 2.5 8 2.5s2.5.5 2.5 1.7v2.4H6.2C4.5 6.6 3.2 7.5 3.2 9.3c0 1.4.8 2.3 2 2.5" />
          <path d="M10.5 11.8c0 1.2-1 1.7-2.5 1.7s-2.5-.5-2.5-1.7V9.4h4.3c1.7 0 3-.9 3-2.7 0-1.4-.8-2.3-2-2.5" />
        </svg>
      )}
      {kind === 'node' && (
        <svg viewBox="0 0 16 16" width={dim} height={dim} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
          <path d="M9.4 2.2L4.2 8.8h3.7L6.6 13.8l5.2-6.6H8.1l1.3-5z" />
        </svg>
      )}
      {kind === 'vim' && (
        <svg viewBox="0 0 16 16" width={dim} height={dim} fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
          <path d="M3.2 3.2L8 12.8l4.8-9.6" />
        </svg>
      )}
      {kind === 'shell' && (
        <svg viewBox="0 0 16 16" width={dim} height={dim} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
          <path d="M3.5 5.2L6.8 8 3.5 10.8" />
          <path d="M8.2 10.8h4.3" />
        </svg>
      )}
    </span>
  );
}
