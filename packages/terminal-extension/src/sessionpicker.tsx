// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import type { ITerminal } from '@jupyterlab/terminal';
import type { TranslationBundle } from '@jupyterlab/translation';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  formatElapsedShort,
  ProgramIconCapsule,
  resolveProgramIconKind
} from './programicons';

export interface ISessionPickerEntry {
  name: string;
  title: string;
  hostId: string;
  hostLabel: string;
  isRemote: boolean;
  cwd: string | null;
  foregroundProcess: string | null;
  agentKind?: string | null;
  programApp?: string | null;
  state: ITerminal.AgentState;
  summary: string | null;
  stateSince?: number;
  isActive: boolean;
}

export interface ISessionPickerOptions {
  entries: ISessionPickerEntry[];
  trans: TranslationBundle;
  onSelect: (name: string) => void;
  onCreateNamed: (title: string) => Promise<void>;
  onOpenRemoteMachines: () => Promise<void>;
  onRestoreSessions?: () => Promise<void>;
}

function SessionPickerModal({
  entries,
  trans,
  onSelect,
  onCreateNamed,
  onOpenRemoteMachines,
  onRestoreSessions,
  onClose
}: ISessionPickerOptions & { onClose: () => void }): React.ReactElement {
  const [query, setQuery] = useState('');
  const [selectedIdx, setSelectedIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) {
      return entries;
    }
    return entries.filter(e => {
      const hay = [
        e.title,
        e.name,
        e.hostLabel,
        e.cwd ?? '',
        e.foregroundProcess ?? '',
        e.summary ?? '',
        e.agentKind ?? ''
      ]
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [entries, query]);

  const showCreateRow = useMemo(() => {
    const q = query.trim();
    if (!q) {
      return false;
    }
    return !entries.some(e => e.title.toLowerCase() === q.toLowerCase());
  }, [entries, query]);

  const totalItems = filtered.length + (showCreateRow ? 1 : 0);

  useEffect(() => {
    setSelectedIdx(0);
  }, [query]);

  // Group filtered entries by host (preserving local first)
  const groupedByHost = useMemo(() => {
    const map = new Map<
      string,
      {
        hostId: string;
        hostLabel: string;
        isRemote: boolean;
        items: Array<{ entry: ISessionPickerEntry; flatIndex: number }>;
      }
    >();
    let flatIndex = 0;
    for (const entry of filtered) {
      let bucket = map.get(entry.hostId);
      if (!bucket) {
        bucket = {
          hostId: entry.hostId,
          hostLabel: entry.hostLabel,
          isRemote: entry.isRemote,
          items: []
        };
        map.set(entry.hostId, bucket);
      }
      bucket.items.push({ entry, flatIndex });
      flatIndex += 1;
    }
    return Array.from(map.values());
  }, [filtered]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if (e.key === 'ArrowDown' || (e.ctrlKey && e.key === 'n')) {
        e.preventDefault();
        e.stopPropagation();
        if (totalItems > 0) {
          setSelectedIdx(prev => (prev + 1) % totalItems);
        }
        return;
      }
      if (e.key === 'ArrowUp' || (e.ctrlKey && e.key === 'p')) {
        e.preventDefault();
        e.stopPropagation();
        if (totalItems > 0) {
          setSelectedIdx(prev => (prev - 1 + totalItems) % totalItems);
        }
        return;
      }
      if ((e.metaKey || e.altKey) && e.key >= '1' && e.key <= '9') {
        const idx = Number(e.key) - 1;
        if (idx >= 0 && idx < filtered.length) {
          e.preventDefault();
          e.stopPropagation();
          onSelect(filtered[idx].name);
          onClose();
        }
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        if (selectedIdx < filtered.length) {
          onSelect(filtered[selectedIdx].name);
          onClose();
        } else if (showCreateRow) {
          const name = query.trim();
          onClose();
          void onCreateNamed(name);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [
    filtered,
    onClose,
    onCreateNamed,
    onSelect,
    query,
    selectedIdx,
    showCreateRow,
    totalItems
  ]);

  const now = Date.now();

  return (
    <div
      className="jp-OrbitPicker-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={trans.__('Session Picker')}
      onMouseDown={e => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="jp-OrbitPicker-panel">
        <div className="jp-OrbitPicker-searchRow">
          <svg
            className="jp-OrbitPicker-searchIcon"
            viewBox="0 0 16 16"
            width="15"
            height="15"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <circle cx="7" cy="7" r="4.6" />
            <path d="M10.6 10.6L14 14" />
          </svg>
          <input
            ref={inputRef}
            type="text"
            className="jp-OrbitPicker-input"
            placeholder={trans.__('Filter or create session…')}
            value={query}
            onChange={e => setQuery(e.target.value)}
          />
          <kbd className="jp-OrbitPicker-kbd">{trans.__('ESC')}</kbd>
        </div>

        <div className="jp-OrbitPicker-list">
          {groupedByHost.map(group => (
            <div key={group.hostId} className="jp-OrbitPicker-group">
              <div className="jp-OrbitPicker-groupHeader">
                <span className="jp-OrbitPicker-hostIcon" aria-hidden="true">
                  {group.isRemote ? '🌐' : '🖥'}
                </span>
                <span>{group.hostLabel}</span>
              </div>
              {group.items.map(({ entry, flatIndex }) => {
                const isSelected = flatIndex === selectedIdx;
                const iconKind = resolveProgramIconKind({
                  app: entry.programApp,
                  agentKind: entry.agentKind,
                  foregroundProcess: entry.foregroundProcess,
                  title: entry.title
                });
                const elapsed = formatElapsedShort(entry.stateSince, now);
                return (
                  <button
                    key={entry.name}
                    type="button"
                    className={[
                      'jp-OrbitPicker-item',
                      isSelected ? 'jp-mod-selected' : '',
                      entry.isActive ? 'jp-mod-active' : ''
                    ]
                      .filter(Boolean)
                      .join(' ')}
                    onMouseEnter={() => setSelectedIdx(flatIndex)}
                    onClick={() => {
                      onSelect(entry.name);
                      onClose();
                    }}
                  >
                    <span className="jp-OrbitPicker-check">
                      {entry.isActive ? '✓' : ''}
                    </span>
                    <ProgramIconCapsule kind={iconKind} size="sm" />
                    <span className="jp-OrbitPicker-itemBody">
                      <span className="jp-OrbitPicker-itemTitle">
                        {entry.title}
                      </span>
                      {entry.summary && (
                        <span className="jp-OrbitPicker-itemSummary">
                          {entry.summary}
                        </span>
                      )}
                    </span>
                    <span className="jp-OrbitPicker-itemRight">
                      {entry.state !== 'idle' && (
                        <span
                          className={`jp-OrbitPicker-stateDot jp-mod-${entry.state}`}
                          title={entry.state}
                        />
                      )}
                      {elapsed && (
                        <span className="jp-OrbitPicker-elapsed">
                          {elapsed}
                        </span>
                      )}
                      {flatIndex < 9 && (
                        <kbd className="jp-OrbitPicker-shortcut">
                          ⌘{flatIndex + 1}
                        </kbd>
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
          ))}

          {showCreateRow && (
            <button
              type="button"
              className={[
                'jp-OrbitPicker-item jp-mod-create',
                selectedIdx === filtered.length ? 'jp-mod-selected' : ''
              ]
                .filter(Boolean)
                .join(' ')}
              onMouseEnter={() => setSelectedIdx(filtered.length)}
              onClick={() => {
                const name = query.trim();
                onClose();
                void onCreateNamed(name);
              }}
            >
              <span className="jp-OrbitPicker-check">+</span>
              <span className="jp-OrbitPicker-itemTitle">
                {trans.__('Create new terminal "%1"', query.trim())}
              </span>
              <kbd className="jp-OrbitPicker-shortcut">↵</kbd>
            </button>
          )}

          {totalItems === 0 && (
            <div className="jp-OrbitPicker-empty">
              {trans.__('No matching terminals. Type a name and press Enter to create one.')}
            </div>
          )}
        </div>

        <div className="jp-OrbitPicker-footer">
          <button
            type="button"
            className="jp-OrbitPicker-footerBtn"
            onClick={() => {
              onClose();
              void onCreateNamed('');
            }}
          >
            <span>+ {trans.__('New Session')}</span>
          </button>
          <button
            type="button"
            className="jp-OrbitPicker-footerBtn"
            onClick={() => {
              onClose();
              void onOpenRemoteMachines();
            }}
          >
            <span>🌐 {trans.__('Add Remote Host…')}</span>
          </button>
          {onRestoreSessions && (
            <button
              type="button"
              className="jp-OrbitPicker-footerBtn"
              onClick={() => {
                onClose();
                void onRestoreSessions();
              }}
            >
              <span>↺ {trans.__('Restore Sessions')}</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

let activePickerClose: (() => void) | null = null;

export function showSessionPickerModal(options: ISessionPickerOptions): void {
  if (activePickerClose) {
    activePickerClose();
    return;
  }
  const host = document.createElement('div');
  host.className = 'jp-OrbitPicker-root';
  document.body.appendChild(host);
  const root = createRoot(host);

  const close = (): void => {
    if (activePickerClose === close) {
      activePickerClose = null;
    }
    root.unmount();
    host.remove();
  };
  activePickerClose = close;
  root.render(<SessionPickerModal {...options} onClose={close} />);
}
