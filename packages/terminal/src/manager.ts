// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import type { ISignal } from '@lumino/signaling';
import { Signal } from '@lumino/signaling';

/**
 * Curated Material Design 3 accent colors available for terminal groups.
 */
export const TERMINAL_GROUP_COLORS = [
  'indigo',
  'violet',
  'teal',
  'emerald',
  'amber',
  'rose',
  'sky',
  'slate'
] as const;

/**
 * Accent color key for a terminal group.
 */
export type TerminalGroupColor = (typeof TERMINAL_GROUP_COLORS)[number];

/**
 * A collapsible group (folder/space) containing ordered terminal session names.
 */
export interface ITerminalGroup {
  readonly id: string;
  name: string;
  color: TerminalGroupColor;
  collapsed: boolean;
  terminalNames: string[];
}

/**
 * Target location for moving or dropping a terminal in the workspace sidebar.
 */
export type TerminalDropTarget =
  | { zone: 'pinned'; index?: number }
  | { zone: 'group'; groupId: string; index?: number }
  | { zone: 'ungrouped'; index?: number };

/**
 * Serializable persisted state for the Arc-style terminal workspace.
 */
export interface ITerminalWorkspaceState {
  version: 1;
  pinned: string[];
  groups: ITerminalGroup[];
  ungrouped: string[];
  customTitles: Record<string, string>;
  minimalTabMode: boolean;
}

const VALID_COLORS = new Set<string>(TERMINAL_GROUP_COLORS);

/**
 * Model managing terminal custom names, pinned favorites, groups, ordering,
 * drag-and-drop transitions, and workspace preferences.
 */
/**
 * Strip repetitive `user@host:` prefixes from shell-reported titles so
 * sidebars and tabs foreground the working directory or active command.
 */
export function compactTerminalTitle(raw: string): string {
  const trimmed = raw.trim();
  const match = /^[^@\s]+@[^:\s]+:(.*)$/.exec(trimmed);
  if (match && match[1].trim().length > 0) {
    return match[1].trim();
  }
  return trimmed;
}

export class TerminalWorkspaceModel {
  /**
   * Signal emitted whenever workspace organization, titles, or settings change.
   */
  get changed(): ISignal<this, void> {
    return this._changed;
  }

  /**
   * Ordered list of pinned terminal session names.
   */
  get pinned(): readonly string[] {
    return this._pinned;
  }

  /**
   * Ordered list of terminal groups.
   */
  get groups(): readonly ITerminalGroup[] {
    return this._groups;
  }

  /**
   * Ordered list of ungrouped terminal session names.
   */
  get ungrouped(): readonly string[] {
    return this._ungrouped;
  }

  /**
   * Whether Arc-style minimal terminal tab mode is enabled in the main dock area.
   */
  get minimalTabMode(): boolean {
    return this._minimalTabMode;
  }

  /**
   * Enable or disable Arc-style minimal terminal tabs in the main dock area.
   */
  setMinimalTabMode(enabled: boolean): void {
    if (this._minimalTabMode === enabled) {
      return;
    }
    this._minimalTabMode = enabled;
    this._emitChanged();
  }

  /**
   * Get the user-assigned custom title for a terminal, if any.
   */
  getCustomTitle(name: string): string | undefined {
    return this._customTitles.get(name);
  }

  /**
   * Get the latest shell-reported title for a terminal, if any.
   */
  getShellTitle(name: string): string | undefined {
    return this._shellTitles.get(name);
  }

  /**
   * Record a shell-reported title (used as fallback or subtitle).
   */
  setShellTitle(name: string, title: string): void {
    const trimmed = title.trim();
    if (!trimmed || this._shellTitles.get(name) === trimmed) {
      return;
    }
    this._shellTitles.set(name, trimmed);
    this._emitChanged();
  }

  /**
   * Resolve the display title for a terminal.
   */
  getDisplayTitle(name: string): string {
    const custom = this._customTitles.get(name);
    if (custom !== undefined) {
      return custom;
    }
    const shell = this._shellTitles.get(name);
    if (shell !== undefined) {
      return compactTerminalTitle(shell);
    }
    return `Terminal ${name}`;
  }

  /**
   * Assign or clear a user-defined custom title for a terminal.
   */
  renameTerminal(name: string, title: string | null): void {
    const trimmed = title?.trim() ?? '';
    if (trimmed.length === 0) {
      if (!this._customTitles.delete(name)) {
        return;
      }
    } else {
      if (this._customTitles.get(name) === trimmed) {
        return;
      }
      this._customTitles.set(name, trimmed);
    }
    this._emitChanged();
  }

