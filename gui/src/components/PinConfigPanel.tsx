import { useState } from 'react';
import { useOpenOcd } from '../state/OpenOcdContext';
import type { PinConfigReport, ScanKind } from '../../shared/pinconfig';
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

  async function run(project: PinConfigProject, write: boolean) {
    setBusy(`${project.dir}:${write}`);
    setErrors(current => ({ ...current, [project.dir]: '' }));
    try {
      const report = await bridge.makePinConfig({ kind, projectDir: project.dir, device: project.device, write });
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
    <Card title="Pin configurator project" subtitle="Scan the project's pin setup and write it as a pin_configurator project (pin_config.zpinproj)">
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
            {error && <span className="error-text">{error}</span>}
            {report && <PinConfigResult report={report} />}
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
