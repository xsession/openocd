import type { LogEntry, SessionConfig } from '../types';

/** Why the session cannot be launched yet, in words a person can act on; '' when it can. */
export function launchProblem(session: SessionConfig): string {
  if (session.mode === 'board') return session.board.trim() ? '' : 'Pick a board configuration.';
  if (session.mode === 'custom') return session.customFiles.trim() || session.extraArgs.trim() ? '' : 'Name at least one configuration file.';
  const missing = [!session.interfaceCfg.trim() && 'the debug interface (the probe)', !session.targetCfg.trim() && 'the target (the chip)'].filter(Boolean);
  return missing.length ? `Pick ${missing.join(' and ')}.` : '';
}

/** The last error line OpenOCD printed, e.g. "Error: unable to open ftdi device with ...". */
export function lastOpenOcdError(logs: LogEntry[]): string {
  for (let index = logs.length - 1; index >= 0; index--) {
    const entry = logs[index];
    if (entry.kind !== 'stderr' && entry.kind !== 'stdout' && entry.kind !== 'error') continue;
    const line = entry.text.split(/\r?\n/).reverse().find(text => /^\s*Error\b|error:/i.test(text));
    if (line) return line.trim().replace(/^Error:\s*/i, '');
  }
  return '';
}

/** Extra arguments that pick one probe: `adapter serial`, and the product name the probe really
 * reports (an interface file may name another one, e.g. "Digilent Adept USB Device" where a board's
 * own FT2232 says "Digilent USB Device"). Empty values remove them. */
export function withAdapterSerial(extraArgs: string, serial: string, product = ''): string {
  const rest = extraArgs.replace(/-c\s+(["'])adapter (serial|usb product_name) [^"']*\1\s*/g, '').trim();
  const picks = [serial && `-c "adapter serial ${serial}"`, serial && product && `-c "adapter usb product_name {${product}}"`].filter(Boolean);
  return [...picks, rest].filter(Boolean).join(' ');
}

export function adapterSerial(extraArgs: string): string {
  return /-c\s+(["'])adapter serial ([^"']*)\1/.exec(extraArgs)?.[2] ?? '';
}
