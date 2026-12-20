// Writes a pin_configurator project back into a firmware project (shared/pinconfigExport.ts has the formats).

import { existsSync, promises as fs, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  addMplabxItems, c2000GpioFiles, c2000Include, exportPins, kindForBoard, pinAssignments, writeIoc,
  type ExportKind, type PinExportFile, type PinExportReport, type PinExportRequest, type ZpinProject
} from '../shared/pinconfigExport';
import { mplabFromAssignments, pinConfiguratorBoard, pinConfiguratorHome } from './pinconfig';
import { applySystemEdits, deriveSystem, markSystemWritten, iocSystemLines, mergePragmas } from '../shared/systemSettings';

const SKIP = new Set(['.git', 'node_modules', 'Debug', 'Release', 'build', 'dist', '.vscode', '.settings']);

/** .ioc files in the folder and up to two parents (CubeIDE keeps the .ioc above STM32CubeIDE/). */
async function findIoc(dir: string, project?: string): Promise<string | undefined> {
  for (let d = dir, depth = 0; depth < 3; depth++, d = path.dirname(d)) {
    const names = (await fs.readdir(d).catch(() => [] as string[])).filter(n => n.toLowerCase().endsWith('.ioc'));
    if (names.length) return path.join(d, names.find(n => project && n.toLowerCase() === `${project.toLowerCase()}.ioc`) ?? names[0]);
  }
  return undefined;
}

async function cSources(dir: string, depth = 0): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { if (depth < 2 && !SKIP.has(entry.name) && !entry.name.startsWith('.')) out.push(...await cSources(full, depth + 1)); }
    else if (/\.c$/i.test(entry.name)) out.push(full);
  }
  return out.slice(0, 40);
}

