import type { SessionConfig } from '../types';

export function splitArgs(input: string): string[] {
  const matches = input.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
  return matches.map(item => item.replace(/^['"]|['"]$/g, '')).filter(Boolean);
}

export function buildOpenOcdArgs(session: SessionConfig, scriptRoot?: string): string[] {
  const args: string[] = [];
  if (scriptRoot?.trim()) args.push('-s', scriptRoot.trim());
  if (session.mode === 'board' && session.board.trim()) {
    args.push('-f', `board/${session.board.trim()}`);
  } else if (session.mode === 'interface-target') {
    if (session.interfaceCfg.trim()) args.push('-f', `interface/${session.interfaceCfg.trim()}`);
    const target = session.targetCfg.trim();
    if (target) args.push('-f', /^(cpld|fpga)\//.test(target) ? target : `target/${target}`);
  } else {
    for (const file of splitArgs(session.customFiles)) args.push('-f', file);
  }
  args.push(...splitArgs(session.extraArgs));
  return args;
}

export function quoteCommand(args: string[]): string {
  return args.map(arg => (/\s/.test(arg) ? JSON.stringify(arg) : arg)).join(' ');
}