  /**
   * Whether a terminal is currently pinned.
   */
  isPinned(name: string): boolean {
    return this._pinned.includes(name);
  }

  /**
   * Find the group containing a terminal, if any.
   */
  findGroupOf(name: string): ITerminalGroup | undefined {
    return this._groups.find(group => group.terminalNames.includes(name));
  }

  /**
   * Return all tracked terminal names in visual order (pinned, groups, ungrouped).
   */
  getAllTerminalNames(): string[] {
    const result: string[] = [...this._pinned];
    for (const group of this._groups) {
      result.push(...group.terminalNames);
    }
    result.push(...this._ungrouped);
    return result;
  }

  /**
   * Queue a target group ID for the next newly created terminal.
   */
  setPendingGroup(groupId: string | null): void {
    this._pendingGroupId = groupId;
  }

  /**
   * Ensure a terminal session is tracked, placing it in the requested or pending group.
   */
  registerTerminal(name: string, targetGroupId?: string | null): void {
    if (this._hasTerminal(name)) {
      return;
    }
    const resolvedGroupId =
      targetGroupId !== undefined
        ? targetGroupId
        : (this._pendingGroupId ?? this._lastKnownGroup.get(name) ?? null);
    this._pendingGroupId = null;

    if (resolvedGroupId) {
      const group = this._groups.find(g => g.id === resolvedGroupId);
      if (group) {
        group.terminalNames.push(name);
        group.collapsed = false;
        this._lastKnownGroup.set(name, group.id);
        if (this._lastKnownGroup.size > 256) {
          const oldest = this._lastKnownGroup.keys().next().value;
          if (oldest !== undefined) {
            this._lastKnownGroup.delete(oldest);
          }
        }
        this._emitChanged();
        return;
      }
    }

    this._ungrouped.push(name);
    this._emitChanged();
  }

  /**
   * Reconcile tracked state with the live set of running terminal session names.
   * Preserves empty user-created groups while pruning stopped terminal sessions.
   */
  syncRunning(runningNames: Iterable<string>): boolean {
    const live = new Set(runningNames);
    let changed = false;

    const filterLive = (list: string[]): string[] => {
      const next = list.filter(name => live.has(name));
      if (next.length !== list.length) {
        changed = true;
      }
      return next;
    };

    this._pinned = filterLive(this._pinned);
    for (const group of this._groups) {
      group.terminalNames = filterLive(group.terminalNames);
    }
    this._ungrouped = filterLive(this._ungrouped);

    for (const name of Array.from(this._customTitles.keys())) {
      if (!live.has(name)) {
        this._customTitles.delete(name);
        changed = true;
      }
    }
    for (const name of Array.from(this._shellTitles.keys())) {
      if (!live.has(name)) {
        this._shellTitles.delete(name);
        changed = true;
      }
    }

    for (const name of live) {
      if (!this._hasTerminal(name)) {
        const pendingId = this._pendingGroupId;
        this._pendingGroupId = null;
        const targetGroup = pendingId
          ? this._groups.find(g => g.id === pendingId)
          : undefined;
        if (targetGroup) {
          targetGroup.terminalNames.push(name);
          targetGroup.collapsed = false;
        } else {
          this._ungrouped.push(name);
        }
        changed = true;
      }
    }

    if (changed) {
      this._emitChanged();
    }
    return changed;
  }

  /**
   * Create a new terminal group.
   */
  createGroup(name: string, color?: TerminalGroupColor): ITerminalGroup {
    const trimmed = name.trim() || `Group ${this._groups.length + 1}`;
    const chosenColor =
      color && VALID_COLORS.has(color)
        ? color
        : TERMINAL_GROUP_COLORS[
            this._groups.length % TERMINAL_GROUP_COLORS.length
          ];
    const group: ITerminalGroup = {
      id: `grp-${Date.now().toString(36)}-${(++this._groupSeq).toString(36)}`,
      name: trimmed,
      color: chosenColor,
      collapsed: false,
      terminalNames: []
    };
    this._groups.push(group);
    this._emitChanged();
    return group;
  }

  /**
   * Rename an existing group.
   */
  renameGroup(groupId: string, name: string): boolean {
    const group = this._groups.find(g => g.id === groupId);
    const trimmed = name.trim();
    if (!group || !trimmed || group.name === trimmed) {
      return false;
    }
    group.name = trimmed;
    this._emitChanged();
    return true;
  }

