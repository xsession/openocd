export interface MemoryWord {
  address: string;
  values: string[];
}

export interface RegisterRow {
  name: string;
  value: string;
  details: string;
}

export interface FlashBank {
  id: string;
  name: string;
  driver: string;
  address: string;
  size: string;
  raw: string;
}

export function parseMemoryDump(output: string): MemoryWord[] {
  return output
    .split(/\r?\n/)
    .map(line => line.trim())
    .map(line => {
      const match = line.match(/^(0x[0-9a-fA-F]+):\s+(.+)$/);
      if (!match) return undefined;
      return { address: match[1], values: match[2].trim().split(/\s+/).filter(Boolean) };
    })
    .filter((row): row is MemoryWord => Boolean(row));
}

export function parseRegisters(output: string): RegisterRow[] {
  const rows: RegisterRow[] = [];
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('===')) continue;
    const numbered = trimmed.match(/^\(\d+\)\s+([\w.:-]+)\s+\(\/(\d+)\):\s+(0x[0-9a-fA-F]+)(.*)$/);
    if (numbered) {
      rows.push({ name: numbered[1], value: numbered[3], details: `${numbered[2]} bits${numbered[4] ? ` ${numbered[4].trim()}` : ''}` });
      continue;
    }
    const simple = trimmed.match(/^([A-Za-z_][\w.:-]*)\s*:?\s+(0x[0-9a-fA-F]+)(.*)$/);
    if (simple) rows.push({ name: simple[1], value: simple[2], details: simple[3].trim() });
  }
  return rows;
}

export function parseFlashBanks(output: string): FlashBank[] {
  const rows: FlashBank[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/#(\d+)\s*:\s*([^\s]+)\s+\(([^)]+)\)\s+at\s+(0x[0-9a-fA-F]+|\d+),\s+size\s+(0x[0-9a-fA-F]+|\d+)/);
    if (match) rows.push({ id: match[1], name: match[2], driver: match[3], address: match[4], size: match[5], raw: line.trim() });
  }
  return rows;
}
