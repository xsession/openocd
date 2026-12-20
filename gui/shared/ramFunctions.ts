// RAM functions: code the project runs from RAM (copied from flash at start-up), carried into the pin_configurator
// project with the system settings (group 'ramfunc') and written back.
//
//   TI C2000        #pragma CODE_SECTION(func, "ramfuncs" | ".TI.ramfunc"), __attribute__((ramfunc));
//                   .cmd SECTIONS: ramfuncs / .TI.ramfunc  LOAD = <flash>, RUN = <RAM>
//   STM32 / GCC     __attribute__((section(".RamFunc"))), __RAM_FUNC (HAL), RAMFUNC, __ramfunc;
//                   .ld: the output section with *(.RamFunc) — `} >RAM AT> FLASH`
//   PIC / dsPIC     run code from flash only: nothing to carry.
//
// Each function is one item: value 'RAM' or 'flash'. flash -> RAM puts the project's marker on the line before the
// definition; RAM -> flash takes the marker away (its line, or the token on the definition line). The section items
// change the region names on the linker line.

import type { SysFamily, SysItem, TextFile } from './systemSettings';

const blank = (text: string) => text
  .replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, ' '))
  .replace(/\/\/[^\n]*/g, m => ' '.repeat(m.length));
const lineAt = (text: string, index: number) => text.slice(0, index).split('\n').length;
const lineOf = (text: string, line: number) => (text.split('\n')[line - 1] ?? '').replace(/\r$/, '');
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const NOT_FUNCTIONS = new Set(['if', 'while', 'for', 'switch', 'return', 'sizeof', 'else', 'do', 'case', 'defined']);
/** Library and vendor code: its functions are listed only when already in RAM. */
const VENDOR = /(^|\/)(Drivers|Middlewares|CMSIS|STM32[A-Z0-9]*xx_HAL_Driver|device_support|driverlib|libraries|third_party|ThirdParty)\//i;

