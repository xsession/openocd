import { useEffect } from 'react';
import { useOpenOcd } from '../state/OpenOcdContext';
import type { SessionConfig } from '../types';
import { buildOpenOcdArgs, quoteCommand } from '../utils/config';
import { Card, Field, OutputPanel } from './common';

function ConfigPicker({ id, label, value, items, onChange }: {
  id: string;
  label: string;
  value: string;
  items?: Array<{ path: string; name: string; description?: string }>;
  onChange: (value: string) => void;
}) {
  const selected = items?.find(item => item.path === value);
  return (
    <Field label={label} hint={selected?.description ?? `${items?.length ?? 0} configurations discovered`}>
      <input list={id} value={value} onChange={event => onChange(event.target.value)} placeholder="Type or choose a .cfg path" />
      <datalist id={id}>
        {(items ?? []).map(item => <option key={item.path} value={item.path}>{item.description ?? item.name}</option>)}
      </datalist>
    </Field>
  );
}

export function SessionSetup() {
  const {
    session,
    setSession,
    catalog,
    scanningConfigs,
    scanConfigs,
    adapters,
    scanningAdapters,
    scanAdapters,
    wsConnected,
    status,
    launchProcess,
    stopProcess,
    connectTcl,
    disconnectTcl,
    settings,
    addLog
  } = useOpenOcd();

  useEffect(() => {
    if (wsConnected && !catalog && !scanningConfigs) void scanConfigs().catch(() => undefined);
    if (wsConnected && !adapters && !scanningAdapters) void scanAdapters().catch(() => undefined);
  }, [adapters, catalog, scanAdapters, scanConfigs, scanningAdapters, scanningConfigs, wsConnected]);

  function update<K extends keyof SessionConfig>(key: K, value: SessionConfig[K]) {
    setSession({ ...session, [key]: value });
  }

  const args = buildOpenOcdArgs(session, catalog?.root);
  const commandPreview = quoteCommand([session.executable || 'openocd', ...args]);
  const canLaunch = wsConnected && args.length > 0;

  function applyDetectedConfig(adapterName: string, configPath: string) {
    const next: SessionConfig = { ...session, mode: 'interface-target', interfaceCfg: configPath };
    setSession(next);
    const nextArgs = buildOpenOcdArgs(next, catalog?.root);
    addLog('action', `Selected detected interface ${adapterName}; debug interface config set to ${configPath}`);
    addLog('command', `PROCESS PREVIEW: ${quoteCommand([next.executable || 'openocd', ...nextArgs])}`);
  }

  return (
    <div className="two-column-page">
      <Card title="Session configuration" subtitle="Create reproducible OpenOCD launch configurations">
        <div className="form-grid">
          <Field label="OpenOCD executable" hint="Use openocd from PATH or an absolute executable path">
            <input value={session.executable} onChange={event => update('executable', event.target.value)} />
          </Field>
          <Field label="Working directory" hint="Relative to the repository root; '.' is the repository root">
            <input value={session.cwd} onChange={event => update('cwd', event.target.value)} />
          </Field>
        </div>

        <div className="segmented">
          <label className={session.mode === 'board' ? 'selected' : ''}>
            <input type="radio" checked={session.mode === 'board'} onChange={() => update('mode', 'board')} />
            Board config
          </label>
          <label className={session.mode === 'interface-target' ? 'selected' : ''}>
            <input type="radio" checked={session.mode === 'interface-target'} onChange={() => update('mode', 'interface-target')} />
            Interface + target
          </label>
          <label className={session.mode === 'custom' ? 'selected' : ''}>
            <input type="radio" checked={session.mode === 'custom'} onChange={() => update('mode', 'custom')} />
            Custom scripts
          </label>
        </div>

        {session.mode === 'board' && (
          <ConfigPicker id="board-list" label="Board" value={session.board} items={catalog?.boards} onChange={value => update('board', value)} />
        )}
        {session.mode === 'interface-target' && (
          <div className="form-grid">
            <ConfigPicker id="interface-list" label="Debug interface" value={session.interfaceCfg} items={catalog?.interfaces} onChange={value => update('interfaceCfg', value)} />
            <ConfigPicker id="target-list" label="Target" value={session.targetCfg} items={catalog?.targets} onChange={value => update('targetCfg', value)} />
          </div>
        )}
        {session.mode === 'custom' && (
          <Field label="Custom configuration files" hint="Space-separated paths, for example interface/cmsis-dap.cfg target/stm32f4x.cfg">
            <textarea rows={3} value={session.customFiles} onChange={event => update('customFiles', event.target.value)} />
          </Field>
        )}

        <Field label="Extra OpenOCD arguments" hint="Examples: -c &quot;adapter speed 4000&quot; -d3">
          <input value={session.extraArgs} onChange={event => update('extraArgs', event.target.value)} />
        </Field>

        <label className="check-row">
          <input type="checkbox" checked={session.autoConnect} onChange={event => update('autoConnect', event.target.checked)} />
          Automatically connect to the Tcl server after launch
        </label>
      </Card>

      <div className="stack">
        <Card
          title="Detected programming interfaces"
          subtitle="USB debug probes and JTAG/SWD adapters visible to this machine"
          actions={<button onClick={() => void scanAdapters().catch(() => undefined)} disabled={!wsConnected || scanningAdapters}>{scanningAdapters ? 'Scanning…' : 'Scan adapters'}</button>}
        >
          {adapters === undefined && !scanningAdapters && <p className="muted">Adapter scan has not run yet.</p>}
          {adapters?.length === 0 && !scanningAdapters && <p className="muted">No recognizable programming interface detected. Check USB power, drivers, and cable connections.</p>}
          <div className="adapter-list">
            {(adapters ?? []).map(adapter => (
              <article className="adapter-item" key={adapter.id}>
                <div className="adapter-head">
                  <div>
                    <strong>{adapter.name}</strong>
                    <span>{adapter.description ?? adapter.manufacturer ?? 'USB debug adapter'}</span>
                  </div>
                  <em className={`confidence ${adapter.confidence}`}>{adapter.confidence}</em>
                </div>
                <div className="adapter-meta">
                  {adapter.vendorId && adapter.productId && <span>USB {adapter.vendorId}:{adapter.productId}</span>}
                  {adapter.serial && <span>SN {adapter.serial}</span>}
                  {adapter.transport && <span>{adapter.transport}</span>}
                  {adapter.driver && <span>driver {adapter.driver}</span>}
                </div>
                {adapter.notes.length > 0 && <p>{adapter.notes.join(' ')}</p>}
                {adapter.childDevices.length > 1 && <small>USB interfaces: {adapter.childDevices.join(' · ')}</small>}
                <div className="adapter-configs">
                  {adapter.suggestedConfigs.map(config => (
                    <button
                      key={config}
                      className={session.interfaceCfg === config ? 'primary' : 'secondary'}
                      onClick={() => applyDetectedConfig(adapter.name, config)}
                    >
                      Use {config}
                    </button>
                  ))}
                </div>
              </article>
            ))}
          </div>
        </Card>

        <Card
          title="Configuration catalog"
          subtitle="Discovered from this repository's tcl directory"
          actions={<button onClick={() => void scanConfigs().catch(() => undefined)} disabled={!wsConnected || scanningConfigs}>{scanningConfigs ? 'Scanning…' : 'Rescan'}</button>}
        >
          <div className="catalog-stats">
            <span><strong>{catalog?.interfaces.length ?? 0}</strong> interfaces</span>
            <span><strong>{catalog?.targets.length ?? 0}</strong> targets</span>
            <span><strong>{catalog?.boards.length ?? 0}</strong> boards</span>
          </div>
          <p className="muted">Catalog root: {catalog?.root ?? 'not scanned yet'}</p>
        </Card>

        <Card title="Launch and connection" subtitle="Review the exact command before starting OpenOCD">
          <OutputPanel output={commandPreview} />
          <div className="button-row">
            <button className="primary" onClick={() => launchProcess(args)} disabled={!canLaunch}>{status.process.running ? 'Restart OpenOCD' : 'Launch OpenOCD'}</button>
            <button className="danger" onClick={stopProcess} disabled={!status.process.running}>Stop</button>
            {status.connected ? (
              <button className="secondary" onClick={() => void disconnectTcl()}>Disconnect Tcl</button>
            ) : (
              <button onClick={() => void connectTcl()} disabled={!wsConnected}>Connect {settings.host}:{settings.port}</button>
            )}
          </div>
          {!canLaunch && <p className="muted">Select at least one configuration file or add an extra argument.</p>}
          {status.process.running && <p className="muted">OpenOCD is running. The launch button will restart it with the current configuration; use Stop to terminate it without restarting.</p>}
          <small className="muted">Exact process and Tcl traffic is recorded in Logs as PROCESS TX and TCL TX entries.</small>
        </Card>
      </div>
    </div>
  );
}
