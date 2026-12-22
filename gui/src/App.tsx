import { useEffect, useState } from 'react';
import { AdvancedPage } from './components/AdvancedPage';
import { ConsolePage } from './components/ConsolePage';
import { DebugPage } from './components/DebugPage';
import { FlashPage } from './components/FlashPage';
import { LogsPage } from './components/LogsPage';
import { MemoryPage } from './components/MemoryPage';
import { Overview } from './components/Overview';
import { PeripheralsPage } from './components/PeripheralsPage';
import { ProjectPage } from './components/ProjectPage';
import { CrashPage } from './components/CrashPage';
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
  { id: 'project', label: 'Projects', hint: 'MPLAB X / CCS / STM32 import' },
  { id: 'console', label: 'Console', hint: 'Tcl command interface' },
  { id: 'targets', label: 'Targets', hint: 'Examination and events' },
  { id: 'memory', label: 'Memory', hint: 'Read and write memory' },
  { id: 'registers', label: 'Registers', hint: 'CPU register inspection' },
  { id: 'crash', label: 'Crash', hint: 'Why a Cortex-M faulted' },
  { id: 'flash', label: 'Flash', hint: 'Erase, program, verify' },
  { id: 'debug', label: 'Debug', hint: 'Run control and breakpoints' },
  { id: 'rtt-trace', label: 'RTT & Trace', hint: 'Streams and instrumentation' },
  { id: 'peripherals', label: 'Peripherals', hint: 'CMSIS-SVD explorer' },
  { id: 'advanced', label: 'Advanced', hint: 'NAND, RTOS, PLD, SVF' },
  { id: 'logs', label: 'Logs', hint: 'Diagnostics and export' },
  { id: 'settings', label: 'Settings', hint: 'Bridge and endpoints' }
];

function renderPage(page: PageId, go: (page: PageId) => void) {
  switch (page) {
    case 'overview': return <Overview go={go} />;
    case 'setup': return <SessionSetup go={go} />;
    case 'project': return <ProjectPage />;
    case 'console': return <ConsolePage />;
    case 'targets': return <TargetsPage />;
    case 'memory': return <MemoryPage />;
    case 'registers': return <RegistersPage />;
    case 'crash': return <CrashPage />;
    case 'flash': return <FlashPage />;
    case 'debug': return <DebugPage />;
    case 'rtt-trace': return <RttTracePage />;
    case 'peripherals': return <PeripheralsPage />;
    case 'advanced': return <AdvancedPage />;
    case 'logs': return <LogsPage />;
    case 'settings': return <SettingsPage />;
  }
}

/** `?page=flash` opens on that page; a link that names a target, interface or board opens on Session Setup. */
function initialPage(): PageId {
  const query = new URLSearchParams(window.location.search);
  const wanted = query.get('page') as PageId | null;
  if (wanted && navigation.some(item => item.id === wanted)) return wanted;
  return query.get('target') || query.get('interface') || query.get('board') ? 'setup' : 'overview';
}

// Inside another application's frame the brand block is dropped: the host already says what this is.
const embedded = new URLSearchParams(window.location.search).get('embed') === '1' || window.self !== window.top;

export function App() {
  const [page, setPage] = useState<PageId>(initialPage);
  const { status, wsConnected, connectTcl, disconnectTcl, stopProcess } = useOpenOcd();
  const active = navigation.find(item => item.id === page) ?? navigation[0];

  // Alt+1 … Alt+9 jump to the first nine pages.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!event.altKey || event.ctrlKey || event.metaKey || !/^[1-9]$/.test(event.key)) return;
      event.preventDefault();
      setPage(navigation[Number(event.key) - 1].id);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <div className={`app-shell${embedded ? ' embedded' : ''}`}>
      <aside className="sidebar">
        {!embedded && (
          <div className="brand">
            <div className="brand-mark">OC</div>
            <div>
              <strong>OpenOCD Studio</strong>
              <span>TypeScript debug GUI</span>
            </div>
          </div>
        )}
        <nav>
          {navigation.map((item, index) => (
            <button key={item.id} className={item.id === page ? 'active' : ''} onClick={() => setPage(item.id)}
              title={index < 9 ? `${item.hint} (Alt+${index + 1})` : item.hint}>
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
        <main>{renderPage(page, setPage)}</main>
      </div>
    </div>
  );
}
