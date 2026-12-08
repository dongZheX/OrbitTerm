// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { ReactWidget } from '@jupyterlab/ui-components';
import type { ServerConnection } from '@jupyterlab/services';
import type { ITranslator, TranslationBundle } from '@jupyterlab/translation';
import { nullTranslator } from '@jupyterlab/translation';
import * as React from 'react';
import type { IGitDiffFile, IGitDiffResponse } from './agentapi';
import { fetchGitDiff, removeGitWorktree } from './agentapi';

interface IVisualDiffViewProps {
  cwd: string;
  serverSettings: ServerConnection.ISettings;
  trans: TranslationBundle;
  onWorktreeRemoved?: () => void;
}

const VisualDiffView: React.FC<IVisualDiffViewProps> = ({
  cwd,
  serverSettings,
  trans,
  onWorktreeRemoved
}) => {
  const [data, setData] = React.useState<IGitDiffResponse | null>(null);
  const [loading, setLoading] = React.useState<boolean>(true);
  const [error, setError] = React.useState<string | null>(null);
  const [collapsed, setCollapsed] = React.useState<Record<string, boolean>>({});
  const [removing, setRemoving] = React.useState<boolean>(false);

  const reload = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchGitDiff(serverSettings, cwd);
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [cwd, serverSettings]);

  React.useEffect(() => {
    void reload();
  }, [reload]);

  const toggleFile = (filePath: string) => {
    setCollapsed(prev => ({ ...prev, [filePath]: !prev[filePath] }));
  };

  const handleRemoveWorktree = async () => {
    if (!data?.repoRoot || !data.isWorktree || removing) {
      return;
    }
    setRemoving(true);
    try {
      await removeGitWorktree(serverSettings, data.repoRoot, false, true);
      onWorktreeRemoved?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setRemoving(false);
    }
  };

  const renderDiffLines = (file: IGitDiffFile) => {
    const lines = file.diff.split('\n');
    return (
      <pre className="jp-GitDiff-code">
        {lines.map((line, idx) => {
          let cls = 'jp-GitDiff-line';
          if (line.startsWith('+++') || line.startsWith('---')) {
            cls = 'jp-GitDiff-line jp-mod-meta';
          } else if (line.startsWith('@@')) {
            cls = 'jp-GitDiff-line jp-mod-hunk';
          } else if (line.startsWith('+')) {
            cls = 'jp-GitDiff-line jp-mod-add';
          } else if (line.startsWith('-')) {
            cls = 'jp-GitDiff-line jp-mod-del';
          }
          return (
            <div key={idx} className={cls}>
              {line || ' '}
            </div>
          );
        })}
      </pre>
    );
  };

  return (
    <div className="jp-GitDiff">
      <div className="jp-GitDiff-header">
        <div className="jp-GitDiff-titleBlock">
          <span className="jp-GitDiff-branchBadge">
            {data?.branch ?? trans.__('git')}
          </span>
          {data?.isWorktree && (
            <span className="jp-GitDiff-worktreeTag">
              {trans.__('Worktree')}
            </span>
          )}
          <span className="jp-GitDiff-repoPath" title={data?.repoRoot ?? cwd}>
            {data?.repoRoot ?? cwd}
          </span>
        </div>
        <div className="jp-GitDiff-actions">
          {data && (
            <span className="jp-GitDiff-totals">
              <span className="jp-GitDiff-addCount">
                +{data.totalAdded ?? 0}
              </span>
              <span className="jp-GitDiff-delCount">
                -{data.totalDeleted ?? 0}
              </span>
            </span>
          )}
          <button
            type="button"
            className="jp-GitDiff-btn"
            onClick={() => {
              void reload();
            }}
          >
            {loading ? trans.__('Refreshing…') : trans.__('Refresh')}
          </button>
          {data?.isWorktree && (
            <button
              type="button"
              className="jp-GitDiff-btn jp-mod-danger"
              disabled={removing}
              onClick={() => {
                void handleRemoveWorktree();
              }}
            >
              {removing
                ? trans.__('Removing…')
                : trans.__('Cleanup Worktree')}
            </button>
          )}
        </div>
      </div>

      <div className="jp-GitDiff-body">
        {error && <div className="jp-GitDiff-empty">{error}</div>}
        {!error && loading && !data && (
          <div className="jp-GitDiff-empty">{trans.__('Loading diff…')}</div>
        )}
        {!error && data && !data.isRepo && (
          <div className="jp-GitDiff-empty">
            {trans.__('Directory is not a Git repository.')}
          </div>
        )}
        {!error && data && data.isRepo && data.files.length === 0 && (
          <div className="jp-GitDiff-empty">
            {trans.__('Working tree is clean — no uncommitted changes.')}
          </div>
        )}
        {!error &&
          data &&
          data.files.map(file => {
            const isCollapsed = Boolean(collapsed[file.path]);
            return (
              <section key={file.path} className="jp-GitDiff-file">
                <button
                  type="button"
                  className="jp-GitDiff-fileHeader"
                  onClick={() => toggleFile(file.path)}
                >
                  <span className="jp-GitDiff-chevron">
                    {isCollapsed ? '▸' : '▾'}
                  </span>
                  <span className="jp-GitDiff-statusPill">{file.status}</span>
                  <span className="jp-GitDiff-filePath">{file.path}</span>
                  <span className="jp-GitDiff-fileStats">
                    <span className="jp-GitDiff-addCount">+{file.added}</span>
                    <span className="jp-GitDiff-delCount">-{file.deleted}</span>
                  </span>
                </button>
                {!isCollapsed && renderDiffLines(file)}
              </section>
            );
          })}
      </div>
    </div>
  );
};

export class VisualDiffWidget extends ReactWidget {
  constructor(
    cwd: string,
    serverSettings: ServerConnection.ISettings,
    translator?: ITranslator
  ) {
    super();
    this._cwd = cwd;
    this._serverSettings = serverSettings;
    this._trans = (translator ?? nullTranslator).load('jupyterlab');
    this.id = `jp-git-diff-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    this.title.label = this._trans.__('Git Diff');
    this.title.caption = cwd;
    this.title.closable = true;
    this.addClass('jp-GitDiff-widget');
  }

  protected render(): React.ReactElement {
    return (
      <VisualDiffView
        cwd={this._cwd}
        serverSettings={this._serverSettings}
        trans={this._trans}
        onWorktreeRemoved={() => this.dispose()}
      />
    );
  }

  private _cwd: string;
  private _serverSettings: ServerConnection.ISettings;
  private _trans: TranslationBundle;
}
