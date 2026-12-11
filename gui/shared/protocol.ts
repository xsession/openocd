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

export interface DetectedAdapter {
  id: string;
  name: string;
  description?: string;
  manufacturer?: string;
  /** The product string the device reports, when the scan can read it. */
  product?: string;
  serial?: string;
  vendorId?: string;
  productId?: string;
  deviceId?: string;
  driver?: string;
  deviceClass?: string;
  transport?: string;
  confidence: 'high' | 'medium' | 'low';
  suggestedConfigs: string[];
  childDevices: string[];
  notes: string[];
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
  | { type: 'launch'; executable: string; args: string[]; cwd?: string; restart?: boolean }
  | { type: 'stopProcess' }
  | { type: 'scanConfigs'; id: string; root?: string }
  | { type: 'scanAdapters'; id: string }
  | { type: 'readFile'; id: string; path: string };

export type ServerMessage =
  | { type: 'status'; status: BridgeStatus }
  | { type: 'response'; id: string; command: string; output: string; ok: boolean }
  | { type: 'configs'; id: string; catalog?: ConfigCatalog; error?: string }
  | { type: 'adapters'; id: string; adapters?: DetectedAdapter[]; error?: string }
  | { type: 'file'; id: string; path: string; content?: string; error?: string }
  | { type: 'processOutput'; stream: 'stdout' | 'stderr'; data: string }
  | { type: 'serverEvent'; event: string; data?: string }
  | { type: 'error'; message: string };