export async function exportPinConfigProject(request: PinExportRequest): Promise<PinExportReport> {
  const pinProject = path.resolve(request.pinProject);
  const project = JSON.parse(await fs.readFile(pinProject, 'utf8')) as ZpinProject;
  if (!project.board_id) throw new Error(`${pinProject} names no board (board_id)`);
  const home = pinConfiguratorHome();
  if (!home) throw new Error('pin_configurator was not found (set PIN_CONFIGURATOR_HOME)');
  const board = await pinConfiguratorBoard(home, project.board_id);
  const origin = project.tabs?.project_import ?? {};
  const kind: ExportKind | undefined = request.kind ?? origin.kind ?? kindForBoard(board.soc);
  if (!kind) throw new Error(`no firmware project kind for ${board.soc}: choose STM32, CCS or MPLAB X`);
  const mode = request.mode ?? 'update';
  const projectDir = path.resolve(request.projectDir ?? path.dirname(pinProject));
  if (mode === 'new' && !request.outDir) throw new Error('a new project needs a folder (outDir)');
  const outDir = mode === 'new' ? path.resolve(request.outDir!) : projectDir;
  const device = origin.device ?? board.soc;
  const name = (request.name ?? origin.project ?? path.basename(projectDir)).replace(/\.X$/i, '').replace(/[^A-Za-z0-9_-]+/g, '_') || 'pin_config';
  const { pins, warnings } = exportPins(project, board);
  const notes: string[] = [];
  const planned: Array<{ path: string; content: string; backup?: boolean }> = [];

  if (kind === 'stm32') {
    const ioc = await findIoc(projectDir, origin.project);
    const base = ioc ? await fs.readFile(ioc, 'utf8') : undefined;
    const target = mode === 'new' ? path.join(outDir, `${name}.ioc`) : ioc ?? path.join(projectDir, `${name}.ioc`);
    const written = writeIoc(base, pins, {
      device: origin.device ?? board.soc, package: origin.package ?? board.package, project: name,
      importedPins: (origin.pins ?? []).map(p => p.number).filter((n): n is number => typeof n === 'number'),
      boardPinNames: new Map(board.pins.map(p => [p.number, p.name]))
    });
    let text = written.text;
    if (mode === 'new') text = text.replace(/^ProjectManager\.ProjectName=.*$/m, `ProjectManager.ProjectName=${name}`).replace(/^ProjectManager\.ProjectFileName=.*$/m, `ProjectManager.ProjectFileName=${name}.ioc`);
    warnings.push(...written.warnings);
    planned.push({ path: target, content: text, backup: Boolean(ioc) && mode === 'update' });
    notes.push(`Open ${path.basename(target)} in STM32CubeMX or STM32CubeIDE and press Generate Code: it writes the pin init (MX_GPIO_Init, the peripheral MspInit) from it${mode === 'update' ? '; your code between USER CODE BEGIN/END stays' : ''}.`);
  } else if (kind === 'ccs') {
    const texts = await Promise.all((await cSources(projectDir)).map(f => fs.readFile(f, 'utf8').catch(() => '')));
    const include = c2000Include(device, texts.filter(t => /\bmain\s*\(/.test(t)).concat(texts));
    const out = c2000GpioFiles(pins, device, include, path.basename(pinProject));
    warnings.push(...out.warnings);
    for (const [file, content] of Object.entries(out.files)) planned.push({ path: path.join(outDir, file), content });
    notes.push('Call PinConfig_InitGpio() from main() after InitSysCtrl() (include "pin_config_gpio.h"); CCS builds the new .c with the project.');
    if (texts.some(t => /\bInitGpio\s*\(|\bGpio_setup\d*\s*\(/.test(t))) notes.push('The project also sets pins in its own code (InitGpio/Gpio_setup): what runs last wins, so drop the pin writes there or call PinConfig_InitGpio() after them.');
  } else {
    const part = device.replace(/^dsPIC/i, 'DSPIC');
    const assignments = pinAssignments(pins);
    if (mode === 'new') {
      const generated = await mplabFromAssignments(home, assignments, part, name, 'project');
      warnings.push(...generated.warnings);
      const xdir = path.join(outDir, `${name}.X`);
      for (const [file, content] of Object.entries(generated.files)) {
        planned.push({ path: path.join(xdir, file === 'nbproject/configuration.xml' ? 'nbproject/configurations.xml' : file), content });   // older pin_configurator spelled it without the s
      }
      notes.push(`Open ${name}.X in MPLAB X (or import it here and Build): main.c calls SYSTEM_Initialize(), which sets the clock, the pins and the peripherals (${generated.sdk}).`);
    } else {
      const generated = await mplabFromAssignments(home, assignments, part, name, 'init');
      warnings.push(...generated.warnings);
      const keep = Object.entries(generated.files).filter(([file]) => /mcc_generated_files\/system\/pins\.[ch]$/.test(file));
      for (const [file, content] of keep) planned.push({ path: path.join(outDir, file), content });
      const conf = path.join(outDir, 'nbproject', 'configurations.xml');
      if (existsSync(conf)) {
        const added = addMplabxItems(await fs.readFile(conf, 'utf8'), keep.map(([f]) => f).filter(f => f.endsWith('.c')), keep.map(([f]) => f).filter(f => f.endsWith('.h')));
        if (added.added.length) planned.push({ path: conf, content: added.text, backup: true });
      } else warnings.push(`${conf} not found: add ${keep.map(([f]) => f).join(', ')} to the project yourself`);
      notes.push('Call PINS_Initialize() from main() before the peripherals start (#include "mcc_generated_files/system/pins.h"); the file sets TRIS/LAT/ANSEL and the PPS mapping as pin_configurator has them.');
    }
  }

  // System settings edited in pin_configurator (tabs.system): in place in the project's own files when updating;
  // a new project takes the .ioc keys (STM32) and the #pragma config values (MPLAB X).
  const system = project.tabs?.system;
  let systemReport: PinExportReport['system'];
  let systemWritten: Array<{ id: string; line: number; text: string }> = [];
  if (system?.items?.length) {
    const sysBase = path.dirname(pinProject);
    const applied: string[] = [];
    if (mode === 'update') {
      const edits = applySystemEdits(system, rel => {
        const full = path.resolve(sysBase, rel);
        const plannedEntry = planned.find(p => path.resolve(p.path) === full);
        if (plannedEntry) return plannedEntry.content;
        try { return readFileSync(full, 'utf8'); } catch { return undefined; }
      });
      for (const [rel, content] of edits.files) {
        const full = path.resolve(sysBase, rel);
        const plannedEntry = planned.find(p => path.resolve(p.path) === full);
        if (plannedEntry) plannedEntry.content = content;
        else planned.push({ path: full, content, backup: true });
      }
      applied.push(...edits.applied);
      warnings.push(...edits.warnings);
      systemWritten = edits.written;
    } else if (kind === 'stm32') {
      const target = planned.find(p => p.path.toLowerCase().endsWith('.ioc'));
      if (target) {
        let text = target.content;
        const eol = text.includes('\r\n') ? '\r\n' : '\n';
        for (const line of iocSystemLines(system)) {
          const key = line.slice(0, line.indexOf('='));
          const re = new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}=.*$`, 'm');
          if (re.test(text)) text = text.replace(re, line); else text = `${text.replace(/\s*$/, '')}${eol}${line}${eol}`;
        }
        target.content = text;
        applied.push(`${iocSystemLines(system).length} clock/watchdog/system keys into ${path.basename(target.path)}`);
      }
    } else if (kind === 'mplabx') {
      const bits = planned.find(p => /config_bits\.c$/.test(p.path));
      if (bits) {
        const merged = mergePragmas(bits.content, system);
        bits.content = merged.text;
        applied.push(...merged.applied.map(a => `#pragma config ${a}`));
      }
      if (system.items.some(i => i.source.kind === 'assign' && i.group === 'clock')) notes.push('The clock register writes of the original project (PLLFBD, CLKDIV, ...) are not carried into the new clock.c: set them there.');
    }
    if (mode === 'new' && system.items.some(i => i.source.kind === 'linker')) notes.push('The original project\'s linker file is not copied into the new project: copy it and add it to the project if you changed the memory layout.');
    if (kind === 'stm32' && applied.length) notes.push('The .ioc clock figures (…Freq_Value) are CubeMX\'s: it recomputes them when you open the .ioc.');
    systemReport = { applied, derived: deriveSystem(system) };
  }

  const write = request.write !== false;
  const files: PinExportFile[] = [];
  for (const item of planned) {
    const before = await fs.readFile(item.path, 'utf8').catch(() => undefined);
    const entry: PinExportFile = { path: item.path, action: 'preview', bytes: Buffer.byteLength(item.content) };
    if (!write) { entry.content = item.content; files.push(entry); continue; }
    if (before === item.content) { entry.action = 'unchanged'; files.push(entry); continue; }
    await fs.mkdir(path.dirname(item.path), { recursive: true });
    if (before !== undefined && item.backup) {
      entry.backup = `${item.path}.bak`;
      if (!existsSync(entry.backup)) await fs.writeFile(entry.backup, before);
    }
    await fs.writeFile(item.path, item.content);
    entry.action = before === undefined ? 'written' : 'updated';
    files.push(entry);
  }
  // The project's files now hold the edited system values: record them as the originals in the .zpinproj.
  if (write && system && systemWritten.length && markSystemWritten(system, systemWritten)) {
    await fs.writeFile(pinProject, `${JSON.stringify(project, null, 2)}\n`);
    notes.push(`${path.basename(pinProject)}: the written system values are now its originals`);
  }
  return { kind, mode, device, board: project.board_id, pins: pins.length, files, warnings, notes, system: systemReport };
}
