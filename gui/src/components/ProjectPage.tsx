import { askSure } from '../utils/askSure';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useOpenOcd } from '../state/OpenOcdContext';
import { expectedArtifactPaths, type MplabxImportResult, type MplabxProject } from '../../shared/mplabx';
import { DEBUG_TOOLS, deviceProfile, type DebugToolId } from '../../shared/microchip';
import type { CcsImportResult, CcsProject } from '../../shared/ccs';
import type { CcsGenerateRequest, CcsSetupReport } from '../../shared/ccsSetup';
import type { VscodeGenerateRequest } from '../../shared/vscodeSetup';
import type { ProjectImportResult, VscodeGeneratePayload, VscodeSetupPayload } from '../../shared/protocol';
import type { Stm32GenerateRequest } from '../../shared/stm32Setup';
import type { Stm32ImportResult, Stm32Project } from '../../shared/stm32';
import { PathInput } from './PathInput';
import { PinConfigPanel } from './PinConfigPanel';
import { VscodePanel } from './VscodePanel';
import { Card, EmptyState, Field, OutputPanel } from './common';

type ImportKind = 'mplabx' | 'ccs' | 'stm32';
type AnyProject = MplabxProject | CcsProject | Stm32Project;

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
  const { bridge, addLog, status } = useOpenOcd();
  // Output of the OpenOCD started from this page (debug server / flash), shown under its buttons.
  const [runOutput, setRunOutput] = useState('');
  // CCS build: the project being built and the compiler's log
  const [building, setBuilding] = useState('');
  const [buildLog, setBuildLog] = useState('');
  const runFromHere = useRef(false);
  /** what the page last started (OpenOCD, Renode), for the exit line */
  const runningProgram = useRef('');
  const regenerateAfterBuild = useRef(false);
  useEffect(() => {
    const append = (text: string) => {
      if (!runFromHere.current) return;
      setRunOutput(previous => `${previous}${text}`.split('\n').slice(-60).join('\n'));
    };
    const offs = [
      bridge.on('processOutput', payload => append(String((payload as { data?: string }).data ?? ''))),
      bridge.on('error', message => append(`\nerror: ${String(message)}\n`)),
      bridge.on('serverEvent', payload => {
        const { event, data } = payload as { event?: string; data?: string };
        if (event === 'process-exit') append(`\n[${runningProgram.current || 'OpenOCD'} exited: ${data ?? ''}]\n`);
      })
    ];
    return () => offs.forEach(off => off());
  }, [bridge]);
  const [kind, setKind] = useState<ImportKind>('mplabx');
  const [importedKind, setImportedKind] = useState<ImportKind>('mplabx');
  const [root, setRoot] = useState('');
  /** each project kind keeps its own folder, import and selection; switching kinds swaps them */
  const perKind = useRef<Partial<Record<ImportKind, { root: string; result: ProjectImportResult | null; selected: Set<string> }>>>({});
  // the last imported folder and kind come back after a restart of the GUI (kept by the server: the page's port changes)
  useEffect(() => {
    let cancelled = false;
    bridge.getState().then(state => {
      const roots = state.importRoots as Partial<Record<ImportKind, string>> | undefined;
      if (!cancelled && roots) for (const [k, folder] of Object.entries(roots)) perKind.current[k as ImportKind] ??= { root: folder ?? '', result: null, selected: new Set() };
      const last = state.lastImport as { kind?: ImportKind; root?: string } | undefined;
      if (cancelled || !last?.root) return;
      setRoot(current => current || last.root!);
      if (last.kind) { setKind(last.kind); setImportedKind(last.kind); }
    }).catch(() => { /* an older server: nothing remembered */ });
    return () => { cancelled = true; };
  }, [bridge]);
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
  const [stlinkSerial, setStlinkSerial] = useState('');

  const mplabxResult = importedKind === 'mplabx' ? (result as MplabxImportResult | null) : null;
  const ccsResult = importedKind === 'ccs' ? (result as CcsImportResult | null) : null;
  const stm32Result = importedKind === 'stm32' ? (result as Stm32ImportResult | null) : null;

  function switchKind(next: ImportKind) {
    if (next === kind) return;
    perKind.current[kind] = { root, result: importedKind === kind ? result : null, selected };
    const saved = perKind.current[next];
    setKind(next);
    setImportedKind(next);
    setRoot(saved?.root ?? '');
    setResult(saved?.result ?? null);
    setSelected(saved?.selected ?? new Set());
    setReport(null);
    setWritten(false);
    setBuildLog('');
    setImportError('');
  }
  const projects = (result?.projects ?? []) as AnyProject[];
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
      void bridge.setState('lastImport', { kind, root: folder }).catch(() => undefined);
      const roots = Object.fromEntries(Object.entries(perKind.current).map(([k, v]) => [k, v?.root]));
      void bridge.setState('importRoots', { ...roots, [kind]: folder }).catch(() => undefined);
      // Default: select every project that declares a device.
      setSelected(new Set((imported.projects as AnyProject[]).filter(p => {
        if (kind === 'ccs') return (p as CcsProject).targetConfigs.length > 0 || Boolean(ccsDevice(p as CcsProject));
        if (kind === 'stm32') return Boolean((p as Stm32Project).device);
        return Boolean((p as MplabxProject).device);
      }).map(p => p.dir)));
      addLog('info', `Imported ${imported.projects.length} project(s) from ${imported.root}`);
    } catch (error) {
      setImportError(error instanceof Error ? error.message : String(error));
    } finally {
      setImporting(false);
    }
  }

  /** Compile and link a project the way its IDE does (CCS, STM32CubeIDE, MPLAB X), then import again so its image shows up. */
  async function buildCcs(project: CcsProject | Stm32Project | MplabxProject) {
    const buildKind = importedKind;
    const config = buildKind === 'mplabx' ? (project as MplabxProject).configurations[0]?.name : buildKind === 'stm32' ? undefined : ((project as CcsProject).buildConfigs.find(b => b.isDebug) ?? (project as CcsProject).buildConfigs[0])?.name;
    setBuilding(project.dir);
    setBuildLog(`Building ${project.name}${config ? ` (${config})` : ''}…\n`);
    addLog('action', `build ${project.name}${config ? ` ${config}` : ''}`);
    // the compiler's lines while it runs (vscodeLog events of this job)
    const jobId = `build-${Date.now()}`;
    const off = bridge.on('vscodeLog', payload => {
      const { jobId: id, line } = payload as { jobId?: string; line?: string };
      if (id === jobId && line) setBuildLog(current => current + line);
    });
    try {
      const built = await bridge.buildCcsProject(project.dir, config, undefined, jobId, buildKind);
      setBuildLog(built.log);
      if (built.ok && result) {
        const imported = await bridge.importProject(buildKind, result.root);
        // Files written before the build point at the old image (and a dsPIC Renode session holds bins cut
        // from the old HEX): write them again once the new import is in, with the same choices.
        if (written) regenerateAfterBuild.current = true;
        else { setReport(null); setWritten(false); }
        setResult(imported);
        addLog('info', `built ${built.outFile}`);
      } else addLog('error', `${project.name}: ${built.error ?? 'build failed'}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setBuildLog(current => `${current}${message}\n`);
      addLog('error', message);
    } finally {
      off();
      setBuilding('');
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
    if (importedKind === 'stm32') {
      const selections = (selectedProjects as Stm32Project[]).map(project => ({ projectDir: project.dir }));
      if (!selections.length) return undefined;
      const request: Stm32GenerateRequest = {
        projectRoot: result.root,
        selections,
        write,
        liveWatch,
        stlinkSerial: stlinkSerial.trim() || undefined,
        renode
      };
      return request;
    }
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
        expectedHexPath: project.programHex ? undefined : joinRel(project.dir, expected.hex),
        // built before each debug session (the launch's preLaunchTask)
        projectDir: project.dir,
        config: conf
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
    if (!request) return undefined;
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
      return generated;
    } catch (error) {
      addLog('error', error instanceof Error ? error.message : String(error));
      return undefined;
    } finally {
      setGenerating(false);
    }
  }

  // After a build, the written .vscode files are written again from the new import (see buildCcs).
  useEffect(() => {
    if (!regenerateAfterBuild.current) return;
    regenerateAfterBuild.current = false;
    void doGenerate(true);
  }, [result]);

  /** Substitute ${workspaceFolder} with the imported root for direct openocd launches. */
  function absExpr(expr: string | undefined): string {
    if (!expr) return '';
    return expr.replace(/\$\{workspaceFolder\}/g, (result?.root ?? '').replace(/\\/g, '/'));
  }

  /**
   * Start OpenOCD for a project button. The bridge runs one OpenOCD at a time and refuses a second one, so when
   * one is already running (a session from Session Setup, an earlier debug server) ask before replacing it.
   */
  async function startOpenOcd(label: string, executable: string, args: string[]) {
    const running = status.process?.running;
    if (running && !await askSure(`A tool started here is already running:\n${status.process?.commandLine ?? ''}\n\nStop it and start ${label}?`, 'Stop and start')) {
      setRunOutput(`${label}: not started, a tool is already running (Stop it in the header, or confirm the replacement).`);
      return;
    }
    addLog('action', `${label}: ${executable} ${args.join(' ')}`);
    runFromHere.current = true;
    runningProgram.current = /renode/i.test(executable.split(/[\\/]/).pop() ?? '') ? 'Renode' : 'OpenOCD';
    setRunOutput(`$ ${executable} ${args.join(' ')}\n${running ? '[stopping the running tool first]\n' : ''}`);
    try {
      bridge.launch(executable, args, result?.root, Boolean(running));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      addLog('error', message);
      setRunOutput(previous => `${previous}error: ${message}\n`);
    }
  }

  /** Run a project's generated embeddyn Renode session (.vscode/renode/<slug>.resc) headless, started. */
  async function runInRenode(project: CcsProject | Stm32Project | MplabxProject) {
    const label = `${project.name}: Renode`;
    const slug = slugify(project.name);
    // Write the session again first, so it runs the image as it is now (a build in the IDE since then).
    const current = (renode && written && await doGenerate(true)) || report;
    const resc = current?.files.map(f => f.path).find(p => /[\\/]renode[\\/][^\\/]+\.resc$/.test(p) && p.replace(/\\/g, '/').includes(`/${project.dir.replace(/\\/g, '/').split('/').pop()}/`))
      ?? current?.files.map(f => f.path).find(p => p.endsWith(`${slug}.resc`));
    if (!current?.resolved.renodeExe) { cannotStart(label, 'Renode was not found; see "resolved" in the setup output'); return; }
    if (!resc) { cannotStart(label, 'no Renode session for this project: tick "Also generate embeddyn Renode sessions" and press Write .vscode files'); return; }
    startOpenOcd(label, current.resolved.renodeExe, ['--plain', '--disable-gui', resc, '-e', 'start']);
  }

  /** Say on the page why a project button cannot start anything, instead of doing nothing. */
  function cannotStart(label: string, reason: string) {
    addLog('error', `${label}: ${reason}`);
    setRunOutput(`${label}: ${reason}`);
  }

  function launchConfig(kind2: ImportKind, projectDir: string, suffix: 'debug' | 'program', projectName?: string) {
    const name = projectName ?? baseName(projectDir);
    const label = `${name}: ${suffix === 'debug' ? 'debug server' : 'flash'}`;
    if (!report?.resolved.openocdPath || !report.resolved.scriptRoot) {
      cannotStart(label, 'OpenOCD or its scripts folder was not resolved; see "resolved" in the setup output');
      return;
    }
    const slug = slugify(name);
    const cfgName = kind2 === 'mplabx' ? `${slug}-${suffix}.cfg` : `${slug}-target.cfg`;
    const serial = kind2 === 'stm32' && report.resolved.stlinkSerial ? ['-c', `set STLINK_SERIAL ${report.resolved.stlinkSerial}`] : [];
    const args = ['-s', report.resolved.scriptRoot, ...serial, '-f', `${result?.root}/.vscode/openocd/${cfgName}`.replace(/\\/g, '/')];
    startOpenOcd(label, report.resolved.openocdPath, args);
  }

  /** Flash a CCS target directly: init + program + shutdown through the generated target cfg. */
  function ccsFlash(project: CcsProject) {
    const ccsReport = report as CcsSetupReport | null;
    const entry = ccsReport?.targets.find(t => t.name === project.name);
    const hexAbs = absExpr(entry?.hexRel);
    const label = `${project.name}: flash`;
    if (!report?.resolved.openocdPath || !report.resolved.scriptRoot) {
      cannotStart(label, 'OpenOCD or its scripts folder was not resolved; see "resolved" in the setup output');
      return;
    }
    if (!hexAbs || entry?.artifactsFound === false) {
      cannotStart(label, `no built image yet${hexAbs ? ` (expected ${hexAbs})` : ''}; build the project in CCS, then press Write .vscode files again`);
      return;
    }
    const slug = slugify(project.name);
    const cfg = `${result?.root}/.vscode/openocd/${slug}-target.cfg`.replace(/\\/g, '/');
    const args = [
      '-s', report.resolved.scriptRoot,
      '-f', cfg,
      '-c', 'init',
      '-c', `program {${hexAbs}} verify reset run`,
      '-c', 'shutdown'
    ];
    startOpenOcd(label, report.resolved.openocdPath, args);
  }

  /** STM32: OpenOCD program + verify + reset through the generated ST-LINK cfg. */
  function stm32Flash(project: Stm32Project) {
    const entry = (report as CcsSetupReport | null)?.targets.find(t => t.name === project.name);
    const image = absExpr(entry?.hexRel);
    const label = `${project.name}: flash`;
    if (!report?.resolved.openocdPath || !report.resolved.scriptRoot) {
      cannotStart(label, 'OpenOCD or its scripts folder was not resolved; see "resolved" in the setup output');
      return;
    }
    if (!image) {
      cannotStart(label, 'no image to flash; build the project first, then write the .vscode files again');
      return;
    }
    const cfg = `${result?.root}/.vscode/openocd/${slugify(project.name)}-target.cfg`.replace(/\\/g, '/');
    const serial = report.resolved.stlinkSerial ? ['-c', `set STLINK_SERIAL ${report.resolved.stlinkSerial}`] : [];
    const args = ['-s', report.resolved.scriptRoot, ...serial, '-f', cfg, '-c', `program {${image}} verify reset exit`];
    startOpenOcd(label, report.resolved.openocdPath, args);
  }

  const pinProjects = selectedProjects.map(project => ({
    name: project.name,
    dir: project.dir,
    device: importedKind === 'ccs' ? ccsDevice(project as CcsProject) : (project as MplabxProject | Stm32Project).device
  }));

  return (
    <div className="two-column-page wide-left">
      <div className="stack">
        <Card
          title="Import firmware project"
          subtitle="Scan an MPLAB X workspace, CCS or STM32CubeMX/CubeIDE project folder for projects, devices and built artifacts"
        >
          <div className="form-grid">
            <Field label="Project kind">
              <div className="segmented">
                <label className={kind === 'mplabx' ? 'selected' : ''}>
                  <input type="radio" name="import-kind" checked={kind === 'mplabx'} onChange={() => switchKind('mplabx')} />
                  MPLAB X
                </label>
                <label className={kind === 'ccs' ? 'selected' : ''}>
                  <input type="radio" name="import-kind" checked={kind === 'ccs'} onChange={() => switchKind('ccs')} />
                  CCS
                </label>
                <label className={kind === 'stm32' ? 'selected' : ''}>
                  <input type="radio" name="import-kind" checked={kind === 'stm32'} onChange={() => switchKind('stm32')} />
                  STM32
                </label>
              </div>
            </Field>
            <Field label="Project folder" hint="Absolute path of the MPLAB X workspace, CCS project/workspace or STM32CubeMX/CubeIDE project root">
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
            <>
              <MplabxProjectTable
                projects={mplabxResult!.projects}
                selected={selected}
                onToggle={toggleProject}
                building={building}
                onBuild={buildCcs}
              />
              {buildLog && <OutputPanel output={buildLog} />}
            </>
          ) : importedKind === 'stm32' ? (
            <>
              <Stm32ProjectTable
                projects={stm32Result!.projects}
                selected={selected}
                onToggle={toggleProject}
                building={building}
                onBuild={buildCcs}
              />
              {buildLog && <OutputPanel output={buildLog} />}
            </>
          ) : (
            <>
              <CcsProjectTable
                projects={ccsResult!.projects}
                selected={selected}
                onToggle={toggleProject}
                building={building}
                onBuild={buildCcs}
              />
              {buildLog && <OutputPanel output={buildLog} />}
            </>
          )}
        </Card>

        {result && <PinConfigPanel kind={importedKind} projects={pinProjects} />}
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
          {importedKind === 'stm32' && (
            <div className="form-grid">
              <Field label="ST-LINK serial" hint="blank = the first ST-LINK; becomes `set STLINK_SERIAL …` (cortex-debug does not pass serialNumber to OpenOCD)">
                <input value={stlinkSerial} onChange={event => setStlinkSerial(event.target.value)} placeholder="066DFF…" />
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
                      <button onClick={() => runInRenode(project as MplabxProject)} title="Run the generated Renode session (no board needed); its GDB server is on the port the .resc names">run in Renode</button>
                    </span>
                  ))}
                </div>
              )}
              {written && report.resolved.openocdPath && importedKind === 'ccs' && (
                <div className="button-row">
                  {(selectedProjects as CcsProject[]).map(project => (
                    <span key={project.dir} style={{ display: 'inline-flex', gap: '0.3rem', alignItems: 'center' }}>
                      <button onClick={() => launchConfig('ccs', project.dir, 'debug', project.name)} title="Start OpenOCD with the generated target cfg (GDB server on :3333)">{project.name}: debug server</button>
                      <button onClick={() => ccsFlash(project)} title="OpenOCD program + verify + reset through the generated target cfg">flash</button>
                      <button onClick={() => runInRenode(project)} title="Run the generated Renode session (no board needed); its GDB server is on the port the .resc names">run in Renode</button>
                    </span>
                  ))}
                </div>
              )}
              {written && report.resolved.openocdPath && importedKind === 'stm32' && (
                <div className="button-row">
                  {(selectedProjects as Stm32Project[]).map(project => (
                    <span key={project.dir} style={{ display: 'inline-flex', gap: '0.3rem', alignItems: 'center' }}>
                      <button onClick={() => launchConfig('stm32', project.dir, 'debug', project.name)} title="Start OpenOCD with the generated ST-LINK cfg (GDB server on :3333)">{project.name}: debug server</button>
                      <button onClick={() => stm32Flash(project)} title="OpenOCD program + verify + reset over the ST-LINK">flash</button>
                      <button onClick={() => runInRenode(project)} title="Run the generated Renode session (no board needed); its GDB server is on the port the .resc names">run in Renode</button>
                    </span>
                  ))}
                </div>
              )}
              {runOutput && (
                <div>
                  <div className="muted" style={{ fontSize: '0.72rem', margin: '0.4rem 0 0.2rem' }}>
                    {status.process?.running ? `${baseName(status.process.commandLine?.split(' ')[0] ?? 'process')} running (pid ${status.process.pid ?? '?'})` : 'nothing running'} — full log on the Console page
                  </div>
                  <OutputPanel output={runOutput} />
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

        {result && <VscodePanel root={result.root} />}

        <Card title="Using the result" subtitle="What the generated files give you">
          {importedKind === 'stm32' ? (
            <ul className="muted" style={{ margin: 0, paddingLeft: '1.1rem', fontSize: '0.74rem', lineHeight: 1.5 }}>
              <li><span className="mono">.vscode/launch.json</span> — cortex-debug launch (runs to <span className="mono">main</span>), attach, and attach to a running OpenOCD; <span className="mono">openOCDPreConfigLaunchCommands</span> carries <span className="mono">set STLINK_SERIAL</span>.</li>
              <li><span className="mono">.vscode/tasks.json</span> — “Flash …”: OpenOCD <span className="mono">program … verify reset exit</span>.</li>
              <li><span className="mono">.vscode/openocd/*-target.cfg</span> — <span className="mono">interface/stlink.cfg</span>, SWD, <span className="mono">target/stm32&lt;series&gt;x.cfg</span>, hardware reset, probe selection by <span className="mono">STLINK_SERIAL</span>.</li>
              <li>Requires <span className="mono">arm-none-eabi-gdb</span>; set <span className="mono">STM32_SVD_DIR</span> to ST's SVD folder for the peripheral view.</li>
            </ul>
          ) : importedKind === 'mplabx' ? (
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

function MplabxProjectTable({ projects, selected, onToggle, building, onBuild }: {
  building: string;
  onBuild: (project: MplabxProject) => void;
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
                  <div>
                    <button className="compact" disabled={Boolean(building)} onClick={() => onBuild(project)}
                      title="Compile and link with XC16 the way MPLAB X builds a debug image (dist/<conf>/debug/<name>.X.debug.elf + .hex)">
                      {building === project.dir ? 'building…' : project.debugElf ? 'rebuild' : 'build'}
                    </button>
                  </div>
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

function CcsProjectTable({ projects, selected, onToggle, building, onBuild }: {
  projects: CcsProject[];
  selected: Set<string>;
  onToggle: (dir: string) => void;
  building: string;
  onBuild: (project: CcsProject) => void;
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
                  <div>
                    <button className="compact" disabled={Boolean(building)} onClick={() => onBuild(project)}
                      title="Compile and link with the TI compiler, using the project's own CCS build settings">
                      {building === project.dir ? 'building…' : debugImg || progImg ? 'rebuild' : 'build'}
                    </button>
                  </div>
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

function Stm32ProjectTable({ projects, selected, onToggle, building, onBuild }: {
  projects: Stm32Project[];
  selected: Set<string>;
  onToggle: (dir: string) => void;
  building: string;
  onBuild: (project: Stm32Project) => void;
}) {
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr><th /><th>Project</th><th>Device</th><th>Package</th><th>Target cfg</th><th>.ioc</th><th>Debug ELF</th></tr>
        </thead>
        <tbody>
          {projects.map(project => (
            <tr key={project.dir} className={selected.has(project.dir) ? '' : 'muted'}>
              <td>
                <input type="checkbox" checked={selected.has(project.dir)} disabled={!project.device} onChange={() => onToggle(project.dir)} />
              </td>
              <td>
                <div className="strong">{project.name}</div>
                <div className="mono muted" style={{ fontSize: '0.66rem' }}>{project.dir}</div>
                <div className="muted" style={{ fontSize: '0.66rem' }}>
                  {[project.toolchain, project.board, project.linkerScripts[0] && baseName(project.linkerScripts[0]), project.startupFiles[0] && baseName(project.startupFiles[0])].filter(Boolean).join(' · ')}
                </div>
                {project.warnings.length > 0 && (
                  <div className="muted" style={{ fontSize: '0.66rem' }} title={project.warnings.join('\n')}>! {project.warnings.length} warning(s)</div>
                )}
              </td>
              <td className="mono" title={project.deviceSource ? `from ${project.deviceSource}` : undefined}>{project.device ?? '—'}</td>
              <td className="mono">{project.package ?? '—'}</td>
              <td className="mono" style={{ fontSize: '0.68rem' }}>{project.mapping.targetCandidates[0] ?? '—'}</td>
              <td className="mono" style={{ fontSize: '0.68rem' }}>
                {project.iocPath ? `${project.iocPins ?? 0} pins · ${(project.iocIps ?? []).filter(ip => !['NVIC', 'RCC', 'SYS'].includes(ip)).join(', ') || 'no IPs'}${project.sysclkHz ? ` · ${project.sysclkHz / 1e6} MHz` : ''}` : <span className="muted">none</span>}
              </td>
              <td className="mono" style={{ fontSize: '0.68rem' }} title={project.debugElf}>
                {project.debugElf ? baseName(project.debugElf) : <span className="muted">not built</span>}
                {project.cprojectPath && (
                  <div>
                    <button className="compact" disabled={Boolean(building)} onClick={() => onBuild(project)}
                      title="Compile and link with arm-none-eabi-gcc, using the project's own STM32CubeIDE build settings (Debug)">
                      {building === project.dir ? 'building…' : project.debugElf ? 'rebuild' : 'build'}
                    </button>
                  </div>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
