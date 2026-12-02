import { useState } from 'react';
import { AdvancedPage } from './components/AdvancedPage';
import { ConsolePage } from './components/ConsolePage';
import { DebugPage } from './components/DebugPage';
import { FlashPage } from './components/FlashPage';
import { LogsPage } from './components/LogsPage';
import { MemoryPage } from './components/MemoryPage';
import { Overview } from './components/Overview';
import { PeripheralsPage } from './components/PeripheralsPage';
import { RegistersPage } from './components/RegistersPage';
import { RttTracePage } from './components/RttTracePage';
import { SessionSetup } from './components/SessionSetup';
import { SettingsPage } from './components/SettingsPage';
import { TargetsPage } from './components/TargetsPage';
import { useOpenOcd } from './state/OpenOcdContext';
import type { PageId } from './types';

const navigation: Array<{ id: PageId; label: string; hint: string }> = [
  { id: 'overview', label: 'Overview', hint: 'Status and quick actions' },
  { id: 'setup', label: 'Session Setup', hint: 'Launch configurations' },
  { id: 'console', label: 'Console', hint: 'Tcl command interface' },
  { id: 'targets', label: 'Targets', hint: 'Examination and events' },
  { id: 'memory', label: 'Memory', hint: 'Read and write memory' },
  { id: 'registers', label: 'Registers', hint: 'CPU register inspection' },
  { id: 'flash', label: 'Flash', hint: 'Erase, program, verify' },
  { id: 'debug', label: 'Debug', hint: 'Run control and breakpoints' },
  { id: 'rtt-trace', label: 'RTT & Trace', hint: 'Streams and instrumentation' },
  { id: 'peripherals', label: 'Peripherals', hint: 'CMSIS-SVD explorer' },
  { id: 'advanced', label: 'Advanced', hint: 'NAND, RTOS, PLD, SVF' },
  { id: 'logs', label: 'Logs', hint: 'Diagnostics and export' },
  { id: 'settings', label: 'Settings', hint: 'Bridge and endpoints' }
];

function renderPage(page: PageId) {
  switch (page) {
    case 'overview': return <Overview />;
    case 'setup': return <SessionSetup />;
    case 'console': return <ConsolePage />;
    case 'targets': return <TargetsPage />;
    case 'memory': return <MemoryPage />;
    case 'registers': return <RegistersPage />;
    case 'flash': return <FlashPage />;
    case 'debug': return <DebugPage />;
    case 'rtt-trace': return <RttTracePage />;
    case 'peripherals': return <PeripheralsPage />;
    case 'advanced': return <AdvancedPage />;
    case 'logs': return <LogsPage />;
    case 'settings': return <SettingsPage />;
  }
}

export function App() {
  const [page, setPage] = useState<PageId>('overview');
  const { status, wsConnected, connectTcl, disconnectTcl, stopProcess } = useOpenOcd();
  const active = navigation.find(item => item.id === page) ?? navigation[0];

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-mark">OC</div>
          <div>
            <strong>OpenOCD Studio</strong>
            <span>TypeScript debug GUI</span>
          </div>
        </div>
        <nav>
          {navigation.map(item => (
            <button key={item.id} className={item.id === page ? 'active' : ''} onClick={() => setPage(item.id)}>
              <span>{item.label}</span>
              <small>{item.hint}</small>
            </button>
          ))}
        </nav>
      </aside>

      <div className="workspace">
        <header className="topbar">
          <div>
            <h1>{active.label}</h1>
            <p>{active.hint}</p>
          </div>
          <div className="topbar-status">
            <span className={`dot ${wsConnected ? 'ok' : ''}`} title="Bridge status" />
            <span>Bridge</span>
            <span className={`dot ${status.connected ? 'ok' : ''}`} title="OpenOCD Tcl status" />
            <span>Tcl {status.host}:{status.port}</span>
            {status.openOcdVersion && <span className="version">v{status.openOcdVersion}</span>}
            {status.connected ? (
              <button className="secondary" onClick={() => void disconnectTcl()}>Disconnect</button>
            ) : (
              <button className="primary" onClick={() => void connectTcl()} disabled={!wsConnected}>Connect</button>
            )}
            {status.process.running && <button className="danger" onClick={stopProcess}>Stop</button>}
          </div>
        </header>
        <main>{renderPage(page)}</main>
      </div>
    </div>
  );
}
