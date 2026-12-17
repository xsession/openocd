import { useMemo, useState } from 'react';
import { useOpenOcd } from '../state/OpenOcdContext';
import { expectedArtifactPaths, type MplabxImportResult, type MplabxProject } from '../../shared/mplabx';
import { DEBUG_TOOLS, deviceProfile, type DebugToolId } from '../../shared/microchip';
import type { CcsImportResult, CcsProject } from '../../shared/ccs';
import type { CcsGenerateRequest, CcsSetupReport } from '../../shared/ccsSetup';
import type { VscodeGenerateRequest } from '../../shared/vscodeSetup';
import type { ProjectImportResult, VscodeGeneratePayload, VscodeSetupPayload } from '../../shared/protocol';
import { PathInput } from './PathInput';
import { Card, EmptyState, Field, OutputPanel } from './common';

type ImportKind = 'mplabx' | 'ccs';

function slugify(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

function joinRel(dir: string, rel: string): string {
  return `${dir.replace(/\\/g, '/')}/${rel}`;
}

function baseName(p: string | undefined): string {
  return p ? p.split(/[\\/]/).pop() ?? p : '';
}

/** Device shown for a CCS project: active/first ccxml device, else a build-config device. */
function ccsDevice(project: CcsProject): string | undefined {
  const activeRel = project.activeTargetConfig?.replace(/\\/g, '/');
  const active = project.targetConfigs.find(tc => activeRel && tc.path.replace(/\\/g, '/').endsWith(activeRel))
    ?? project.targetConfigs[0];
  return active?.device ?? project.buildConfigs.find(b => b.device)?.device;
}

export function ProjectPage() {
  const { bridge, addLog } = useOpenOcd();
  const [kind, setKind] = useState<ImportKind>('mplabx');
  const [importedKind, setImportedKind] = useState<ImportKind>('mplabx');
  const [root, setRoot] = useState('');
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState('');
  const [result, setResult] = useState<ProjectImportResult | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [tool, setTool] = useState<DebugToolId>('pk4');
  const [liveWatch, setLiveWatch] = useState(false);
  const [renode, setRenode] = useState(false);
  const [vdd, setVdd] = useState('');
  const [vpp, setVpp] = useState('');
  const [generating, setGenerating] = useState(false);
  const [report, setReport] = useState<VscodeSetupPayload | null>(null);
  const [written, setWritten] = useState(false);

  const mplabxResult = importedKind === 'mplabx' ? (result as MplabxImportResult | null) : null;
  const ccsResult = importedKind === 'ccs' ? (result as CcsImportResult | null) : null;
  const projects = (result?.projects ?? []) as Array<MplabxProject | CcsProject>;
  const selectedProjects = useMemo(
    () => projects.filter(p => selected.has(p.dir)),
    [projects, selected]
  );

  async function doImport() {
    const folder = root.trim();
    if (!folder) return;
    setImporting(true);
    setImportError('');
    setReport(null);
    setWritten(false);
    try {
      const imported = await bridge.importProject(kind, folder);
      setResult(imported);
      setImportedKind(kind);
      // Default: select every project that declares a device.
      setSelected(new Set((imported.projects as Array<MplabxProject | CcsProject>).filter(p => {
        if (kind === 'ccs') return (p as CcsProject).targetConfigs.length > 0;
        return Boolean((p as MplabxProject).device);
      }).map(p => p.dir)));
      addLog('info', `Imported ${imported.projects.length} project(s) from ${imported.root}`);
    } catch (error) {
      setImportError(error instanceof Error ? error.message : String(error));
    } finally {
      setImporting(false);
    }
  }

  function toggleProject(dir: string) {
    setSelected(current => {
      const next = new Set(current);
      if (next.has(dir)) next.delete(dir); else next.add(dir);
      return next;
    });
  }

  function buildRequest(write: boolean): VscodeGeneratePayload | undefined {
    if (!result) return undefined;
    if (importedKind === 'ccs') {
      const selections = (selectedProjects as CcsProject[]).map(project => ({ projectDir: project.dir }));
      if (!selections.length) return undefined;
      const request: CcsGenerateRequest = {
        projectRoot: result.root,
        selections,
        write,
        liveWatch,
        renode
      };
      return request;
    }
    const targets = (selectedProjects as MplabxProject[]).map(project => {
      const conf = project.configurations[0]?.name ?? 'default';
      const expected = expectedArtifactPaths(project.dir.split(/[\\/]/).pop() ?? project.name, conf);
      return {
        name: project.name,
        device: project.device ?? '',
        elfPath: project.debugElf,
        hexPath: project.programHex,
        expectedElfPath: project.debugElf ? undefined : joinRel(project.dir, expected.elf),
        expectedHexPath: project.programHex ? undefined : joinRel(project.dir, expected.hex)
      };
    }).filter(t => t.device);
    if (!targets.length) return undefined;
    const request: VscodeGenerateRequest = {
      projectRoot: result.root,
      targets,
      tool,
      write,
      liveWatch,
      renode,
      vdd: vdd.trim() || undefined,
      vpp: vpp.trim() || undefined
    };
    return request;
  }

  async function doGenerate(write: boolean) {
    const request = buildRequest(write);
    if (!request) return;
    setGenerating(true);
    try {
      const generated = await bridge.generateVscodeSetup(importedKind, request);
      setReport(generated);
      setWritten(write);
      const writtenCount = generated.files.filter(f => f.action === 'written' || f.action === 'merged').length;
      addLog('info', write
        ? `VS Code setup written: ${writtenCount} file(s) under ${result?.root}/.vscode`
        : `VS Code setup preview generated (${generated.files.length} file(s), nothing written)`);
      for (const warning of generated.warnings) addLog('info', `setup warning: ${warning}`);
    } catch (error) {
      addLog('error', error instanceof Error ? error.message : String(error));
    } finally {
      setGenerating(false);
    }
  }

  /** Substitute ${workspaceFolder} with the imported root for direct openocd launches. */
  function absExpr(expr: string | undefined): string {
    if (!expr) return '';
    return expr.replace(/\$\{workspaceFolder\}/g, (result?.root ?? '').replace(/\\/g, '/'));
  }

  function launchConfig(kind2: 'mplabx' | 'ccs', projectDir: string, suffix: 'debug' | 'program') {
    if (!report?.resolved.openocdPath || !report.resolved.scriptRoot) return;
    const name = baseName(projectDir);
    const slug = slugify(name);
    const cfgName = kind2 === 'ccs' ? `${slug}-target.cfg` : `${slug}-${suffix}.cfg`;
    const args = ['-s', report.resolved.scriptRoot, '-f', `${result?.root}/.vscode/openocd/${cfgName}`.replace(/\\/g, '/')];
    addLog('action', `${suffix === 'debug' ? 'Debug server' : 'Flash'}: ${report.resolved.openocdPath} ${args.join(' ')}`);
    try {
      bridge.launch(report.resolved.openocdPath, args, result?.root);
    } catch (error) {
      addLog('error', error instanceof Error ? error.message : String(error));
    }
  }

  /** Flash a CCS target directly: init + program + shutdown through the generated target cfg. */
  function ccsFlash(project: CcsProject) {
    const ccsReport = report as CcsSetupReport | null;
    const entry = ccsReport?.targets.find(t => t.name === project.name);
    const hexAbs = absExpr(entry?.hexRel);
    if (!report?.resolved.openocdPath || !report.resolved.scriptRoot || !hexAbs) return;
    const slug = slugify(project.name);
    const cfg = `${result?.root}/.vscode/openocd/${slug}-target.cfg`.replace(/\\/g, '/');
    const args = [
      '-s', report.resolved.scriptRoot,
      '-f', cfg,
      '-c', 'init',
      '-c', `program {${hexAbs}} verify reset run`,
      '-c', 'shutdown'
    ];
    addLog('action', `Flash ${project.name}: ${report.resolved.openocdPath} ${args.join(' ')}`);
    try {
      bridge.launch(report.resolved.openocdPath, args, result?.root);
    } catch (error) {
      addLog('error', error instanceof Error ? error.message : String(error));
    }
  }

  const ccsTargets = (report as CcsSetupReport | null)?.targets ?? [];

  return (
    <div className="two-column-page wide-left">
      <div className="stack">
        <Card
          title="Import firmware project"
          subtitle="Scan an MPLAB X workspace or CCS project folder for projects, devices and built artifacts"
        >
          <div className="form-grid">
            <Field label="Project kind">
              <div className="segmented">
                <label className={kind === 'mplabx' ? 'selected' : ''}>
                  <input type="radio" name="import-kind" checked={kind === 'mplabx'} onChange={() => setKind('mplabx')} />
                  MPLAB X
                </label>
                <label className={kind === 'ccs' ? 'selected' : ''}>
                  <input type="radio" name="import-kind" checked={kind === 'ccs'} onChange={() => setKind('ccs')} />
                  CCS
                </label>
              </div>
            </Field>
            <Field label="Project folder" hint="Absolute path of the MPLAB X workspace or CCS project/workspace root">
              <PathInput value={root} onChange={setRoot} mode="dir" placeholder="C:/Users/.../myproject" />
            </Field>
          </div>
          <div className="button-row">
            <button className="primary" disabled={importing || !root.trim()} onClick={() => void doImport()}>
              {importing ? 'Importing…' : 'Import'}
            </button>
            {importError && <span className="error-text">{importError}</span>}
          </div>
          {mplabxResult?.workspaceFile && <p className="muted">Workspace file: <span className="mono">{mplabxResult.workspaceFile}</span></p>}
          {(result?.warnings.length ?? 0) > 0 && (
            <OutputPanel output={result!.warnings.join('\n')} empty="" />
          )}
        </Card>

        <Card
          title="Projects"
          subtitle={result ? `${projects.length} project(s) found` : 'Import a folder to list its projects'}
        >
          {!result ? (
            <EmptyState title="Nothing imported">Enter a project folder and press Import.</EmptyState>
          ) : projects.length === 0 ? (
            <EmptyState title="No projects found">{result.warnings.join(' ') || 'No projects under this folder.'}</EmptyState>
          ) : importedKind === 'mplabx' ? (
            <MplabxProjectTable
              projects={mplabxResult!.projects}
              selected={selected}
              onToggle={toggleProject}
            />
          ) : (
            <CcsProjectTable
              projects={ccsResult!.projects}
              selected={selected}
              onToggle={toggleProject}
            />
          )}
        </Card>
      </div>

      <div className="stack">
        <Card
          title="VS Code + OpenOCD setup"
          subtitle="Generate cortex-debug launch.json/tasks.json and per-project OpenOCD configs under .vscode/"
        >
          {importedKind === 'mplabx' && (
            <div className="form-grid three">
              <Field label="Debug tool">
                <select value={tool} onChange={event => setTool(event.target.value as DebugToolId)}>
                  {Object.values(DEBUG_TOOLS).map(t => <option key={t.id} value={t.id}>{t.label}</option>)}
                </select>
              </Field>
              <Field label="MCHP_RI4_VDD" hint="blank = profile default">
                <input value={vdd} onChange={event => setVdd(event.target.value)} placeholder="3.3 / external" />
              </Field>
              <Field label="MCHP_RI4_VPP" hint="blank = profile default">
                <input value={vpp} onChange={event => setVpp(event.target.value)} placeholder="vdd / 12.0" />
              </Field>
            </div>
          )}
          <label className="check-row">
            <input type="checkbox" checked={liveWatch} onChange={event => setLiveWatch(event.target.checked)} />
            Enable cortex-debug liveWatch (brief core halt per sample)
          </label>
          <label className="check-row">
            <input type="checkbox" checked={renode} onChange={event => setRenode(event.target.checked)} />
            Also generate embeddyn Renode sessions (.vscode/renode/*.resc + attach config + “Renode” task per supported device)
          </label>
          <div className="button-row">
            <button disabled={generating || selectedProjects.length === 0} onClick={() => void doGenerate(false)}>
              Preview
            </button>
            <button className="primary" disabled={generating || selectedProjects.length === 0} onClick={() => void doGenerate(true)}>
              {generating ? 'Generating…' : 'Write .vscode files'}
            </button>
          </div>
          {report && (
            <>
              <div className="metrics-grid" style={{ gridTemplateColumns: 'repeat(3, 1fr)' }}>
                <div className="metric"><span>Files</span><strong>{report.files.length}</strong></div>
                <div className="metric"><span>Warnings</span><strong className={report.warnings.length ? 'warn' : ''}>{report.warnings.length}</strong></div>
                <div className="metric good"><span>Mode</span><strong>{written ? 'written' : 'preview'}</strong></div>
              </div>
              <OutputPanel
                output={[
                  ...report.files.map(f => `${f.action === 'written' || f.action === 'merged' ? '+' : '~'} ${f.path}`),
                  '',
                  'resolved:',
                  ...Object.entries(report.resolved).map(([k, v]) => `  ${k}: ${v}`),
                  '',
                  ...('targets' in report ? report.targets.map(t => `target ${t.name}: ${t.device ?? '?'} [${t.family}] ${t.interfacePath ?? 'no-interface'} + ${t.targetPath ?? 'no-target'}`) : []),
                  '',
                  ...report.warnings.map(w => `warn: ${w}`)
                ].join('\n')}
              />
              {written && report.resolved.openocdPath && importedKind === 'mplabx' && (
                <div className="button-row">
                  {selectedProjects.map(project => (
                    <span key={project.dir} style={{ display: 'inline-flex', gap: '0.3rem', alignItems: 'center' }}>
                      <button onClick={() => launchConfig('mplabx', project.dir, 'debug')} title="Start OpenOCD with the debug executive and GDB server">{project.name}: debug server</button>
                      <button onClick={() => launchConfig('mplabx', project.dir, 'program')} title="ICSP program + verify, then release">flash</button>
                    </span>
                  ))}
                </div>
              )}
              {written && report.resolved.openocdPath && importedKind === 'ccs' && (
                <div className="button-row">
                  {(selectedProjects as CcsProject[]).map(project => (
                    <span key={project.dir} style={{ display: 'inline-flex', gap: '0.3rem', alignItems: 'center' }}>
                      <button onClick={() => launchConfig('ccs', project.dir, 'debug')} title="Start OpenOCD with the generated target cfg (GDB server on :3333)">{project.name}: debug server</button>
                      <button onClick={() => ccsFlash(project)} title="OpenOCD program + verify + reset through the generated target cfg">flash</button>
                    </span>
                  ))}
                </div>
              )}
              {report.files.filter(f => f.content).slice(0, 1).map(f => (
                <details key={f.path}>
                  <summary className="muted" style={{ cursor: 'pointer', fontSize: '0.72rem' }}>{f.path}</summary>
                  <OutputPanel output={f.content ?? ''} />
                </details>
              ))}
            </>
          )}
        </Card>

        <Card title="Using the result" subtitle="What the generated files give you">
          {importedKind === 'mplabx' ? (
            <ul className="muted" style={{ margin: 0, paddingLeft: '1.1rem', fontSize: '0.74rem', lineHeight: 1.5 }}>
              <li><span className="mono">.vscode/launch.json</span> — cortex-debug launch (programs the HEX, then runs to <span className="mono">main</span>) and attach configurations.</li>
              <li><span className="mono">.vscode/tasks.json</span> — “Flash …” task: plain OpenOCD ICSP program + verify via the generated <span className="mono">*-program.cfg</span>.</li>
              <li><span className="mono">.vscode/openocd/*-debug.cfg</span> — loads the debug executive and serves GDB on :3333.</li>
              <li>Requires a debug build (XC16 <span className="mono">-g</span>, device <span className="mono">.gld</span>, <span className="mono">__ICD2RAM</span>/<span className="mono">__MPLAB_DEBUG</span>) and the xsession cortex-debug fork with <span className="mono">"targetCore": "dspic"</span>.</li>
            </ul>
          ) : (
            <ul className="muted" style={{ margin: 0, paddingLeft: '1.1rem', fontSize: '0.74rem', lineHeight: 1.5 }}>
              <li><span className="mono">.vscode/launch.json</span> — cortex-debug launch + attach for each project (<span className="mono">targetCore: "cortex-m"</span> or <span className="mono">"c2000"</span>).</li>
              <li><span className="mono">.vscode/tasks.json</span> — “Flash …” task: plain OpenOCD <span className="mono">program</span> + verify through the generated <span className="mono">*-target.cfg</span>; C2000 projects get a hex2000 conversion task first.</li>
              <li><span className="mono">.vscode/openocd/*-target.cfg</span> — probe interface, transport, speed and target sourced from the project’s .ccxml.</li>
              <li>Requires a matching GDB (<span className="mono">arm-none-eabi-gdb</span>, <span className="mono">c28x-elf-gdb</span> via tools/gdb-mcu) and, for C2000 flashing, TI <span className="mono">hex2000</span>.</li>
            </ul>
          )}
        </Card>
      </div>
    </div>
  );
}

function MplabxProjectTable({ projects, selected, onToggle }: {
  projects: MplabxProject[];
  selected: Set<string>;
  onToggle: (dir: string) => void;
}) {
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr><th /><th>Project</th><th>Device</th><th>Debug ELF</th><th>Program HEX</th><th /></tr>
        </thead>
        <tbody>
          {projects.map(project => {
            const warnings = project.warnings;
            const profile = project.device ? deviceProfile(project.device) : undefined;
            return (
              <tr key={project.dir} className={selected.has(project.dir) ? '' : 'muted'}>
                <td>
                  <input
                    type="checkbox"
                    checked={selected.has(project.dir)}
                    disabled={!project.device}
                    onChange={() => onToggle(project.dir)}
                  />
                </td>
                <td>
                  <div className="strong">{project.name}</div>
                  <div className="mono muted" style={{ fontSize: '0.66rem' }}>{project.dir}</div>
                  {warnings.length > 0 && (
                    <div className="muted" style={{ fontSize: '0.66rem' }} title={warnings.join('\n')}>! {warnings.length} warning(s)</div>
                  )}
                </td>
                <td className="mono">{project.device ?? '—'}</td>
                <td className="mono" style={{ fontSize: '0.68rem', maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={project.debugElf}>
                  {project.debugElf ? baseName(project.debugElf) : <span className="muted">not built</span>}
                </td>
                <td className="mono" style={{ fontSize: '0.68rem', maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={project.programHex}>
                  {project.programHex ? baseName(project.programHex) : <span className="muted">—</span>}
                </td>
                <td>
                  {project.device && (
                    <span className={`status-pill ${profile?.supported ? 'active' : ''}`} title={profile?.notes}>
                      <i />{profile ? (profile.supported ? 'supported' : 'unverified') : 'unknown device'}
                    </span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function CcsProjectTable({ projects, selected, onToggle }: {
  projects: CcsProject[];
  selected: Set<string>;
  onToggle: (dir: string) => void;
}) {
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr><th /><th>Project</th><th>Device</th><th>Family</th><th>Target config</th><th>Build config</th><th>Images</th><th /></tr>
        </thead>
        <tbody>
          {projects.map(project => {
            const device = ccsDevice(project);
            const mapping = project.deviceMapping;
            const activeRel = project.activeTargetConfig?.replace(/\\/g, '/');
            const active = project.targetConfigs.find(tc => activeRel && tc.path.replace(/\\/g, '/').endsWith(activeRel))
              ?? project.targetConfigs[0];
            const buildConfig = project.buildConfigs.find(b => b.isDebug) ?? project.buildConfigs[0];
            const debugImg = project.debugImage ? baseName(project.debugImage) : undefined;
            const progImg = project.programImage ? baseName(project.programImage) : undefined;
            return (
              <tr key={project.dir} className={selected.has(project.dir) ? '' : 'muted'}>
                <td>
                  <input
                    type="checkbox"
                    checked={selected.has(project.dir)}
                    disabled={mapping?.family === 'other' || mapping?.family === 'msp430'}
                    onChange={() => onToggle(project.dir)}
                  />
                </td>
                <td>
                  <div className="strong">{project.name}</div>
                  <div className="mono muted" style={{ fontSize: '0.66rem' }}>{project.dir}</div>
                  {project.warnings.length > 0 && (
                    <div className="muted" style={{ fontSize: '0.66rem' }} title={project.warnings.join('\n')}>! {project.warnings.length} warning(s)</div>
                  )}
                </td>
                <td className="mono">{device ?? '—'}</td>
                <td className="mono">{project.family ?? '—'}</td>
                <td className="mono" style={{ fontSize: '0.68rem' }} title={active?.path}>
                  {active ? `${active.file}${active.connection ? ` · ${active.connection}` : ''}` : '—'}
                </td>
                <td className="mono" style={{ fontSize: '0.68rem' }}>{buildConfig?.name ?? '—'}</td>
                <td className="mono" style={{ fontSize: '0.66rem' }} title={`${project.debugImage ?? ''}\n${project.programImage ?? ''}`}>
                  {debugImg || progImg
                    ? <>{debugImg && <div>{debugImg}</div>}{progImg && progImg !== debugImg && <div className="muted">flash: {progImg}</div>}</>
                    : <span className="muted">not built</span>}
                </td>
                <td>
                  {mapping && (
                    <span className={`status-pill ${mapping.family !== 'other' && mapping.family !== 'msp430' ? 'active' : ''}`} title={mapping.notes}>
                      <i />{mapping.family}
                    </span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
