// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import {
  extractOsc7501Payloads,
  findLocalhostPortUrls,
  Osc7501Tracker,
  parseOsc7501
} from '../src/osc7501';

describe('parseOsc7501', () => {
  it('should parse a feature detection query', () => {
    expect(parseOsc7501('?')).toEqual({ kind: 'query' });
  });

  it('should parse a blocked report with base64 msg and title', () => {
    const msgB64 = Buffer.from('Allow pnpm db:migrate?').toString('base64');
    const titleB64 = Buffer.from('Redesign pricing page').toString('base64');
    const parsed = parseOsc7501(
      `state=blocked:kind=permission:app=claude:msg=${msgB64}:title=${titleB64}:progress=45`,
      1000
    );
    expect(parsed).toEqual({
      kind: 'report',
      record: {
        id: '',
        state: 'blocked',
        kind: 'permission',
        app: 'claude',
        msg: 'Allow pnpm db:migrate?',
        title: 'Redesign pricing page',
        progress: 45,
        updatedAt: 1000,
        startedAt: 1000
      }
    });
  });

  it('should discard reports whose decoded msg contains control characters', () => {
    const badB64 = Buffer.from('line1\nline2').toString('base64');
    expect(parseOsc7501(`state=working:msg=${badB64}`)).toBeNull();
  });

  it('should ignore unknown keys and malformed pairs', () => {
    const parsed = parseOsc7501(
      'brokenpair:state=working:futurekey=abc:app=pytest',
      2000
    );
    expect(parsed).toMatchObject({
      kind: 'report',
      record: {
        state: 'working',
        app: 'pytest'
      }
    });
  });
});

describe('Osc7501Tracker', () => {
  describe('#apply()', () => {
    it('should prioritize blocked over working across multiple record ids', () => {
      const tracker = new Osc7501Tracker();
      tracker.apply({
        id: 'build',
        state: 'working',
        app: 'vite',
        updatedAt: 100,
        startedAt: 100
      });
      const primary = tracker.apply({
        id: 'agent',
        state: 'blocked',
        kind: 'permission',
        app: 'claude',
        msg: 'Approve edit?',
        updatedAt: 200,
        startedAt: 200
      });
      expect(primary?.id).toBe('agent');
      expect(primary?.state).toBe('blocked');
    });

    it('should preserve startedAt while the same state persists', () => {
      const tracker = new Osc7501Tracker();
      tracker.apply({
        id: '',
        state: 'working',
        app: 'claude',
        msg: 'Step 1',
        updatedAt: 1000,
        startedAt: 1000
      });
      const next = tracker.apply({
        id: '',
        state: 'working',
        app: 'claude',
        msg: 'Step 2',
        updatedAt: 5000,
        startedAt: 5000
      });
      expect(next?.startedAt).toBe(1000);
      expect(next?.updatedAt).toBe(5000);
      expect(next?.msg).toBe('Step 2');
    });
  });
});

describe('extractOsc7501Payloads', () => {
  it('should extract ST and BEL terminated OSC 7501 payloads from raw stdout', () => {
    const raw =
      'hello \x1b]7501;state=blocked:app=claude\x1b\\ mid \x1b]7501;state=working:progress=50\x07 tail';
    expect(extractOsc7501Payloads(raw)).toEqual([
      'state=blocked:app=claude',
      'state=working:progress=50'
    ]);
  });
});

describe('findLocalhostPortUrls', () => {
  it('should extract localhost and 127.0.0.1 URLs with ports and paths', () => {
    const matches = findLocalhostPortUrls(
      'Local: http://localhost:5173/dashboard and http://127.0.0.1:6006'
    );
    expect(matches).toHaveLength(2);
    expect(matches[0].port).toBe(5173);
    expect(matches[0].path).toBe('/dashboard');
    expect(matches[1].port).toBe(6006);
    expect(matches[1].path).toBe('/');
  });
});
