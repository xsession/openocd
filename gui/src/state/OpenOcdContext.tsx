import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { OpenOcdBridge, type BridgeStatus } from '../api/bridge';
import type { ConfigCatalog, DetectedAdapter } from '../../shared/protocol';
import { defaultSession, defaultSettings, type GuiSettings, type LogEntry, type LogKind, type SessionConfig } from '../types';
import { quoteCommand } from '../utils/config';

interface OpenOcdContextValue {
  bridge: OpenOcdBridge;
  status: BridgeStatus;
  wsConnected: boolean;
  logs: LogEntry[];
  catalog?: ConfigCatalog;
  scanningConfigs: boolean;
  adapters?: DetectedAdapter[];
  scanningAdapters: boolean;
  session: SessionConfig;
  recentSessions: SessionConfig[];
  settings: GuiSettings;
  setSession: (session: SessionConfig) => void;
  setSettings: (settings: GuiSettings) => void;
  addLog: (kind: LogKind, text: string) => void;
  clearLogs: () => void;
  reconnectBridge: () => Promise<void>;
  connectTcl: () => Promise<void>;
  disconnectTcl: () => Promise<void>;
  sendCommand: (command: string) => Promise<string>;
  scanConfigs: () => Promise<ConfigCatalog>;
  scanAdapters: () => Promise<DetectedAdapter[]>;
  launchProcess: (args: string[]) => void;
  stopProcess: () => void;
  readFile: (path: string) => Promise<string>;
}

const initialStatus: BridgeStatus = {
  connected: false,
  host: '127.0.0.1',
  port: 6666,
  process: { running: false }
};

const OpenOcdContext = createContext<OpenOcdContextValue | null>(null);

function loadJson<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? { ...fallback, ...(JSON.parse(raw) as T) } : fallback;
  } catch {
    return fallback;
  }
}

/** The bridge address the page was told to use: `?ws=`, or the page's own address when the bridge serves the page. */
function wsOverride(): string | null {
  const given = new URLSearchParams(window.location.search).get('ws');
  if (given) return given;
  const { protocol, host, port } = window.location;
  const servedByBridge = /^https?:$/.test(protocol) && port !== '5173' && port !== '4173';
  return servedByBridge ? `${protocol === 'https:' ? 'wss' : 'ws'}://${host}` : null;
}

function initialSettings(): GuiSettings {
  const stored = loadJson('openocd-studio-settings', defaultSettings);
  const override = wsOverride();
  return override ? { ...stored, wsUrl: override } : stored;
}

/** `?target=stm32f4x.cfg`, `?interface=stlink.cfg` and `?board=…` open the page with that session chosen. */
function initialSession(): SessionConfig {
  const stored = loadJson('openocd-studio-session', defaultSession);
  const query = new URLSearchParams(window.location.search);
  const cfg = (name: string) => (query.get(name) ?? '').replace(/^(target|interface|board)\//, '').trim();
  const board = cfg('board');
  const target = cfg('target');
  const adapter = cfg('interface');
  if (board) return { ...stored, mode: 'board', board };
  if (target || adapter) {
    return { ...stored, mode: 'interface-target', targetCfg: target || stored.targetCfg, interfaceCfg: adapter || stored.interfaceCfg };
  }
  return stored;
}

const recentKey = 'openocd-studio-recent-sessions';

export function sessionLabel(session: SessionConfig): string {
  if (session.mode === 'board') return `board/${session.board}`;
  if (session.mode === 'interface-target') return [session.interfaceCfg, session.targetCfg].filter(Boolean).join(' + ');
  return session.customFiles;
}

function loadRecent(): SessionConfig[] {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(recentKey) ?? '[]') as SessionConfig[];
    return Array.isArray(parsed) ? parsed.filter(item => item && typeof item === 'object').slice(0, 8) : [];
  } catch {
    return [];
  }
}