  /**
   * Change a group's accent color.
   */
  setGroupColor(groupId: string, color: TerminalGroupColor): boolean {
    const group = this._groups.find(g => g.id === groupId);
    if (!group || !VALID_COLORS.has(color) || group.color === color) {
      return false;
    }
    group.color = color;
    this._emitChanged();
    return true;
  }

  /**
   * Toggle a group's collapsed state.
   */
  toggleGroupCollapsed(groupId: string): boolean {
    const group = this._groups.find(g => g.id === groupId);
    if (!group) {
      return false;
    }
    group.collapsed = !group.collapsed;
    this._emitChanged();
    return true;
  }

  /**
   * Reorder a group to a new index in the groups list.
   */
  reorderGroup(groupId: string, targetIndex: number): boolean {
    const currentIndex = this._groups.findIndex(g => g.id === groupId);
    if (currentIndex === -1) {
      return false;
    }
    const clamped = Math.max(0, Math.min(targetIndex, this._groups.length));
    let insertAt = clamped;
    if (currentIndex < insertAt) {
      insertAt -= 1;
    }
    if (currentIndex === insertAt) {
      return false;
    }
    const [group] = this._groups.splice(currentIndex, 1);
    this._groups.splice(insertAt, 0, group);
    this._emitChanged();
    return true;
  }

  /**
   * Delete a group. When `preserveTerminals` is true, its terminals move to
   * ungrouped; otherwise they are removed and returned so the caller can shut
   * them down.
   */
  deleteGroup(groupId: string, preserveTerminals = true): string[] {
    const index = this._groups.findIndex(g => g.id === groupId);
    if (index === -1) {
      return [];
    }
    const [removed] = this._groups.splice(index, 1);
    const members = [...removed.terminalNames];
    if (preserveTerminals) {
      for (const name of members) {
        if (!this._ungrouped.includes(name)) {
          this._ungrouped.push(name);
        }
      }
    }
    this._emitChanged();
    return members;
  }

  /**
   * Pin a terminal into the top favorites section.
   */
  pinTerminal(name: string, targetIndex?: number): void {
    this.moveTerminal(name, { zone: 'pinned', index: targetIndex });
  }

  /**
   * Unpin a terminal into a group or back into ungrouped.
   */
  unpinTerminal(
    name: string,
    targetGroupId?: string | null,
    targetIndex?: number
  ): void {
    if (targetGroupId) {
      this.moveTerminal(name, {
        zone: 'group',
        groupId: targetGroupId,
        index: targetIndex
      });
    } else {
      this.moveTerminal(name, { zone: 'ungrouped', index: targetIndex });
    }
  }

  /**
   * Move a terminal to any target zone and optional position index, supporting
   * both intra-container reordering and cross-container drag-and-drop.
   */
  moveTerminal(name: string, target: TerminalDropTarget): void {
    let destList: string[];
    let targetGroup: ITerminalGroup | undefined;

    if (target.zone === 'pinned') {
      destList = this._pinned;
    } else if (target.zone === 'group') {
      targetGroup = this._groups.find(g => g.id === target.groupId);
      if (!targetGroup) {
        return;
      }
      destList = targetGroup.terminalNames;
    } else {
      destList = this._ungrouped;
    }

    const prevIndexInDest = destList.indexOf(name);
    const wasInSameList = prevIndexInDest !== -1;

    this._removeFromAllContainers(name);

    let insertIndex =
      target.index !== undefined ? target.index : destList.length;
    if (
      wasInSameList &&
      target.index !== undefined &&
      prevIndexInDest < insertIndex
    ) {
      insertIndex -= 1;
    }
    insertIndex = Math.max(0, Math.min(insertIndex, destList.length));
    destList.splice(insertIndex, 0, name);

    if (targetGroup) {
      this._lastKnownGroup.set(name, targetGroup.id);
      if (targetGroup.collapsed) {
        targetGroup.collapsed = false;
      }
    } else {
      this._lastKnownGroup.delete(name);
    }

    this._emitChanged();
  }

  /**
   * Export workspace state as a plain JSON-serializable object.
   */
  toJSON(): ITerminalWorkspaceState {
    const customTitles: Record<string, string> = {};
    for (const [name, title] of this._customTitles) {
      customTitles[name] = title;
    }
    return {
      version: 1,
      pinned: [...this._pinned],
      groups: this._groups.map(group => ({
        id: group.id,
        name: group.name,
        color: group.color,
        collapsed: group.collapsed,
        terminalNames: [...group.terminalNames]
      })),
      ungrouped: [...this._ungrouped],
      customTitles,
      minimalTabMode: this._minimalTabMode
    };
  }

