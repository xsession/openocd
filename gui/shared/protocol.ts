export interface ConfigItem {
  path: string;
  name: string;
  description?: string;
}

export interface ConfigCatalog {
  root: string;
  interfaces: ConfigItem[];
  targets: ConfigItem[];
  boards: ConfigItem[];
}

export interface ProcessInfo {
  running: boolean;
  pid?: number;
  commandLine?: string;
  exitCode?: number | null;
}

export interface BridgeStatus {
  connected: boolean;
  host: string;
  port: number;
  process: ProcessInfo;
  openOcdVersion?: string;
}

export type ClientMessage =
  | { type: 'connect'; host: string; port: number }
  | { type: 'disconnect' }
  | { type: 'command'; id: string; command: string }
  | { type: 'launch'; executable: string; args: string[]; cwd?: string }
  | { type: 'stopProcess' }
  | { type: 'scanConfigs'; id: string; root?: string }
  | { type: 'readFile'; id: string; path: string };

export type ServerMessage =
  | { type: 'status'; status: BridgeStatus }
  | { type: 'response'; id: string; command: string; output: string; ok: boolean }
  | { type: 'configs'; id: string; catalog?: ConfigCatalog; error?: string }
  | { type: 'file'; id: string; path: string; content?: string; error?: string }
  | { type: 'processOutput'; stream: 'stdout' | 'stderr'; data: string }
  | { type: 'serverEvent'; event: string; data?: string }
  | { type: 'error'; message: string };
