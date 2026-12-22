export type PageId =
  | 'overview'
  | 'setup'
  | 'project'
  | 'console'
  | 'targets'
  | 'memory'
  | 'registers'
  | 'crash'
  | 'flash'
  | 'debug'
  | 'rtt-trace'
  | 'peripherals'
  | 'advanced'
  | 'logs'
  | 'settings';

export type LogKind = 'action' | 'command' | 'response' | 'stdout' | 'stderr' | 'event' | 'error' | 'info';

export interface LogEntry {
  id: number;
  ts: number;
  kind: LogKind;
  text: string;
}

export interface SessionConfig {
  executable: string;
  cwd: string;
  mode: 'board' | 'interface-target' | 'custom';
  board: string;
  interfaceCfg: string;
  targetCfg: string;
  customFiles: string;
  extraArgs: string;
  autoConnect: boolean;
}

export interface GuiSettings {
  wsUrl: string;
  host: string;
  port: number;
  theme: 'dark' | 'light';
  commandTimeoutMs: number;
}

export const defaultSession: SessionConfig = {
  executable: 'openocd',
  cwd: '.',
  mode: 'interface-target',
  board: '',
  interfaceCfg: '',
  targetCfg: '',
  customFiles: '',
  extraArgs: '',
  autoConnect: true
};

export const defaultSettings: GuiSettings = {
  wsUrl: 'ws://127.0.0.1:4500',
  host: '127.0.0.1',
  port: 6666,
  theme: 'dark',
  commandTimeoutMs: 10000
};
