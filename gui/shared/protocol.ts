import type { ChipIdentity } from './identify';
import type { CcsBuildResult } from '../server/ccsBuild';
import type { MplabxImportResult } from './mplabx';
import type { CcsImportResult } from './ccs';
import type { CcsGenerateRequest, CcsSetupReport } from './ccsSetup';
import type { VscodeGenerateRequest, VscodeSetupReport } from './vscodeSetup';
import type { Stm32ImportResult } from './stm32';
import type { Stm32GenerateRequest } from './stm32Setup';
import type { PinConfigReport, PinConfigRequest } from './pinconfig';
import type { PinExportReport, PinExportRequest } from './pinconfigExport';
import type { VscodeOpenResult, VscodeStatus } from './vscodeExtensions';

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

export type ProjectKind = 'mplabx' | 'ccs' | 'stm32';
export type ProjectImportResult = MplabxImportResult | CcsImportResult | Stm32ImportResult;
export type VscodeGeneratePayload = VscodeGenerateRequest | CcsGenerateRequest | Stm32GenerateRequest;
export type VscodeSetupPayload = VscodeSetupReport | CcsSetupReport;

/** What a Browse button asks the bridge for: one folder of the machine OpenOCD runs on. */
export interface DirListingRequest {
  path?: string;
  kind?: 'file' | 'dir';
  extensions?: string[];
  hidden?: boolean;
  /** The folder a relative `path` is taken from (OpenOCD's working directory). */
  base?: string;
}

export interface DirListing {
  path: string;
  parent: string;
  home: string;
  sep: string;
  roots: string[];
  entries: { name: string; dir: boolean; size: number }[];
  more: number;
  selected: string;
  error: string;
}

export type ClientMessage =
  | { type: 'connect'; host: string; port: number }
  | { type: 'disconnect' }
  | { type: 'command'; id: string; command: string }
  | { type: 'launch'; executable: string; args: string[]; cwd?: string; restart?: boolean }
  | { type: 'stopProcess' }
  | { type: 'scanConfigs'; id: string; root?: string }
  | { type: 'scanAdapters'; id: string }
  /** Read which chip is behind each adapter (read-only: no halt, no reset). */
  | { type: 'identifyTargets'; id: string; adapters: DetectedAdapter[]; executable?: string }
  | { type: 'readFile'; id: string; path: string }
  | { type: 'listDir'; id: string; request: DirListingRequest }
  | { type: 'importProject'; id: string; kind: ProjectKind; root: string }
  /** Output lines come as vscodeLog messages with jobId while it builds. */
  /** kind 'stm32': STM32CubeIDE project with arm-none-eabi-gcc (server/stm32Build.ts); 'mplabx': MPLAB X XC16 debug image (server/mplabxBuild.ts); default CCS. */
  | { type: 'buildCcsProject'; id: string; projectDir: string; config?: string; jobId?: string; kind?: 'ccs' | 'stm32' | 'mplabx' }
  | { type: 'getState'; id: string }
  | { type: 'setState'; id: string; key: string; value: unknown }
  | { type: 'generateVscode'; id: string; kind: ProjectKind; request: VscodeGeneratePayload }
  | { type: 'makePinConfig'; id: string; request: PinConfigRequest }
  | { type: 'startPinConfigurator'; id: string }
  /** Write a pin_configurator project back into its firmware project (.ioc, pin_config_gpio.c, MPLAB X pins.c) or a new one. */
  | { type: 'exportPinConfig'; id: string; request: PinExportRequest }
  | { type: 'vscodeStatus'; id: string }
  /** Build (offline, when possible) and install the five extensions; progress comes as vscodeLog with jobId. */
  | { type: 'vscodeInstall'; id: string; jobId: string; build?: boolean }
  /** Check, install when needed and allowed, then open `code <root>`. */
  | { type: 'openVscode'; id: string; jobId: string; root: string; autoInstall?: boolean };

export type ServerMessage =
  | { type: 'status'; status: BridgeStatus }
  | { type: 'response'; id: string; command: string; output: string; ok: boolean }
  | { type: 'configs'; id: string; catalog?: ConfigCatalog; error?: string }
  | { type: 'adapters'; id: string; adapters?: DetectedAdapter[]; error?: string }
  | { type: 'targetsIdentified'; id: string; results?: ChipIdentity[]; error?: string }
  | { type: 'ccsProjectBuilt'; id: string; result?: CcsBuildResult; error?: string }
  | { type: 'state'; id: string; state: Record<string, unknown> }
  | { type: 'file'; id: string; path: string; content?: string; error?: string }
  | { type: 'listing'; id: string; listing?: DirListing; error?: string }
  | { type: 'projectImport'; id: string; kind: ProjectKind; result?: ProjectImportResult; error?: string }
  | { type: 'vscodeSetup'; id: string; report?: VscodeSetupPayload; error?: string }
  | { type: 'pinConfig'; id: string; report?: PinConfigReport; error?: string }
  | { type: 'pinConfigExported'; id: string; report?: PinExportReport; error?: string }
  | { type: 'pinConfigurator'; id: string; url?: string; started?: boolean; pid?: number; error?: string }
  | { type: 'vscodeStatus'; id: string; status?: VscodeStatus; error?: string }
  | { type: 'vscodeInstalled'; id: string; installed?: Array<{ id: string; from?: string; to: string }>; status?: VscodeStatus; error?: string }
  | { type: 'vscodeOpened'; id: string; result?: VscodeOpenResult; error?: string }
  /** A progress line of a vscodeInstall/openVscode job (no id: it must not settle the pending request). */
  | { type: 'vscodeLog'; jobId: string; line: string }
  | { type: 'processOutput'; stream: 'stdout' | 'stderr'; data: string }
  | { type: 'serverEvent'; event: string; data?: string }
  | { type: 'error'; message: string };
