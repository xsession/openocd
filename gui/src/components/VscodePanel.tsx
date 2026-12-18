import { useEffect, useRef, useState } from 'react';
import { useOpenOcd } from '../state/OpenOcdContext';
import { needsInstall, type ExtensionStatus, type VscodeStatus } from '../../shared/vscodeExtensions';
import { Card, OutputPanel } from './common';

const AUTO_KEY = 'openocd-studio.vscode.autoInstall';

const STATE_LABEL: Record<string, string> = {
  missing: 'missing',
  older: 'older',
  'other-build': 'other build',
  same: 'up to date',
  'newer-installed': 'newer',
  'no-local-build': 'no local build'
};

function short(commit?: string): string {
  return commit ? commit.slice(0, 7) : '';
}

/** "Open in VS Code" with the cortex-debug readiness check (our fork + its four dependencies). */
export function VscodePanel({ root }: { root: string }) {
  const { bridge, addLog } = useOpenOcd();
  const [status, setStatus] = useState<VscodeStatus | null>(null);
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState<'' | 'install' | 'open'>('');
  const [error, setError] = useState('');
  const [log, setLog] = useState<string[]>([]);
  const [autoInstall, setAutoInstall] = useState<boolean | null>(() => {
    const saved = typeof localStorage !== 'undefined' ? localStorage.getItem(AUTO_KEY) : null;
    return saved === null ? null : saved === '1';
  });
  const job = useRef('');

  useEffect(() => bridge.on('vscodeLog', payload => {
    const item = payload as { jobId: string; line: string };
    if (item.jobId === job.current) setLog(lines => [...lines.slice(-400), item.line]);
  }), [bridge]);

  async function check() {
    setChecking(true);
    setError('');
    try {
      setStatus(await bridge.vscodeStatus());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setChecking(false);
    }
  }

  useEffect(() => {
    if (bridge.connected) void check();
    return bridge.on('wsState', connected => { if (connected) void check(); });
  }, [bridge]); // eslint-disable-line react-hooks/exhaustive-deps

  const auto = autoInstall ?? status?.autoInstallDefault ?? true;
  function setAuto(value: boolean) {
    setAutoInstall(value);
    try { localStorage.setItem(AUTO_KEY, value ? '1' : '0'); } catch { /* private mode */ }
  }

  async function install() {
    job.current = `install-${Date.now()}`;
    setLog([]);
    setBusy('install');
    setError('');
    try {
      const result = await bridge.vscodeInstall(job.current, true);
      if (result.status) setStatus(result.status);
      addLog('info', `VS Code extensions: ${result.installed.length ? result.installed.map(i => `${i.id} ${i.from ? `${i.from} -> ` : ''}${i.to}`).join(', ') : 'nothing installed'}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy('');
    }
  }

  async function open() {
    if (!root.trim()) return;
    job.current = `open-${Date.now()}`;
    setLog([]);
    setBusy('open');
    setError('');
    try {
      const result = await bridge.openVscode(job.current, root.trim(), auto);
      setStatus(result.status);
      addLog('action', `VS Code: ${result.commandLine}`);
      for (const item of result.installed) addLog('info', `installed ${item.id} ${item.from ? `${item.from} -> ` : ''}${item.to}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy('');
    }
  }

  const exts = status?.extensions ?? [];
  const missingBuild = exts.filter(e => !e.build && e.buildMissing.length);
  return (
    <Card
      title="Open in VS Code"
      subtitle="Checks the cortex-debug fork and its four extensions in the VS Code about to open, installs the local builds, then opens the project"
      actions={<button disabled={checking || Boolean(busy)} onClick={() => void check()}>{checking ? 'Checking…' : 'Re-check'}</button>}
    >
      <div className="vscode-ready" data-testid="vscode-ready">
        <div className="muted" style={{ fontSize: '0.72rem', lineHeight: 1.5, overflowWrap: 'anywhere' }}>
          <div>VS Code: <span className="mono">{status ? (status.code || 'not found (set OPENOCD_STUDIO_CODE)') : '…'}</span>{status?.codeVersion ? ` · ${status.codeVersion}` : ''}</div>
          <div>Extensions: <span className="mono">{status?.extensionsDir ?? '…'}</span>{status?.isolated ? ' · isolated profile' : ''}</div>
          <div>Builds: <span className="mono">{status?.vsixDir ?? '…'}</span> · vsce: <span className="mono">{status ? (status.vsce ?? 'not found') : '…'}</span></div>
        </div>
        {exts.length > 0 && (
          <div className="table-wrap">
            <table>
              <thead><tr><th>Extension</th><th>Source</th><th>Local build</th><th>Installed</th><th /></tr></thead>
              <tbody>
                {exts.map(ext => <ExtensionRow key={ext.id} ext={ext} />)}
              </tbody>
            </table>
          </div>
        )}
        {status && (
          <div className={`callout ${status.ready ? 'good' : ''}`} style={{ fontSize: '0.74rem', overflowWrap: 'anywhere' }}>
            {status.ready
              ? 'Ready: all five extensions are installed and match the local builds.'
              : status.needsInstall
                ? (status.canInstall
                  ? `Some extensions are missing or older. ${auto ? '"Open in VS Code" builds and installs all five first.' : 'Automatic install is off.'}`
                  : 'Some extensions are missing or older, and not every one can be built here (see below). VS Code still opens.')
                : 'No install needed.'}
            {missingBuild.length > 0 && (
              <ul style={{ margin: '0.3rem 0 0', paddingLeft: '1.1rem' }}>
                {missingBuild.map(ext => (
                  <li key={ext.id}><b>{ext.id}</b>: missing {ext.buildMissing.join('; ')}{ext.buildCommand && <div className="mono" style={{ fontSize: '0.66rem' }}>{ext.buildCommand}</div>}</li>
                ))}
              </ul>
            )}
            {status.notes.map(note => <div key={note}>{note}</div>)}
          </div>
        )}
        <label className="check-row">
          <input type="checkbox" checked={auto} onChange={event => setAuto(event.target.checked)} />
          Build and install missing or older extensions automatically before opening
        </label>
        <div className="button-row">
          <button disabled={Boolean(busy) || !status?.code} onClick={() => void install()} title="Build (downloading build dependencies when missing) and install all five in dependency order">
            {busy === 'install' ? 'Installing…' : 'Build & install extensions'}
          </button>
          <button className="primary" disabled={Boolean(busy) || !root.trim() || !status?.code} onClick={() => void open()} title={`code ${root}`}>
            {busy === 'open' ? 'Opening…' : 'Open in VS Code'}
          </button>
          {error && <span className="error-text">{error}</span>}
        </div>
        {log.length > 0 && <OutputPanel output={log.join('\n')} />}
      </div>
    </Card>
  );
}

function ExtensionRow({ ext }: { ext: ExtensionStatus }) {
  const good = ext.state === 'same' || ext.state === 'newer-installed';
  return (
    <tr title={ext.message}>
      <td>
        <div className="mono strong" style={{ fontSize: '0.7rem' }}>{ext.id}</div>
        {ext.upstreamInstalled.map(u => (
          <div key={u.id} className="muted" style={{ fontSize: '0.64rem' }}>upstream {u.id} {u.version} also installed: the fork is needed for dsPIC/C2000 targetCore</div>
        ))}
      </td>
      <td className="mono" style={{ fontSize: '0.68rem' }}>{ext.sourceVersion ? `${ext.sourceVersion} ${short(ext.sourceCommit)}` : <span className="muted">not checked out</span>}</td>
      <td className="mono" style={{ fontSize: '0.68rem' }}>
        {ext.build ? `${ext.build.version} ${short(ext.build.commit)}` : <span className="muted">none</span>}
        {ext.buildStale && <div className="muted">older than source</div>}
      </td>
      <td className="mono" style={{ fontSize: '0.68rem' }}>{ext.installed ? `${ext.installed.version} ${short(ext.installed.commit)}` : <span className="muted">—</span>}</td>
      <td>
        <span className={`status-pill ${good ? 'active' : ''}`} style={{ whiteSpace: 'nowrap' }}><i />{STATE_LABEL[ext.state] ?? ext.state}</span>
        {needsInstall(ext.state) && <div className="muted" style={{ fontSize: '0.64rem' }}>-&gt; install</div>}
      </td>
    </tr>
  );
}
