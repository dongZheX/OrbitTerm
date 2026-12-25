// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import React from 'react';

export type ProgramIconKind =
  | 'claude'
  | 'agy'
  | 'codex'
  | 'gemini'
  | 'cursor'
  | 'opencode'
  | 'aider'
  | 'copilot'
  | 'docker'
  | 'k8s'
  | 'git'
  | 'python'
  | 'node'
  | 'vim'
  | 'shell';

export type ProgramIconSize = 'xs' | 'sm' | 'md';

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
  if (hay.includes('claude') || hay.includes('anthropic')) {
    return 'claude';
  }
  if (hay.includes('agy') || hay.includes('antigravity')) {
    return 'agy';
  }
  if (hay.includes('codex') || hay.includes('openai')) {
    return 'codex';
  }
  if (hay.includes('gemini') || hay.includes('google')) {
    return 'gemini';
  }
  if (hay.includes('cursor')) {
    return 'cursor';
  }
  if (hay.includes('opencode')) {
    return 'opencode';
  }
  if (hay.includes('aider')) {
    return 'aider';
  }
  if (hay.includes('copilot') || hay.includes('github')) {
    return 'copilot';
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

function getIconDim(size: ProgramIconSize): number {
  if (size === 'xs') {
    return 11;
  }
  return size === 'sm' ? 12 : 15;
}

/**
 * Return raw inline SVG markup for a harness or program icon so both React
 * components and pure Lumino DOM widgets share identical brand glyphs.
 */
export function getProgramIconSvg(
  kind: ProgramIconKind,
  dim = 14
): string {
  switch (kind) {
    case 'claude':
      // Anthropic-inspired 8-ray starburst spark
      return `<svg viewBox="0 0 16 16" width="${dim}" height="${dim}" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round"><path d="M8 1.9v12.2M1.9 8h12.2M3.7 3.7l8.6 8.6M12.3 3.7l-8.6 8.6"/><circle cx="8" cy="8" r="1.35" fill="currentColor" stroke="none"/></svg>`;
    case 'agy':
      // Antigravity 4-point star with orbital ring
      return `<svg viewBox="0 0 16 16" width="${dim}" height="${dim}" fill="none"><ellipse cx="8" cy="8.2" rx="6.4" ry="2.7" transform="rotate(-24 8 8.2)" stroke="currentColor" stroke-width="1.2" opacity="0.65"/><path d="M8 1.6l1.75 4.45L14.2 8l-4.45 1.75L8 14.2l-1.75-4.45L1.8 8l4.45-1.75L8 1.6z" fill="currentColor"/></svg>`;
    case 'codex':
      // OpenAI / Codex geometric interlocking rosette
      return `<svg viewBox="0 0 16 16" width="${dim}" height="${dim}" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"><polygon points="8,2 13.1,5 13.1,11 8,14 2.9,11 2.9,5"/><path d="M8 2v4.2M13.1 5L9.5 7.1M13.1 11L9.5 8.9M8 14V9.8M2.9 11l3.6-2.1M2.9 5l3.6 2.1"/><circle cx="8" cy="8" r="1.8"/></svg>`;
    case 'gemini':
      // Google Gemini 4-point concave sparkle
      return `<svg viewBox="0 0 16 16" width="${dim}" height="${dim}" fill="currentColor"><path d="M8 1.5C8 5.1 10.9 8 14.5 8 10.9 8 8 10.9 8 14.5 8 10.9 5.1 8 1.5 8 5.1 8 8 5.1 8 1.5z"/></svg>`;
    case 'cursor':
      // Cursor isometric 3D cube mark
      return `<svg viewBox="0 0 16 16" width="${dim}" height="${dim}" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round"><polygon points="8,1.8 13.4,4.9 13.4,11.1 8,14.2 2.6,11.1 2.6,4.9"/><polygon points="8,1.8 13.4,4.9 8,8 2.6,4.9" fill="currentColor" fill-opacity="0.32"/><path d="M8 8v6.2M8 8l5.4-3.1"/></svg>`;
    case 'opencode':
      // OpenCode framed terminal prompt glyph
      return `<svg viewBox="0 0 16 16" width="${dim}" height="${dim}" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2.6" width="12" height="10.8" rx="2.3"/><path d="M4.8 6.2L7 8l-2.2 1.8M8.3 9.8h2.9"/></svg>`;
    case 'aider':
      // Aider AI-pair delta / A-chevron glyph
      return `<svg viewBox="0 0 16 16" width="${dim}" height="${dim}" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3 13L8 2.6 13 13"/><path d="M5.1 9.4h5.8"/><circle cx="8" cy="6.4" r="1" fill="currentColor" stroke="none"/></svg>`;
    case 'copilot':
      // GitHub Copilot visor / dual-lens goggles mark
      return `<svg viewBox="0 0 16 16" width="${dim}" height="${dim}" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M3.2 7.2C3.2 4.6 5.2 3 8 3s4.8 1.6 4.8 4.2"/><rect x="2.2" y="6.8" width="11.6" height="5.4" rx="2.4"/><circle cx="5.9" cy="9.5" r="1.05" fill="currentColor" stroke="none"/><circle cx="10.1" cy="9.5" r="1.05" fill="currentColor" stroke="none"/></svg>`;
    case 'docker':
      return `<svg viewBox="0 0 16 16" width="${dim}" height="${dim}" fill="currentColor"><rect x="3" y="6" width="2.4" height="2.2" rx="0.4"/><rect x="6.2" y="6" width="2.4" height="2.2" rx="0.4"/><rect x="9.4" y="6" width="2.4" height="2.2" rx="0.4"/><rect x="6.2" y="3.2" width="2.4" height="2.2" rx="0.4"/><path d="M2 9.2h11.8c-.4 2.7-2.4 4.3-5.8 4.3-3.6 0-5.7-1.6-6-4.3z"/></svg>`;
    case 'k8s':
      return `<svg viewBox="0 0 16 16" width="${dim}" height="${dim}" fill="none" stroke="currentColor" stroke-width="1.5"><polygon points="8,2 13.2,5 13.2,11 8,14 2.8,11 2.8,5"/><circle cx="8" cy="8" r="1.8" fill="currentColor"/></svg>`;
    case 'git':
      return `<svg viewBox="0 0 16 16" width="${dim}" height="${dim}" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="5" cy="4" r="1.6"/><circle cx="5" cy="12" r="1.6"/><circle cx="11.2" cy="7.2" r="1.6"/><path d="M5 5.6v4.8M5 8.2c2.2 0 4.6-.4 4.8-1"/></svg>`;
    case 'python':
      return `<svg viewBox="0 0 16 16" width="${dim}" height="${dim}" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M5.5 4.2C5.5 3 6.5 2.5 8 2.5s2.5.5 2.5 1.7v2.4H6.2C4.5 6.6 3.2 7.5 3.2 9.3c0 1.4.8 2.3 2 2.5"/><path d="M10.5 11.8c0 1.2-1 1.7-2.5 1.7s-2.5-.5-2.5-1.7V9.4h4.3c1.7 0 3-.9 3-2.7 0-1.4-.8-2.3-2-2.5"/></svg>`;
    case 'node':
      return `<svg viewBox="0 0 16 16" width="${dim}" height="${dim}" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M9.4 2.2L4.2 8.8h3.7L6.6 13.8l5.2-6.6H8.1l1.3-5z"/></svg>`;
    case 'vim':
      return `<svg viewBox="0 0 16 16" width="${dim}" height="${dim}" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3.2 3.2L8 12.8l4.8-9.6"/></svg>`;
    case 'shell':
      return `<svg viewBox="0 0 16 16" width="${dim}" height="${dim}" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 5.2L6.8 8 3.5 10.8"/><path d="M8.2 10.8h4.3"/></svg>`;
  }
}

/**
 * Create a styled DOM icon capsule for Lumino widgets (e.g. Agent Doctor dialog).
 */
export function createProgramIconElement(
  kind: ProgramIconKind,
  size: ProgramIconSize = 'md',
  muted = false
): HTMLSpanElement {
  const span = document.createElement('span');
  span.className = `jp-OrbitProgIcon jp-mod-${kind} jp-mod-size-${size}${muted ? ' is-muted' : ''}`;
  span.setAttribute('aria-hidden', 'true');
  span.innerHTML = getProgramIconSvg(kind, getIconDim(size));
  return span;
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
 * Crisp glass-capsule program & harness badge inspired by Rex (Superlogical).
 */
export function ProgramIconCapsule({
  kind,
  size = 'md',
  muted = false
}: {
  kind: ProgramIconKind;
  size?: ProgramIconSize;
  muted?: boolean;
}): React.ReactElement {
  const dim = getIconDim(size);
  return (
    <span
      className={`jp-OrbitProgIcon jp-mod-${kind} jp-mod-size-${size}${muted ? ' is-muted' : ''}`}
      aria-hidden="true"
    >
      {kind === 'claude' && (
        <svg
          viewBox="0 0 16 16"
          width={dim}
          height={dim}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.65"
          strokeLinecap="round"
        >
          <path d="M8 1.9v12.2M1.9 8h12.2M3.7 3.7l8.6 8.6M12.3 3.7l-8.6 8.6" />
          <circle cx="8" cy="8" r="1.35" fill="currentColor" stroke="none" />
        </svg>
      )}
      {kind === 'agy' && (
        <svg viewBox="0 0 16 16" width={dim} height={dim} fill="none">
          <ellipse
            cx="8"
            cy="8.2"
            rx="6.4"
            ry="2.7"
            transform="rotate(-24 8 8.2)"
            stroke="currentColor"
            strokeWidth="1.2"
            opacity="0.65"
          />
          <path
            d="M8 1.6l1.75 4.45L14.2 8l-4.45 1.75L8 14.2l-1.75-4.45L1.8 8l4.45-1.75L8 1.6z"
            fill="currentColor"
          />
        </svg>
      )}
      {kind === 'codex' && (
        <svg
          viewBox="0 0 16 16"
          width={dim}
          height={dim}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.35"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <polygon points="8,2 13.1,5 13.1,11 8,14 2.9,11 2.9,5" />
          <path d="M8 2v4.2M13.1 5L9.5 7.1M13.1 11L9.5 8.9M8 14V9.8M2.9 11l3.6-2.1M2.9 5l3.6 2.1" />
          <circle cx="8" cy="8" r="1.8" />
        </svg>
      )}
      {kind === 'gemini' && (
        <svg viewBox="0 0 16 16" width={dim} height={dim} fill="currentColor">
          <path d="M8 1.5C8 5.1 10.9 8 14.5 8 10.9 8 8 10.9 8 14.5 8 10.9 5.1 8 1.5 8 5.1 8 8 5.1 8 1.5z" />
        </svg>
      )}
      {kind === 'cursor' && (
        <svg
          viewBox="0 0 16 16"
          width={dim}
          height={dim}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.35"
          strokeLinejoin="round"
        >
          <polygon points="8,1.8 13.4,4.9 13.4,11.1 8,14.2 2.6,11.1 2.6,4.9" />
          <polygon
            points="8,1.8 13.4,4.9 8,8 2.6,4.9"
            fill="currentColor"
            fillOpacity="0.32"
          />
          <path d="M8 8v6.2M8 8l5.4-3.1" />
        </svg>
      )}
      {kind === 'opencode' && (
        <svg
          viewBox="0 0 16 16"
          width={dim}
          height={dim}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.45"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <rect x="2" y="2.6" width="12" height="10.8" rx="2.3" />
          <path d="M4.8 6.2L7 8l-2.2 1.8M8.3 9.8h2.9" />
        </svg>
      )}
      {kind === 'aider' && (
        <svg
          viewBox="0 0 16 16"
          width={dim}
          height={dim}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M3 13L8 2.6 13 13" />
          <path d="M5.1 9.4h5.8" />
          <circle cx="8" cy="6.4" r="1" fill="currentColor" stroke="none" />
        </svg>
      )}
      {kind === 'copilot' && (
        <svg
          viewBox="0 0 16 16"
          width={dim}
          height={dim}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M3.2 7.2C3.2 4.6 5.2 3 8 3s4.8 1.6 4.8 4.2" />
          <rect x="2.2" y="6.8" width="11.6" height="5.4" rx="2.4" />
          <circle cx="5.9" cy="9.5" r="1.05" fill="currentColor" stroke="none" />
          <circle
            cx="10.1"
            cy="9.5"
            r="1.05"
            fill="currentColor"
            stroke="none"
          />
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
        <svg
          viewBox="0 0 16 16"
          width={dim}
          height={dim}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
        >
          <polygon points="8,2 13.2,5 13.2,11 8,14 2.8,11 2.8,5" />
          <circle cx="8" cy="8" r="1.8" fill="currentColor" />
        </svg>
      )}
      {kind === 'git' && (
        <svg
          viewBox="0 0 16 16"
          width={dim}
          height={dim}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
        >
          <circle cx="5" cy="4" r="1.6" />
          <circle cx="5" cy="12" r="1.6" />
          <circle cx="11.2" cy="7.2" r="1.6" />
          <path d="M5 5.6v4.8M5 8.2c2.2 0 4.6-.4 4.8-1" />
        </svg>
      )}
      {kind === 'python' && (
        <svg
          viewBox="0 0 16 16"
          width={dim}
          height={dim}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M5.5 4.2C5.5 3 6.5 2.5 8 2.5s2.5.5 2.5 1.7v2.4H6.2C4.5 6.6 3.2 7.5 3.2 9.3c0 1.4.8 2.3 2 2.5" />
          <path d="M10.5 11.8c0 1.2-1 1.7-2.5 1.7s-2.5-.5-2.5-1.7V9.4h4.3c1.7 0 3-.9 3-2.7 0-1.4-.8-2.3-2-2.5" />
        </svg>
      )}
      {kind === 'node' && (
        <svg
          viewBox="0 0 16 16"
          width={dim}
          height={dim}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M9.4 2.2L4.2 8.8h3.7L6.6 13.8l5.2-6.6H8.1l1.3-5z" />
        </svg>
      )}
      {kind === 'vim' && (
        <svg
          viewBox="0 0 16 16"
          width={dim}
          height={dim}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M3.2 3.2L8 12.8l4.8-9.6" />
        </svg>
      )}
      {kind === 'shell' && (
        <svg
          viewBox="0 0 16 16"
          width={dim}
          height={dim}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M3.5 5.2L6.8 8 3.5 10.8" />
          <path d="M8.2 10.8h4.3" />
        </svg>
      )}
    </span>
  );
}
