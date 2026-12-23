import { useEffect, useMemo, useState } from 'react';
import type { ChipIdentity } from '../../shared/identify';
import type { DetectedAdapter } from '../../shared/protocol';
import { sessionLabel, useOpenOcd } from '../state/OpenOcdContext';
import type { PageId, SessionConfig } from '../types';
import { adapterSerial, lastOpenOcdError, launchProblem, withAdapterSerial } from '../utils/session';
import { buildOpenOcdArgs, quoteCommand } from '../utils/config';
import { PathInput } from './PathInput';
import { Card, Field, OutputPanel } from './common';

function ConfigPicker({ id, label, value, items, onChange }: {
  id: string;
  label: string;
  value: string;
  items?: Array<{ path: string; name: string; description?: string }>;
  onChange: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [cursor, setCursor] = useState(0);
  const selected = items?.find(item => item.path === value);
  // Every word typed must be in the path or the description; names that start with the text come first.
  const matches = useMemo(() => {
    const words = value.toLowerCase().split(/\s+/).filter(Boolean);
    if (selected && !open) return [];
    const found = (items ?? []).filter(item => {
      const text = `${item.path} ${item.description ?? ''}`.toLowerCase();
      return words.every(word => text.includes(word));
    });
    const first = words[0] ?? '';
    found.sort((a, b) => Number(b.name.toLowerCase().startsWith(first)) - Number(a.name.toLowerCase().startsWith(first)));
    return found.slice(0, 60);
  }, [items, open, selected, value]);
  const total = items?.length ?? 0;
  const choose = (path: string) => {
    onChange(path);
    setOpen(false);
  };
  const known = !value || Boolean(selected) || total === 0;
  return (
    <Field label={label} hint={selected?.description ?? (known ? `${total} configurations: type part of a name to filter` : 'Not in the catalog: it is passed to OpenOCD as typed')}>
      <div className="config-picker" id={id}>
        <input
          value={value}
          role="combobox"
          aria-expanded={open}
          aria-controls={`${id}-options`}
          autoComplete="off"
          spellCheck={false}
          placeholder="Type to filter, for example stm32f4"
          onFocus={() => setOpen(true)}
          onBlur={() => window.setTimeout(() => setOpen(false), 120)}
          onChange={event => { onChange(event.target.value); setOpen(true); setCursor(0); }}
          onKeyDown={event => {
            if (event.key === 'ArrowDown') { event.preventDefault(); setOpen(true); setCursor(current => Math.min(current + 1, matches.length - 1)); }
            else if (event.key === 'ArrowUp') { event.preventDefault(); setCursor(current => Math.max(current - 1, 0)); }
            else if (event.key === 'Enter' && open && matches[cursor]) { event.preventDefault(); choose(matches[cursor].path); }
            else if (event.key === 'Escape') setOpen(false);
          }}
        />
        {value && <button type="button" className="config-clear" title="Clear" onMouseDown={event => { event.preventDefault(); onChange(''); setOpen(true); }}>×</button>}
        {open && matches.length > 0 && (
          <ul className="config-options" id={`${id}-options`} role="listbox">
            {matches.map((item, index) => (
              <li key={item.path} role="option" aria-selected={index === cursor} className={index === cursor ? 'active' : ''}
                onMouseDown={event => { event.preventDefault(); choose(item.path); }} onMouseEnter={() => setCursor(index)}>
                <strong>{item.path}</strong>
                {item.description && <span>{item.description}</span>}
              </li>
            ))}
            {matches.length === 60 && <li className="more">More match: keep typing to narrow the list</li>}
          </ul>
        )}
      </div>
    </Field>
  );
}

export function SessionSetup({ go }: { go: (page: PageId) => void }) {
  const {
    session,
    setSession,
    recentSessions,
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
    addLog,
    logs,
    bridge
  } = useOpenOcd();
  const [chips, setChips] = useState<Record<string, ChipIdentity>>({});
  const [identifying, setIdentifying] = useState(false);

  useEffect(() => {
    if (wsConnected && !catalog && !scanningConfigs) void scanConfigs().catch(() => undefined);
    if (wsConnected && !adapters && !scanningAdapters) void scanAdapters().catch(() => undefined);
  }, [adapters, catalog, scanAdapters, scanConfigs, scanningAdapters, scanningConfigs, wsConnected]);

  function update<K extends keyof SessionConfig>(key: K, value: SessionConfig[K]) {
    setSession({ ...session, [key]: value });
  }

  const args = buildOpenOcdArgs(session, catalog?.root);
  const commandPreview = quoteCommand([session.executable || 'openocd', ...args]);
  const problem = launchProblem(session);
  const canLaunch = wsConnected && args.length > 0 && !problem;
  const failure = !status.process.running ? lastOpenOcdError(logs) : '';
  const serial = adapterSerial(session.extraArgs);
  const sameKind = (adapters ?? []).reduce<Record<string, number>>((count, adapter) => {
    const key = `${adapter.vendorId}:${adapter.productId}`;
    return { ...count, [key]: (count[key] ?? 0) + 1 };
  }, {});

  function applyDetectedConfig(adapterName: string, configPath: string, probeSerial?: string, product?: string) {
    const next: SessionConfig = { ...session, mode: 'interface-target', interfaceCfg: configPath,
      extraArgs: probeSerial !== undefined ? withAdapterSerial(session.extraArgs, probeSerial, product) : withAdapterSerial(session.extraArgs, '') };
    setSession(next);
    const nextArgs = buildOpenOcdArgs(next, catalog?.root);
    addLog('action', `Selected detected interface ${adapterName}; debug interface config set to ${configPath}`);
    addLog('command', `PROCESS PREVIEW: ${quoteCommand([next.executable || 'openocd', ...nextArgs])}`);
  }

  /** Use a probe and the chip found behind it: interface, target, and the serial when probes share a USB ID. */
  function applyIdentified(adapter: DetectedAdapter, chip: ChipIdentity, target: string, list: DetectedAdapter[] = adapters ?? []) {
    const interfaceCfg = chip.interfaceCfg ?? adapter.suggestedConfigs[0] ?? session.interfaceCfg;
    const twins = list.filter(other => other.vendorId === adapter.vendorId && other.productId === adapter.productId).length > 1;
    const next: SessionConfig = {
      ...session, mode: 'interface-target', interfaceCfg, targetCfg: target,
      extraArgs: withAdapterSerial(session.extraArgs, twins && adapter.serial ? adapter.serial : '', twins ? adapter.product : '')
    };
    setSession(next);
    addLog('action', `${adapter.name}: ${chip.summary} -> interface/${interfaceCfg} + target/${target}`);
    addLog('command', `PROCESS PREVIEW: ${quoteCommand([next.executable || 'openocd', ...buildOpenOcdArgs(next, catalog?.root)])}`);
  }

  /** Scan the USB probes, then read which chip is behind each one (read-only) and fill the target when clear. */
  async function scanAndIdentify() {
    let found: DetectedAdapter[];
    try { found = await scanAdapters(); } catch { return; }
    if (!found.length) return;
    if (status.process.running) addLog('info', 'OpenOCD is running: the probe it uses is busy and cannot be identified until it is stopped');
    setIdentifying(true);
    try {
      const results = await bridge.identifyTargets(found, session.executable);
      setChips(Object.fromEntries(results.map(result => [result.adapterId, result])));
      for (const result of results) {
        const adapter = found.find(item => item.id === result.adapterId);
        addLog(result.ok ? 'info' : 'error', `${adapter?.name ?? result.adapterId}${result.serial ? ` (SN ${result.serial})` : ''}: ${result.summary}`);
      }
      const exact = results.filter(result => result.ok && result.targets.length === 1);
      if (exact.length === 1) {
        const adapter = found.find(item => item.id === exact[0].adapterId);
        if (adapter) applyIdentified(adapter, exact[0], exact[0].targets[0], found);
      } else if (exact.length > 1) {
        addLog('info', `${exact.length} chips identified: pick one with its Use button`);
      }
    } catch (error) {
      addLog('error', error instanceof Error ? error.message : String(error));
    } finally {
      setIdentifying(false);
    }
  }

  return (
    <div className="two-column-page">
      <div className="stack">
      <Card title="Session configuration" subtitle="Create reproducible OpenOCD launch configurations">
        <div className="form-grid">
          <Field label="OpenOCD executable" hint="Use openocd from PATH or an absolute executable path">
            <PathInput value={session.executable} onChange={value => update('executable', value)} title="Choose the openocd executable" />
          </Field>
          <Field label="Working directory" hint="Relative to the repository root; '.' is the repository root">
            <PathInput value={session.cwd} onChange={value => update('cwd', value)} mode="dir" />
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

        {recentSessions.length > 0 && (
          <Card title="Recent sessions" subtitle="Configurations launched from this browser; click one to use it again">
            <div className="adapter-configs">
              {recentSessions.map((recent, index) => (
                <button key={index} className={sessionLabel(recent) === sessionLabel(session) ? 'primary' : 'secondary'}
                  title={recent.extraArgs ? `Extra arguments: ${recent.extraArgs}` : undefined} onClick={() => setSession(recent)}>
                  {sessionLabel(recent)}
                </button>
              ))}
            </div>
          </Card>
        )}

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
      </div>

      <div className="stack">
        <Card title="Launch and connection" subtitle={sessionLabel(session) || 'The command OpenOCD will be started with'}>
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
          {problem && <p className="callout">{problem}</p>}
          {!wsConnected && <p className="callout bad">No connection to the OpenOCD Studio server.</p>}
          {failure && <p className="callout bad">OpenOCD stopped: {failure}</p>}
          {status.connected && <p className="callout good">Connected. <button className="ghost" onClick={() => go('targets')}>Look at the targets</button></p>}
          {status.process.running && <p className="muted">OpenOCD is running. The launch button will restart it with the current configuration; use Stop to terminate it without restarting.</p>}
          <small className="muted">Exact process and Tcl traffic is recorded in Logs as PROCESS TX and TCL TX entries.</small>
        </Card>
        <Card
          title="Detected programming interfaces"
          subtitle="USB debug probes and JTAG/SWD adapters visible to this machine"
          actions={
            <div className="button-row">
              <button onClick={() => void scanAdapters().catch(() => undefined)} disabled={!wsConnected || scanningAdapters || identifying}>{scanningAdapters && !identifying ? 'Scanning…' : 'Scan adapters'}</button>
              <button className="primary" onClick={() => void scanAndIdentify()} disabled={!wsConnected || scanningAdapters || identifying}
                title="Scan the probes, read which chip is connected to each (debug ID registers only: no halt, no reset), and fill the target">
                {identifying ? 'Identifying chips…' : 'Scan and identify chips'}
              </button>
            </div>
          }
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
                {chips[adapter.id] && (() => {
                  const chip = chips[adapter.id];
                  return (
                    <div className={`callout ${chip.ok ? 'good' : 'bad'}`} title={chip.log ? 'OpenOCD output is in the details below' : undefined}>
                      <strong>{chip.ok ? 'Chip: ' : 'No chip identified: '}</strong>{chip.summary}
                      {chip.notes.length > 0 && <div className="muted">{chip.notes.join(' ')}</div>}
                      {chip.ok && chip.targets.length > 0 && (
                        <div className="adapter-configs">
                          {chip.targets.map(target => {
                            const inUse = session.mode === 'interface-target' && session.targetCfg === target && session.interfaceCfg === (chip.interfaceCfg ?? '');
                            return (
                              <button key={target} className={inUse ? 'primary' : 'secondary'} onClick={() => applyIdentified(adapter, chip, target)}>
                                {inUse ? 'In use: ' : 'Use '}{chip.interfaceCfg} + {target}
                              </button>
                            );
                          })}
                        </div>
                      )}
                      {chip.log && (
                        <details>
                          <summary className="muted">OpenOCD output</summary>
                          <OutputPanel output={chip.log} />
                        </details>
                      )}
                    </div>
                  );
                })()}
                {adapter.childDevices.length > 1 && <small>USB interfaces: {adapter.childDevices.join(' · ')}</small>}
                <div className="adapter-configs">
                  {adapter.suggestedConfigs.map(config => {
                    // Probes of one kind can only be told apart by serial number: then "Use" picks this one.
                    const several = (sameKind[`${adapter.vendorId}:${adapter.productId}`] ?? 0) > 1 && Boolean(adapter.serial);
                    const chosen = session.interfaceCfg === config && (!several || serial === adapter.serial);
                    return (
                      <button
                        key={config}
                        className={chosen ? 'primary' : 'secondary'}
                        title={several ? `Also adds -c "adapter serial ${adapter.serial}", since ${sameKind[`${adapter.vendorId}:${adapter.productId}`]} probes share this USB ID` : undefined}
                        onClick={() => applyDetectedConfig(adapter.name, config, several ? adapter.serial : undefined, adapter.product)}
                      >
                        {chosen ? 'In use: ' : 'Use '}{config}{several ? ` · SN ${adapter.serial}` : ''}
                      </button>
                    );
                  })}
                </div>
              </article>
            ))}
          </div>
        </Card>
      </div>
    </div>
  );
}
