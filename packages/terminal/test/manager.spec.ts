// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { TerminalWorkspaceModel } from '@jupyterlab/terminal';

describe('TerminalWorkspaceModel', () => {
  let model: TerminalWorkspaceModel;

  beforeEach(() => {
    model = new TerminalWorkspaceModel();
  });

  describe('#registerTerminal()', () => {
    it('should place new terminals in ungrouped by default', () => {
      model.registerTerminal('1');
      model.registerTerminal('2');

      expect(model.ungrouped).toEqual(['1', '2']);
      expect(model.getAllTerminalNames()).toEqual(['1', '2']);
    });

    it('should place a new terminal into the pending group and expand it', () => {
      const group = model.createGroup('Agents', 'violet');
      model.toggleGroupCollapsed(group.id);
      expect(model.groups[0].collapsed).toBe(true);

      model.setPendingGroup(group.id);
      model.registerTerminal('1');

      expect(model.groups[0].terminalNames).toEqual(['1']);
      expect(model.groups[0].collapsed).toBe(false);
      expect(model.ungrouped).toEqual([]);
    });
  });

  describe('#renameTerminal()', () => {
    it('should override shell title with custom title and allow resetting', () => {
      model.registerTerminal('1');
      model.setShellTitle('1', 'zsh — ~/project');
      expect(model.getDisplayTitle('1')).toBe('zsh — ~/project');

      model.renameTerminal('1', 'Agent Runner');
      expect(model.getCustomTitle('1')).toBe('Agent Runner');
      expect(model.getDisplayTitle('1')).toBe('Agent Runner');

      model.renameTerminal('1', '   ');
      expect(model.getCustomTitle('1')).toBeUndefined();
      expect(model.getDisplayTitle('1')).toBe('zsh — ~/project');
    });

    it('should compact user@host: shell titles while keeping custom titles verbatim', () => {
      model.registerTerminal('1');
      model.setShellTitle('1', 'alice@MacBook-Pro-7:~/jupyterlab');
      expect(model.getDisplayTitle('1')).toBe('~/jupyterlab');

      model.renameTerminal('1', 'alice@host:custom');
      expect(model.getDisplayTitle('1')).toBe('alice@host:custom');
    });
  });

  describe('#createGroup()', () => {
    it('should create groups with explicit or cycled colors', () => {
      const first = model.createGroup('Backend', 'teal');
      const second = model.createGroup('Frontend');

      expect(first.name).toBe('Backend');
      expect(first.color).toBe('teal');
      expect(second.name).toBe('Frontend');
      expect(model.groups).toHaveLength(2);
    });
  });

  describe('#renameGroup()', () => {
    it('should update group name and reject blank names', () => {
      const group = model.createGroup('Old Name');
      expect(model.renameGroup(group.id, 'New Name')).toBe(true);
      expect(model.groups[0].name).toBe('New Name');
      expect(model.renameGroup(group.id, '   ')).toBe(false);
    });
  });

  describe('#setGroupColor()', () => {
    it('should change group accent color', () => {
      const group = model.createGroup('Build', 'indigo');
      expect(model.setGroupColor(group.id, 'rose')).toBe(true);
      expect(model.groups[0].color).toBe('rose');
    });
  });

  describe('#reorderGroup()', () => {
    it('should reorder groups cleanly', () => {
      const g1 = model.createGroup('One');
      const g2 = model.createGroup('Two');
      const g3 = model.createGroup('Three');

      expect(model.reorderGroup(g3.id, 0)).toBe(true);
      expect(model.groups.map(g => g.id)).toEqual([g3.id, g1.id, g2.id]);
    });
  });

  describe('#deleteGroup()', () => {
    it('should move terminals back to ungrouped when preserveTerminals is true', () => {
      const group = model.createGroup('Temp');
      model.registerTerminal('1', group.id);
      model.registerTerminal('2', group.id);

      const members = model.deleteGroup(group.id, true);
      expect(members).toEqual(['1', '2']);
      expect(model.groups).toHaveLength(0);
      expect(model.ungrouped).toEqual(['1', '2']);
    });

    it('should remove terminals from containers when preserveTerminals is false', () => {
      const group = model.createGroup('Ephemeral');
      model.registerTerminal('1', group.id);

      const members = model.deleteGroup(group.id, false);
      expect(members).toEqual(['1']);
      expect(model.ungrouped).toEqual([]);
    });
  });

  describe('#moveTerminal()', () => {
    it('should move terminals across pinned, groups, and ungrouped without duplicates', () => {
      const g1 = model.createGroup('Infra');
      const g2 = model.createGroup('ML');
      model.registerTerminal('1');
      model.registerTerminal('2');
      model.registerTerminal('3');

      model.pinTerminal('1');
      expect(model.pinned).toEqual(['1']);
      expect(model.ungrouped).toEqual(['2', '3']);

      model.moveTerminal('2', { zone: 'group', groupId: g1.id });
      expect(model.groups[0].terminalNames).toEqual(['2']);

      model.toggleGroupCollapsed(g2.id);
      model.moveTerminal('1', { zone: 'group', groupId: g2.id });
      expect(model.pinned).toEqual([]);
      expect(model.groups[1].terminalNames).toEqual(['1']);
      expect(model.groups[1].collapsed).toBe(false);

      model.moveTerminal('2', { zone: 'ungrouped', index: 0 });
      expect(model.ungrouped).toEqual(['2', '3']);
    });

    it('should reorder items within the same list accurately', () => {
      model.registerTerminal('1');
      model.registerTerminal('2');
      model.registerTerminal('3');

      model.moveTerminal('1', { zone: 'ungrouped', index: 3 });
      expect(model.ungrouped).toEqual(['2', '3', '1']);

      model.moveTerminal('1', { zone: 'ungrouped', index: 0 });
      expect(model.ungrouped).toEqual(['1', '2', '3']);
    });
  });

  describe('#syncRunning()', () => {
    it('should add newly discovered sessions and prune stopped sessions while keeping empty groups', () => {
      const group = model.createGroup('Agents');
      model.registerTerminal('1', group.id);
      model.renameTerminal('1', 'Build Agent');
      model.pinTerminal('2');

      const changed = model.syncRunning(['2', '3']);
      expect(changed).toBe(true);
      expect(model.groups).toHaveLength(1);
      expect(model.groups[0].terminalNames).toEqual([]);
      expect(model.getCustomTitle('1')).toBeUndefined();
      expect(model.pinned).toEqual(['2']);
      expect(model.ungrouped).toEqual(['3']);
    });
  });

  describe('#toJSON()', () => {
    it('should round-trip full state through fromJSON without loss', () => {
      const g = model.createGroup('Core', 'emerald');
      model.toggleGroupCollapsed(g.id);
      model.registerTerminal('1', g.id);
      model.pinTerminal('2');
      model.registerTerminal('3');
      model.renameTerminal('1', 'API Server');
      model.setMinimalTabMode(true);

      const snapshot = model.toJSON();
      const restored = new TerminalWorkspaceModel();
      restored.fromJSON(snapshot);

      expect(restored.pinned).toEqual(['2']);
      expect(restored.groups).toHaveLength(1);
      expect(restored.groups[0].name).toBe('Core');
      expect(restored.groups[0].color).toBe('emerald');
      expect(restored.groups[0].terminalNames).toEqual(['1']);
      expect(restored.ungrouped).toEqual(['3']);
      expect(restored.getCustomTitle('1')).toBe('API Server');
      expect(restored.minimalTabMode).toBe(true);
    });
  });
});