  /**
   * Restore workspace state from persisted JSON with defensive validation.
   */
  fromJSON(raw: unknown): void {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return;
    }
    const data = raw as Record<string, unknown>;
    const seen = new Set<string>();

    const collectUnique = (value: unknown): string[] => {
      if (!Array.isArray(value)) {
        return [];
      }
      const list: string[] = [];
      for (const entry of value) {
        if (typeof entry === 'string' && entry.length > 0 && !seen.has(entry)) {
          seen.add(entry);
          list.push(entry);
        }
      }
      return list;
    };

    const nextPinned = collectUnique(data['pinned']);
    const nextGroups: ITerminalGroup[] = [];
    const seenGroupIds = new Set<string>();
    if (Array.isArray(data['groups'])) {
      for (const rawGroup of data['groups']) {
        if (typeof rawGroup !== 'object' || rawGroup === null) {
          continue;
        }
        const g = rawGroup as Record<string, unknown>;
        const id =
          typeof g['id'] === 'string' && g['id'].length > 0
            ? g['id']
            : `grp-restored-${++this._groupSeq}`;
        if (seenGroupIds.has(id)) {
          continue;
        }
        seenGroupIds.add(id);
        const name =
          typeof g['name'] === 'string' && g['name'].trim().length > 0
            ? g['name'].trim()
            : `Group ${nextGroups.length + 1}`;
        const rawColor = g['color'];
        const color: TerminalGroupColor =
          typeof rawColor === 'string' && VALID_COLORS.has(rawColor)
            ? (rawColor as TerminalGroupColor)
            : TERMINAL_GROUP_COLORS[
                nextGroups.length % TERMINAL_GROUP_COLORS.length
              ];
        const collapsed = Boolean(g['collapsed']);
        const terminalNames = collectUnique(g['terminalNames']);
        nextGroups.push({ id, name, color, collapsed, terminalNames });
      }
    }

    const nextUngrouped = collectUnique(data['ungrouped']);

    // Preserve any already-known live terminals not listed in restored JSON
    for (const existing of this.getAllTerminalNames()) {
      if (!seen.has(existing)) {
        seen.add(existing);
        nextUngrouped.push(existing);
      }
    }

    this._pinned = nextPinned;
    this._groups = nextGroups;
    this._ungrouped = nextUngrouped;
    this._lastKnownGroup.clear();
    for (const group of nextGroups) {
      for (const name of group.terminalNames) {
        this._lastKnownGroup.set(name, group.id);
      }
    }

    const rawTitles = data['customTitles'];
    if (
      typeof rawTitles === 'object' &&
      rawTitles !== null &&
      !Array.isArray(rawTitles)
    ) {
      for (const [name, title] of Object.entries(rawTitles)) {
        if (typeof title === 'string' && title.trim().length > 0) {
          this._customTitles.set(name, title.trim());
        }
      }
    }

    if (typeof data['minimalTabMode'] === 'boolean') {
      this._minimalTabMode = data['minimalTabMode'];
    }

    this._emitChanged();
  }

  private _hasTerminal(name: string): boolean {
    if (this._pinned.includes(name) || this._ungrouped.includes(name)) {
      return true;
    }
    return this._groups.some(group => group.terminalNames.includes(name));
  }

  private _removeFromAllContainers(name: string): void {
    const removeAll = (list: string[]): void => {
      for (let i = list.length - 1; i >= 0; i--) {
        if (list[i] === name) {
          list.splice(i, 1);
        }
      }
    };
    removeAll(this._pinned);
    for (const group of this._groups) {
      removeAll(group.terminalNames);
    }
    removeAll(this._ungrouped);
  }

  private _emitChanged(): void {
    this._changed.emit(undefined);
  }

  private _pinned: string[] = [];
  private _groups: ITerminalGroup[] = [];
  private _ungrouped: string[] = [];
  private _customTitles = new Map<string, string>();
  private _shellTitles = new Map<string, string>();
  private _minimalTabMode = false;
  private _pendingGroupId: string | null = null;
  private _lastKnownGroup = new Map<string, string>();
  private _groupSeq = 0;
  private _changed = new Signal<this, void>(this);
}