export function OpenOcdProvider({ children }: { children: ReactNode }) {
  const bridgeRef = useRef<OpenOcdBridge | undefined>(undefined);
  if (!bridgeRef.current) bridgeRef.current = new OpenOcdBridge();
  const bridge = bridgeRef.current;

  const [status, setStatus] = useState<BridgeStatus>(initialStatus);
  const [wsConnected, setWsConnected] = useState(false);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [catalog, setCatalog] = useState<ConfigCatalog>();
  const [scanningConfigs, setScanningConfigs] = useState(false);
  const [adapters, setAdapters] = useState<DetectedAdapter[]>();
  const [scanningAdapters, setScanningAdapters] = useState(false);
  const [sessionState, setSessionState] = useState<SessionConfig>(initialSession);
  const [recentSessions, setRecentSessions] = useState<SessionConfig[]>(loadRecent);
  const [settingsState, setSettingsState] = useState<GuiSettings>(initialSettings);
  const logId = useRef(1);

  const addLog = useCallback((kind: LogKind, text: string) => {
    if (!text) return;
    setLogs(current => [
      ...current.slice(-999),
      { id: logId.current++, ts: Date.now(), kind, text }
    ]);
  }, []);

  useEffect(() => {
    const offStatus = bridge.on('status', payload => setStatus(payload as BridgeStatus));
    const offWs = bridge.on('wsState', payload => setWsConnected(Boolean(payload)));
    const offOutput = bridge.on('processOutput', payload => {
      const item = payload as { stream: 'stdout' | 'stderr'; data: string };
      addLog(item.stream, item.data.replace(/\r?\n$/, ''));
    });
    const offEvent = bridge.on('serverEvent', payload => {
      const item = payload as { event: string; data?: string };
      addLog('event', `${item.event}${item.data ? `: ${item.data}` : ''}`);
    });
    const offError = bridge.on('error', payload => addLog('error', String(payload)));
    let cancelled = false;
    let retryTimer = 0;
    void (async () => {
      let reportedFailure = false;
      while (!cancelled && !bridge.connected) {
        try {
          await bridge.connect(settingsState.wsUrl);
          addLog('info', `Connected to bridge ${settingsState.wsUrl}`);
          return;
        } catch (error) {
          if (!reportedFailure) {
            addLog('error', `${error instanceof Error ? error.message : String(error)}; retrying`);
            reportedFailure = true;
          }
          await new Promise(resolve => {
            retryTimer = window.setTimeout(resolve, 900);
          });
        }
      }
    })();
    return () => {
      cancelled = true;
      window.clearTimeout(retryTimer);
      offStatus();
      offWs();
      offOutput();
      offEvent();
      offError();
    };
  }, [addLog, bridge, settingsState.wsUrl]);

  // a host that frames the Studio (the embeddyn Lab) gives its own theme, in the address and when it changes
  const [hostTheme, setHostTheme] = useState<string | null>(() => {
    const given = new URLSearchParams(window.location.search).get('theme');
    return given === 'dark' || given === 'light' ? given : null;
  });
  useEffect(() => {
    const listen = (event: MessageEvent) => {
      const data = event.data as { type?: string; theme?: string } | null;
      if (event.source === window.parent && data?.type === 'embeddyn:theme' && (data.theme === 'dark' || data.theme === 'light')) setHostTheme(data.theme);
    };
    window.addEventListener('message', listen);
    return () => window.removeEventListener('message', listen);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = hostTheme ?? settingsState.theme;
  }, [hostTheme, settingsState.theme]);

  const setSession = useCallback((session: SessionConfig) => {
    setSessionState(session);
    window.localStorage.setItem('openocd-studio-session', JSON.stringify(session));
  }, []);

  const setSettings = useCallback((settings: GuiSettings) => {
    setSettingsState(settings);
    const hasWsOverride = Boolean(wsOverride());
    const persisted = hasWsOverride ? { ...settings, wsUrl: defaultSettings.wsUrl } : settings;
    window.localStorage.setItem('openocd-studio-settings', JSON.stringify(persisted));
  }, []);

  const reconnectBridge = useCallback(async () => {
    bridge.disconnect();
    try {
      await bridge.connect(settingsState.wsUrl);
      addLog('info', `Connected to bridge ${settingsState.wsUrl}`);
    } catch (error) {
      addLog('error', error instanceof Error ? error.message : String(error));
    }
  }, [addLog, bridge, settingsState.wsUrl]);

  const connectTcl = useCallback(async () => {
    addLog('action', `BRIDGE TX: connect ${settingsState.host}:${settingsState.port}`);
    addLog('info', `Connecting to OpenOCD Tcl server at ${settingsState.host}:${settingsState.port}`);
    try {
      await bridge.connectTcl(settingsState.host, Number(settingsState.port));
      addLog('info', 'Connected to OpenOCD Tcl server');
    } catch (error) {
      addLog('error', error instanceof Error ? error.message : String(error));
    }
  }, [addLog, bridge, settingsState.host, settingsState.port]);

  const disconnectTcl = useCallback(async () => {
    addLog('action', 'BRIDGE TX: disconnect');
    await bridge.disconnectTcl();
    addLog('info', 'Disconnected from OpenOCD Tcl server');
  }, [addLog, bridge]);

  const sendCommand = useCallback(async (command: string) => {
    const trimmed = command.trim();
    if (!trimmed) return '';
    addLog('command', `TCL TX: ${trimmed}`);
    try {
      const output = await bridge.command(trimmed, settingsState.commandTimeoutMs);
      if (output.trim()) addLog('response', `TCL RX: ${output.replace(/\r?\n$/, '')}`);
      return output;
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      addLog('error', text);
      return `Error: ${text}`;
    }
  }, [addLog, bridge, settingsState.commandTimeoutMs]);

  const scanConfigs = useCallback(async () => {
    setScanningConfigs(true);
    try {
      const result = await bridge.scanConfigs(undefined, 30000);
      setCatalog(result);
      addLog('info', `Scanned ${result.interfaces.length} interfaces, ${result.targets.length} targets, and ${result.boards.length} boards`);
      return result;
    } finally {
      setScanningConfigs(false);
    }
  }, [addLog, bridge]);

  const scanAdapters = useCallback(async () => {
    setScanningAdapters(true);
    try {
      const result = await bridge.scanAdapters(15000);
      setAdapters(result);
      addLog('info', `Detected ${result.length} possible programming/debug interface${result.length === 1 ? '' : 's'}`);
      return result;
    } catch (error) {
      addLog('error', error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      setScanningAdapters(false);
    }
  }, [addLog, bridge]);

  const launchProcess = useCallback((args: string[]) => {
    const restart = status.process.running;
    try {
      bridge.launch(sessionState.executable, args, sessionState.cwd, restart);
    } catch (error) {
      addLog('error', error instanceof Error ? error.message : String(error));
      return;
    }
    if (restart) void bridge.disconnectTcl();
    const exactProcessCommand = quoteCommand([sessionState.executable || 'openocd', ...args]);
    const label = sessionLabel(sessionState);
    if (label) {
      setRecentSessions(current => {
        const next = [sessionState, ...current.filter(item => sessionLabel(item) !== label || item.extraArgs !== sessionState.extraArgs)].slice(0, 8);
        window.localStorage.setItem(recentKey, JSON.stringify(next));
        return next;
      });
    }
    addLog('action', `${restart ? 'Restart' : 'Launch'} requested in working directory ${sessionState.cwd || '.'}`);
    addLog('command', `PROCESS TX: ${exactProcessCommand}`);
    if (sessionState.autoConnect) {
      void (async () => {
        for (let attempt = 0; attempt < 8; attempt++) {
          await new Promise(resolve => window.setTimeout(resolve, attempt === 0 ? 700 : 900));
          try {
            await bridge.connectTcl(settingsState.host, Number(settingsState.port), 2500);
            addLog('info', 'Connected to OpenOCD Tcl server');
            return;
          } catch {
          }
        }
        addLog('error', 'Automatic Tcl connection did not succeed; use Connect after OpenOCD is ready');
      })();
    }
  }, [addLog, bridge, sessionState, settingsState.host, settingsState.port, status.process.running]);

  const stopProcess = useCallback(() => {
    addLog('action', 'BRIDGE TX: stopProcess');
    bridge.stopProcess();
    addLog('info', 'Stopping OpenOCD process');
  }, [addLog, bridge]);

  const readFile = useCallback((path: string) => bridge.readFile(path, 10000), [bridge]);

  const value = useMemo<OpenOcdContextValue>(() => ({
    bridge,
    status,
    wsConnected,
    logs,
    catalog,
    scanningConfigs,
    adapters,
    scanningAdapters,
    session: sessionState,
    recentSessions,
    settings: settingsState,
    setSession,
    setSettings,
    addLog,
    clearLogs: () => setLogs([]),
    reconnectBridge,
    connectTcl,
    disconnectTcl,
    sendCommand,
    scanConfigs,
    scanAdapters,
    launchProcess,
    stopProcess,
    readFile
  }), [
    addLog,
    adapters,
    bridge,
    catalog,
    connectTcl,
    disconnectTcl,
    launchProcess,
    logs,
    readFile,
    recentSessions,
    reconnectBridge,
    scanAdapters,
    scanConfigs,
    scanningAdapters,
    scanningConfigs,
    sendCommand,
    sessionState,
    setSession,
    setSettings,
    settingsState,
    status,
    stopProcess,
    wsConnected
  ]);

  return <OpenOcdContext.Provider value={value}>{children}</OpenOcdContext.Provider>;
}

export function useOpenOcd(): OpenOcdContextValue {
  const context = useContext(OpenOcdContext);
  if (!context) throw new Error('useOpenOcd must be used inside OpenOcdProvider');
  return context;
}
