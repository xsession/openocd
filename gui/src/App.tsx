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
import { SideRail } from './components/SideRail';
import { TargetsPage } from './components/TargetsPage';
import { useOpenOcd } from './state/OpenOcdContext';
import type { PageId } from './types';

const navigation: Array<{ id: PageId; label: string; hint: string; icon: string }> = [
  { id: 'overview', label: 'Overview', hint: 'Status and quick actions',
    icon: 'M4 4h7v7H4zM13 4h7v4h-7zM13 11h7v9h-7zM4 14h7v6H4z' },
  { id: 'setup', label: 'Session Setup', hint: 'Launch configurations',
    icon: 'M4 7h10M18 7h2M4 17h2M10 17h10M16 5v4M8 15v4' },
  { id: 'project', label: 'Projects', hint: 'MPLAB X / CCS / STM32 import',
    icon: 'M3 6h6l2 2h10v11H3z' },
  { id: 'console', label: 'Console', hint: 'Tcl command interface',
    icon: 'M3 5h18v14H3zM7 10l3 2.5L7 15M12.5 15H17' },
  { id: 'targets', label: 'Targets', hint: 'Examination and events',
    icon: 'M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16M12 2v5M12 17v5M2 12h5M17 12h5' },
  { id: 'memory', label: 'Memory', hint: 'Read and write memory',
    icon: 'M6 5h12v14H6zM10 9h4M10 12h4M10 15h4M3 8h3M3 12h3M3 16h3M18 8h3M18 12h3M18 16h3' },
  { id: 'registers', label: 'Registers', hint: 'CPU register inspection',
    icon: 'M4 5h16v4H4zM4 10h16v4H4zM4 15h16v4H4zM9 5v14' },
  { id: 'crash', label: 'Crash', hint: 'Why a Cortex-M faulted',
    icon: 'M12 4l9 16H3zM12 10v4M12 17v.5' },
  { id: 'flash', label: 'Flash', hint: 'Erase, program, verify',
    icon: 'M13 3L5 14h6l-1 7 8-11h-6z' },
  { id: 'debug', label: 'Debug', hint: 'Run control and breakpoints',
    icon: 'M8 8h8v8a4 4 0 0 1-8 0zM9 8a3 3 0 0 1 6 0M3 12h5M16 12h5M4 6l4 3M20 6l-4 3M4 19l4-3M20 19l-4-3' },
  { id: 'rtt-trace', label: 'RTT & Trace', hint: 'Streams and instrumentation',
    icon: 'M3 12h4l3-7 4 14 3-7h4' },
  { id: 'peripherals', label: 'Peripherals', hint: 'CMSIS-SVD explorer',
    icon: 'M7 7h10v10H7zM10 3v4M14 3v4M10 17v4M14 17v4M3 10h4M3 14h4M17 10h4M17 14h4' },
  { id: 'advanced', label: 'Advanced', hint: 'NAND, RTOS, PLD, SVF',
    icon: 'M14.5 6.5a4 4 0 0 0-5 5L4 17l3 3 5.500-5.500a4 4 0 0 0 5-5L15 12l-3-3z' },
  { id: 'logs', label: 'Logs', hint: 'Diagnostics and export',
    icon: 'M5 4h14v16H5zM8 8h8M8 12h8M8 16h5' },
  { id: 'settings', label: 'Settings', hint: 'Bridge and endpoints',
    icon: 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6M12 2v3M12 19v3M2 12h3M19 12h3M4.900 4.900l2.100 2.100M17 17l2.100 2.100M19.100 4.900L17 7M7 17l-2.100 2.100' }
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
      <SideRail storageKey="openocd-studio-rail" active={page} onSelect={id => setPage(id as PageId)}
        items={navigation.map((item, index) => ({ ...item, title: `${item.label}: ${item.hint}${index < 9 ? ` (Alt+${index + 1})` : ''}` }))} />

      <div className="workspace">
        <header className="topbar">
          <div>
            <h1>{!embedded && <small className="app-name">OpenOCD Studio</small>}{active.label}</h1>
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
