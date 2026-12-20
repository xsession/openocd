import { useState } from 'react';
import { useOpenOcd } from '../state/OpenOcdContext';
import type { PinConfigReport, ScanKind } from '../../shared/pinconfig';
import type { PinExportReport } from '../../shared/pinconfigExport';
import { Card, EmptyState, OutputPanel } from './common';

export interface PinConfigProject {
  name: string;
  dir: string;
  device?: string;
}

const FORMAT_LABEL: Record<string, string> = {
  ioc: 'STM32CubeMX .ioc',
  mcc: 'MCC generated pin code',
  'init-code': 'TRIS/LAT/ANSEL/PPS init code',
  syscfg: 'SysConfig .syscfg',
  'c2000-code': 'C2000 GPIO code',
  none: 'nothing found'
};

/** "Make pin configurator project" for the imported projects: scan, match a board, write pin_config.zpinproj. */
export function PinConfigPanel({ kind, projects }: { kind: ScanKind; projects: PinConfigProject[] }) {
  const { bridge, addLog } = useOpenOcd();
  const [busy, setBusy] = useState('');
  const [reports, setReports] = useState<Record<string, PinConfigReport>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [configurator, setConfigurator] = useState<{ url?: string; error?: string; busy?: boolean }>({});
  const [fetchDatasheet, setFetchDatasheet] = useState(true);
  const [exports, setExports] = useState<Record<string, PinExportReport>>({});
  const [newDirs, setNewDirs] = useState<Record<string, string>>({});

  const pinFile = (dir: string) => `${dir}${dir.includes('\\') && !dir.includes('/') ? '\\' : '/'}pin_config.zpinproj`;

  /** pin_config.zpinproj (as pin_configurator saved it) back into this project, or into a new one. */
  async function writeBack(project: PinConfigProject, mode: 'update' | 'new', write: boolean) {
    const outDir = (newDirs[project.dir] ?? '').trim();
    if (mode === 'new' && !outDir) { setErrors(current => ({ ...current, [project.dir]: 'Enter the folder for the new project first.' })); return; }
    setBusy(`${project.dir}:back-${mode}-${write}`);
    setErrors(current => ({ ...current, [project.dir]: '' }));
    try {
      const report = await bridge.exportPinConfig({ pinProject: pinFile(project.dir), kind, mode, projectDir: project.dir, outDir: mode === 'new' ? outDir : undefined, write });
      setExports(current => ({ ...current, [project.dir]: report }));
      if (write) addLog('info', `pin_configurator -> ${report.kind} (${report.mode}): ${report.files.map(f => `${f.path} ${f.action}`).join(', ')}`);
    } catch (error) {
      setErrors(current => ({ ...current, [project.dir]: error instanceof Error ? error.message : String(error) }));
    } finally {
      setBusy('');
    }
  }

  async function run(project: PinConfigProject, write: boolean) {
    setBusy(`${project.dir}:${write}`);
    setErrors(current => ({ ...current, [project.dir]: '' }));
    try {
      const report = await bridge.makePinConfig({ kind, projectDir: project.dir, device: project.device, write, fetchDatasheet });
      setReports(current => ({ ...current, [project.dir]: report }));
      if (report.written) addLog('info', `pin_configurator project written: ${report.file} (${report.counts.exact} exact, ${report.counts.approximate} approximate, ${report.counts.unmatched} unmatched)`);
    } catch (error) {
      setErrors(current => ({ ...current, [project.dir]: error instanceof Error ? error.message : String(error) }));
    } finally {
      setBusy('');
    }
  }

  async function openConfigurator() {
    setConfigurator({ busy: true });
    try {
      const started = await bridge.startPinConfigurator();
      setConfigurator({ url: started.url });
      addLog('info', `pin_configurator ${started.started ? 'started' : 'running'} at ${started.url}${started.pid ? ` (pid ${started.pid})` : ''}`);
      window.open(started.url, '_blank', 'noopener');
    } catch (error) {
      setConfigurator({ error: error instanceof Error ? error.message : String(error) });
    }
  }

  return (
    <Card title="Pin configurator project" subtitle="Scan the project's pin setup and write it as a pin_configurator project (pin_config.zpinproj); after editing it in pin_configurator, write it back">
      <label className="check-row" style={{ fontSize: '0.74rem' }}>
        <input type="checkbox" checked={fetchDatasheet} onChange={event => setFetchDatasheet(event.target.checked)} />
        When pin_configurator does not know the chip, download its data sheet and make the board from it (pin_configurator's parser)
      </label>
      {projects.length === 0 ? (
        <EmptyState title="No project selected">Import a folder and tick a project.</EmptyState>
      ) : projects.map(project => {
        const report = reports[project.dir];
        const error = errors[project.dir];
        return (
          <div key={project.dir} className="stack" style={{ gap: '0.45rem', marginBottom: '0.8rem' }}>
            <div className="button-row">
              <strong style={{ marginRight: 'auto' }}>{project.name}{project.device ? <span className="muted mono"> · {project.device}</span> : null}</strong>
              <button disabled={Boolean(busy)} onClick={() => void run(project, false)} title="Scan and match, write nothing">Scan pins</button>
              <button className="primary" disabled={Boolean(busy)} onClick={() => void run(project, true)} title="Write pin_config.zpinproj into the project folder">
                {busy === `${project.dir}:true` ? 'Writing…' : 'Make pin configurator project'}
              </button>
            </div>
            {busy.startsWith(`${project.dir}:`) && <span className="muted" style={{ fontSize: '0.72rem' }}>{busy.includes(':back-')
              ? 'Working… loading the board and writing the project files.'
              : `Working… scanning the project${fetchDatasheet ? '; a chip pin_configurator does not know yet gets its data sheet downloaded and parsed first (up to a few minutes)' : ''}.`}</span>}
            {error && <span className="error-text">{error}</span>}
            {report && <PinConfigResult report={report} />}
            <div className="button-row" style={{ fontSize: '0.74rem' }}>
              <span className="muted" style={{ marginRight: 'auto' }} title={pinFile(project.dir)}>
                From pin_config.zpinproj back to {kind === 'stm32' ? 'the .ioc (CubeMX regenerates the code)' : kind === 'ccs' ? 'pin_config_gpio.c/.h' : 'mcc_generated_files/system/pins.c/.h'}:
              </span>
              <button disabled={Boolean(busy)} onClick={() => void writeBack(project, 'update', false)} title="Show what would be written, change nothing">Preview</button>
              <button className="primary" disabled={Boolean(busy)} onClick={() => void writeBack(project, 'update', true)}
                title="Write the pins as pin_configurator has them into this project (a changed .ioc or configurations.xml is kept as .bak first)">
                {busy === `${project.dir}:back-update-true` ? 'Writing…' : 'Write back to project'}
              </button>
            </div>
            <div className="button-row" style={{ fontSize: '0.74rem' }}>
              <input style={{ flex: 1, minWidth: 200 }} value={newDirs[project.dir] ?? ''} placeholder="folder for a new project"
                onChange={event => { const value = event.target.value; setNewDirs(current => ({ ...current, [project.dir]: value })); }} />
              <button disabled={Boolean(busy)} onClick={() => void writeBack(project, 'new', true)}
                title={kind === 'stm32' ? 'A new .ioc there (from this project\'s .ioc, with the pins from pin_configurator)' : kind === 'ccs' ? 'pin_config_gpio.c/.h there' : 'A new MPLAB X project (.X) there, made by pin_configurator\'s generator'}>
                {busy === `${project.dir}:back-new-true` ? 'Writing…' : 'New project from pins'}
              </button>
            </div>
            {exports[project.dir] && <PinExportResult report={exports[project.dir]} />}
            {report?.written && (
              <div className="callout good" style={{ fontSize: '0.74rem' }}>
                Written <span className="mono">{report.file}</span>. In pin_configurator use <b>Load Project File</b> with this path
                (in the embeddyn Lab: the Pins workspace).{' '}
                <button onClick={() => void navigator.clipboard?.writeText(report.file ?? '')}>Copy path</button>{' '}
                <button className="primary" disabled={configurator.busy} onClick={() => void openConfigurator()}>Open pin configurator</button>
                {configurator.url && <> <a href={configurator.url} target="_blank" rel="noreferrer" className="mono">{configurator.url}</a></>}
                {configurator.error && <div className="error-text">{configurator.error}</div>}
              </div>
            )}
          </div>
        );
      })}
    </Card>
  );
}

function PinConfigResult({ report }: { report: PinConfigReport }) {
  const { scan, match, counts } = report;
  const covered = Boolean(match.boardId);
  return (
    <>
      <div className="metrics-grid" style={{ gridTemplateColumns: 'repeat(4, 1fr)' }}>
        <div className="metric"><span>Source</span><strong style={{ fontSize: '0.72rem' }}>{FORMAT_LABEL[scan.format] ?? scan.format}</strong></div>
        <div className="metric good"><span>Exact</span><strong>{counts.exact}</strong></div>
        <div className="metric warn"><span>Approximate</span><strong className={counts.approximate ? 'warn' : ''}>{counts.approximate}</strong></div>
        <div className="metric"><span>Unmatched</span><strong className={counts.unmatched ? 'warn' : ''}>{counts.unmatched}</strong></div>
      </div>
      <div className={`callout ${covered ? 'good' : ''}`} style={{ fontSize: '0.74rem' }}>
        <b>{covered ? 'Board' : 'Not covered'}:</b> {match.message || 'no device'}
        {match.needed && <div><b>Needed:</b> {match.needed}</div>}
        {!covered && scan.pinCount > 0 && <div>The scan found {scan.pinCount} pin setting(s); nothing is written until pin_configurator has the device.</div>}
        {report.pinConfigurator.error && <div className="error-text">{report.pinConfigurator.error}</div>}
      </div>
      {report.datasheet && (
        <div className={`callout ${report.datasheet.error ? '' : 'good'}`} style={{ fontSize: '0.74rem' }}>
          <b>Data sheet:</b>{' '}
          {report.datasheet.error
            ? <span className="error-text">{report.datasheet.error}</span>
            : <>
                <span className="mono">{report.datasheet.pdf}</span> → {report.datasheet.parsed?.packages.map(p => `${p.name} (${p.pins} pins)`).join(', ')},{' '}
                {report.datasheet.parsed?.muxPins} pins with functions; boards <span className="mono">{report.datasheet.boards?.map(b => b.id).join(', ')}</span>
                <div className="muted">Kept in <span className="mono">{report.datasheet.folder}</span> beside pin_configurator's own boards. Check the pin functions against the data sheet: they were read from its tables.</div>
              </>}
        </div>
      )}
      {report.rows.length > 0 && (
        <div className="table-wrap" style={{ maxHeight: 260, overflow: 'auto' }}>
          <table>
            <thead><tr><th>Pin</th><th>#</th><th>Label</th><th>Mode</th><th>Source signal</th><th>pin_configurator function</th><th /></tr></thead>
            <tbody>
              {report.rows.map((row, index) => (
                <tr key={`${row.pin}-${index}`} title={[row.source, row.note].filter(Boolean).join('\n')}>
                  <td className="mono">{row.boardPinName ?? row.pin}</td>
                  <td className="mono muted">{row.boardPin ?? '—'}</td>
                  <td>{row.label ?? ''}</td>
                  <td className="mono" style={{ fontSize: '0.68rem' }}>{row.mode}</td>
                  <td className="mono" style={{ fontSize: '0.68rem' }}>{row.signal ?? ''}</td>
                  <td className="mono" style={{ fontSize: '0.68rem' }}>{row.af ?? <span className="muted">none</span>}</td>
                  <td><span className={`status-pill ${row.status === 'exact' ? 'active' : ''}`} title={row.note}><i />{row.status}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {scan.system && scan.system.items.length > 0 && (
        <div className="muted" style={{ fontSize: '0.72rem', margin: '0.3rem 0' }}>
          <b>System settings</b> (tabs.system; edit them in pin_configurator's System Configurator workspace):{' '}
          {Object.entries(scan.system.items.reduce<Record<string, number>>((acc, i) => ({ ...acc, [i.group]: (acc[i.group] ?? 0) + 1 }), {})).map(([g, n]) => `${g} ${n}`).join(', ')}
          {Object.keys(scan.system.derived).length > 0 && <> · {Object.entries(scan.system.derived).map(([k, v]) => `${k} ${v}`).join(' · ')}</>}
        </div>
      )}
      {(report.notes.length > 0 || Object.keys(scan.clock).length > 0 || Object.keys(scan.configBits).length > 0) && (
        <details>
          <summary className="muted" style={{ cursor: 'pointer', fontSize: '0.72rem' }}>Notes, clock and configuration bits (kept in tabs.project_import)</summary>
          <OutputPanel output={[
            ...report.notes.map(n => `note: ${n}`),
            ...(scan.peripherals.length ? [`peripherals in use: ${scan.peripherals.join(', ')}`] : []),
            ...(report.enabledPeripherals.length ? [`enabled in the project: ${report.enabledPeripherals.join(', ')}`] : []),
            ...Object.entries(scan.clock).map(([k, v]) => `clock ${k} = ${v}`),
            ...Object.entries(scan.configBits).map(([k, v]) => `config ${k} = ${v}`)
          ].join('\n')} />
        </details>
      )}
    </>
  );
}

function PinExportResult({ report }: { report: PinExportReport }) {
  return (
    <div className={`callout ${report.files.some(f => f.action === 'written' || f.action === 'updated') ? 'good' : ''}`} style={{ fontSize: '0.74rem' }}>
      <b>{report.mode === 'new' ? 'New project' : 'Write back'}</b> ({report.kind}, {report.device}, {report.pins} pins from {report.board}):
      <OutputPanel output={[
        ...report.files.map(f => `${f.action === 'preview' ? '~' : f.action === 'unchanged' ? '=' : '+'} ${f.path} (${f.action}, ${f.bytes} bytes${f.backup ? `; was kept as ${f.backup}` : ''})`),
        ...(report.system ? [
          `system settings: ${report.system.applied.length ? `${report.system.applied.length} changed` : 'none changed'}`,
          ...report.system.applied.map(a => `  ${a}`),
          ...Object.entries(report.system.derived).map(([k, v]) => `  ${k}: ${v}`)
        ] : []),
        ...report.warnings.map(w => `warn: ${w}`),
        ...report.notes.map(n => `next: ${n}`),
        ...report.files.filter(f => f.content).flatMap(f => ['', `----- ${f.path}`, f.content ?? ''])
      ].join('\n')} />
    </div>
  );
}