/** Markers that put the function on their line, or the definition right after them, into RAM. */
const TOKEN_MARKERS = [
  /__attribute__\s*\(\(\s*section\s*\(\s*"(\.?[Rr]am[Ff]unc\w*|\.ramfunc\w*|\.ramfuncs?|\.ram_func\w*|\.code_ram\w*|\.data\.ramfunc\w*)"\s*\)\s*(?:,\s*\w+\s*)*\)\)/,
  /__attribute__\s*\(\(\s*(?:ramfunc|long_call\s*,\s*section\s*\(\s*"\.RamFunc"\s*\))\s*\)\)/,
  /\b(?:__RAM_FUNC|RAMFUNC|RAM_FUNC|__ramfunc|CODE_IN_RAM|__RAMFUNC)\b(?!\s*\()/,
  /\b(?:__RAMFUNC|RAMFUNCTION)\s*\(\s*\w+\s*\)/,
];

interface Definition { name: string; line: number; text: string; file: string }

function definitions(file: TextFile): Definition[] {
  const text = blank(file.text);
  const out: Definition[] = [];
  const re = /^[ \t]*((?:[A-Za-z_][\w]*(?:\s*\([^()\n]*(?:\([^()\n]*\)[^()\n]*)*\))?[ \t*]+)+)\**([A-Za-z_]\w*)[ \t]*\(([^;{}()]*(?:\([^()]*\)[^;{}()]*)*)\)[ \t\r\n]*\{/gm;
  for (const m of text.matchAll(re)) {
    const name = m[2];
    if (NOT_FUNCTIONS.has(name) || /\b(else|return|typedef|struct|enum|union|#)\b/.test(m[1]) || /=/.test(m[1])) continue;
    const at = (m.index ?? 0) + m[0].indexOf(m[1]);
    const line = lineAt(text, at);
    out.push({ name, line, text: lineOf(file.text, line), file: file.path });
  }
  // TI / BSD style: the return type on the line before the name (`void` / `Gpio_setup1(void)` / `{`)
  const lines = text.split('\n');
  const nameFirst = /^([A-Za-z_]\w*)[ \t]*\(([^;{}()]*(?:\([^()]*\)[^;{}()]*)*)\)[ \t\r\n]*\{/gm;
  for (const m of text.matchAll(nameFirst)) {
    const name = m[1];
    if (NOT_FUNCTIONS.has(name)) continue;
    const line = lineAt(text, m.index ?? 0);
    const prev = lines[line - 2] ?? '';
    if (!/^[ \t]*(?:[A-Za-z_]\w*(?:\s*\([^()]*\))?[ \t*]*)+$/.test(prev) || /\b(else|return|typedef|struct|enum|union|do)\b/.test(prev)) continue;
    out.push({ name, line: line - 1, text: lineOf(file.text, line - 1), file: file.path });
  }
  return out;
}

/** A RAM marker on `line` (a whole line before the definition, or a token on the definition line). */
function markerOn(line: string): string | undefined {
  for (const re of TOKEN_MARKERS) {
    const m = re.exec(line);
    if (m) return m[0];
  }
  return undefined;
}

export interface RamScan {
  items: SysItem[];
  notes: string[];
}

interface LinkerSection { file: string; section: string; field: 'run' | 'load'; region: string; line: number; text: string; key: string }

/** RAM function sections of the linker files: where they load (flash) and where they run (RAM). */
export function scanRamSections(linkers: TextFile[]): { sections: LinkerSection[]; regions: string[] } {
  const sections: LinkerSection[] = [];
  const regions = new Set<string>();
  for (const file of linkers) {
    const text = blank(file.text);
    const memory = /\bMEMORY\s*\{([\s\S]*?)\}/i.exec(text);
    if (memory) for (const m of memory[1].matchAll(/(\w+)\s*(?:\([^)]*\))?\s*:\s*(?:ORIGIN|org|o)\s*=/gi)) regions.add(m[1]);
    const lines = text.split('\n');
    if (/\.cmd$/i.test(file.path)) {
      // TI: name : LOAD = X, RUN = Y, ... PAGE = n   (may span lines)  or  name : > X, PAGE = n
      lines.forEach((raw, index) => {
        const head = /^\s*(ramfuncs|\.TI\.ramfunc|ramfunc\w*|\.ramfunc\w*)\s*:/i.exec(raw);
        if (!head) return;
        for (let i = index; i < Math.min(lines.length, index + 8); i++) {
          const l = lines[i];
          if (i > index && /^\s*[\w.$]+\s*:/.test(l)) break; // the next section
          for (const [field, re] of [['load', /\bLOAD\s*=\s*(\w+)/i], ['run', /\bRUN\s*=\s*(\w+)/i]] as const) {
            const m = re.exec(l);
            if (m) sections.push({ file: file.path, section: head[1], field, region: m[1], line: i + 1, text: lineOf(file.text, i + 1), key: field === 'load' ? 'LOAD' : 'RUN' });
          }
          const single = /:\s*>\s*(\w+)/.exec(l) ?? (i > index ? /^\s*>\s*(\w+)/.exec(l) : null);
          if (single && !/\bRUN\s*=/.test(l)) sections.push({ file: file.path, section: head[1], field: 'run', region: single[1], line: i + 1, text: lineOf(file.text, i + 1), key: '>' });
        }
      });
    } else {
      // GNU ld: the output section whose input list has *(.RamFunc) / *(.ramfunc*): `} >RAM AT> FLASH`
      lines.forEach((raw, index) => {
        if (!/\*\s*\(\s*\.(?:RamFunc|ramfunc|ram_func|code_ram)\b/i.test(raw)) return;
        let start = index;
        while (start > 0 && !/^\s*(\.[\w.]+)\s*(?:\w+\s*)?(?:\([^)]*\)\s*)?:/.test(lines[start])) start--;
        const name = /^\s*(\.[\w.]+)/.exec(lines[start])?.[1] ?? '.data';
        for (let i = index; i < lines.length; i++) {
          const m = /\}\s*>\s*(\w+)(?:\s+AT\s*>\s*(\w+))?/.exec(lines[i]);
          if (!m) continue;
          const text = lineOf(file.text, i + 1);
          sections.push({ file: file.path, section: name, field: 'run', region: m[1], line: i + 1, text, key: '>' });
          if (m[2]) sections.push({ file: file.path, section: name, field: 'load', region: m[2], line: i + 1, text, key: 'AT>' });
          break;
        }
      });
    }
  }
  // one entry per file, section and field (a .data section listing RamFunc twice gives it once)
  const seen = new Set<string>();
  return { sections: sections.filter(s => { const k = `${s.file}|${s.section}|${s.field}`; if (seen.has(k)) return false; seen.add(k); return true; }), regions: [...regions] };
}

export function scanRamFunctions(family: SysFamily, sources: TextFile[], linkers: TextFile[]): RamScan {
  const items: SysItem[] = [];
  const notes: string[] = [];
  if (family !== 'c2000' && family !== 'stm32' && family !== 'other') return { items, notes };
  const code = sources.filter(f => /\.(c|cpp|cc)$/i.test(f.path));
  const defs = code.flatMap(definitions);
  const byName = new Map<string, Definition[]>();
  for (const d of defs) byName.set(d.name, [...(byName.get(d.name) ?? []), d]);
  const inRam = new Map<string, { marker: string; line: number; text: string; file: string; def?: Definition; section?: string }>();

  // C2000 #pragma CODE_SECTION(func, "section")
  for (const file of code) {
    const text = blank(file.text);
    for (const m of text.matchAll(/#pragma\s+CODE_SECTION\s*\(\s*(\w+)\s*,\s*"([^"]+)"\s*\)/g)) {
      if (!/ram|\.TI\.ramfunc/i.test(m[2])) continue;
      const line = lineAt(text, m.index ?? 0);
      const raw = lineOf(file.text, line);
      const def = (byName.get(m[1]) ?? []).find(d => d.file === file.path) ?? byName.get(m[1])?.[0];
      inRam.set(m[1], { marker: raw.trim(), line, text: raw, file: file.path, def, section: m[2] });
    }
  }
  // Attributes and macros on the definition line or the line before it
  for (const def of defs) {
    if (inRam.has(def.name)) continue;
    const own = markerOn(blank(def.text));
    if (own) { inRam.set(def.name, { marker: own, line: def.line, text: def.text, file: def.file, def }); continue; }
    const file = code.find(f => f.path === def.file)!;
    const before = lineOf(file.text, def.line - 1);
    const prev = markerOn(blank(before));
    if (prev && blank(before).trim() === prev) inRam.set(def.name, { marker: prev, line: def.line - 1, text: before, file: def.file, def });
  }

  // The marker a function moved into RAM gets: what the project already uses, else the toolchain's usual one
  const { sections, regions } = scanRamSections(linkers);
  const pragmaSection = [...inRam.values()].find(r => r.section)?.section
    ?? (sections.some(s => /^\.TI\.ramfunc$/i.test(s.section)) ? '.TI.ramfunc' : sections.some(s => /^ramfuncs$/i.test(s.section)) ? 'ramfuncs' : '.TI.ramfunc');
  const usedToken = [...inRam.values()].find(r => !r.section)?.marker;
  const newMarker = (name: string) => family === 'c2000'
    ? `#pragma CODE_SECTION(${name}, "${pragmaSection}")`
    : usedToken && /^__attribute__/.test(usedToken) ? usedToken : '__attribute__((section(".RamFunc")))';

  for (const [name, r] of inRam) {
    items.push({
      id: `ramfunc:${name}`, group: 'ramfunc', name, value: 'RAM', original: 'RAM', options: ['RAM', 'flash'],
      help: `in RAM by ${r.marker.length > 60 ? `${r.marker.slice(0, 57)}...` : r.marker}`,
      source: { kind: 'ramfunc', file: r.file, line: r.line, text: r.text, key: name, marker: r.marker,
        def: r.def?.text, newMarker: newMarker(name) },
    });
  }
  const candidates = defs.filter(d => !inRam.has(d.name) && !VENDOR.test(d.file) && !d.file.startsWith('../'));
  const seenNames = new Set<string>();
  for (const d of candidates) {
    if (seenNames.has(d.name) || (byName.get(d.name)?.length ?? 0) > 1 && d !== byName.get(d.name)![0]) continue;
    seenNames.add(d.name);
    items.push({
      id: `ramfunc:${d.name}`, group: 'ramfunc', name: d.name, value: 'flash', original: 'flash', options: ['RAM', 'flash'],
      help: 'runs from flash; RAM puts it in the RAM function section',
      source: { kind: 'ramfunc', file: d.file, line: d.line, text: d.text, key: d.name, def: d.text, newMarker: newMarker(d.name) },
    });
  }

  for (const s of sections) {
    const short = s.file.split('/').pop();
    items.push({
      id: `section:${s.file}:${s.section}.${s.field}`, group: 'ramfunc', name: `${short} ${s.section} ${s.field === 'run' ? 'runs in' : 'loads from'}`,
      value: s.region, original: s.region, options: regions.length ? regions : undefined,
      help: s.field === 'run' ? 'the RAM region the functions are copied to and run in' : 'the flash region the functions are stored in',
      source: { kind: 'section', file: s.file, line: s.line, text: s.text, key: s.key },
    });
  }

  if (inRam.size || sections.length) {
    if (family === 'c2000') {
      const copies = sources.some(f => /RamfuncsLoadStart|RamfuncsRunStart|_TI_ramfunc|Device_init\s*\(|memcpy\s*\(\s*&\s*Ramfuncs/.test(f.text));
      if (!copies) notes.push('RAM functions: no copy from flash at start-up found (memcpy(&RamfuncsRunStart, &RamfuncsLoadStart, ...)): a flash build needs it before the first RAM function runs');
      if (!sections.length) notes.push(`RAM functions: no ${pragmaSection} section in the linker file: add one (LOAD = flash, RUN = RAM) for a flash build`);
    } else if (!sections.length) {
      notes.push('RAM functions: the linker file has no *(.RamFunc) input section: add it to .data (copied to RAM at start-up)');
    }
  } else if (family === 'stm32' && !sections.length && candidates.length) {
    notes.push('RAM functions: the linker file has no *(.RamFunc) input section: moving a function into RAM needs one in .data');
  }
  return { items, notes };
}

/** Write one ramfunc / section item into `lines` (no line ends). The new line text that holds it, or a warning. */
export function applyRamItem(lines: string[], item: SysItem, locate: (lines: string[], s: SysItem['source']) => number): { line: number; text: string; marker?: string } | string {
  const src = item.source;
  if (src.kind === 'section') {
    const index = locate(lines, src);
    if (index < 0) return `line ${src.line} of ${src.file} changed since the import`;
    const re = src.key === 'LOAD' ? /(\bLOAD\s*=\s*)(\w+)/i : src.key === 'RUN' ? /(\bRUN\s*=\s*)(\w+)/i
      : src.key === 'AT>' ? /(\bAT\s*>\s*)(\w+)/ : /((?:\}|:|^)\s*>\s*)(\w+)/;
    const m = re.exec(lines[index]);
    if (!m || m[2] !== item.original) return `${item.original} is no longer on line ${src.line} of ${src.file}`;
    lines[index] = lines[index].replace(re, `$1${item.value}`);
    return { line: index + 1, text: lines[index].trim() };
  }
  if (item.value === 'flash') {
    // RAM -> flash: the marker's own line goes; a marker on the definition line is taken off it
    const index = locate(lines, src);
    if (index < 0 || !src.marker) return `line ${src.line} of ${src.file} changed since the import`;
    if (lines[index].trim() === src.marker.trim()) {
      lines.splice(index, 1);
      const def = src.def ? lines.findIndex(l => l === src.def) : -1;
      const at = def >= 0 ? def : Math.min(index, lines.length - 1);
      return { line: at + 1, text: lines[at] };
    }
    const at = lines[index].indexOf(src.marker);
    if (at < 0) return `the RAM marker is no longer on line ${src.line} of ${src.file}`;
    lines[index] = (lines[index].slice(0, at) + lines[index].slice(at + src.marker.length)).replace(/^(\s*)\s+/, '$1').replace(/ {2,}/g, ' ');
    return { line: index + 1, text: lines[index] };
  }
  // flash -> RAM: the marker on a line of its own before the definition
  if (!src.newMarker) return 'no RAM marker known for this toolchain';
  const def = src.def ?? src.text;
  let index = lines[src.line - 1] === def ? src.line - 1 : -1;
  if (index < 0) { const hits = lines.map((l, i) => (l === def ? i : -1)).filter(i => i >= 0); index = hits.length === 1 ? hits[0] : -1; }
  if (index < 0) return `the definition of ${item.name} (${src.file}:${src.line}) changed since the import`;
  const indent = /^\s*/.exec(lines[index])![0];
  lines.splice(index, 0, indent + src.newMarker);
  return { line: index + 1, text: indent + src.newMarker, marker: src.newMarker };
}

export { escape as escapeRegExp };
