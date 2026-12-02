import { useEffect, useState } from 'react';
import { useOpenOcd } from '../state/OpenOcdContext';
import { Card, Metric, OutputPanel, StatusPill } from './common';

export function Overview() {
  const { status, wsConnected, sendCommand, connectTcl, disconnectTcl, stopProcess, logs, adapters, scanningAdapters, scanAdapters } = useOpenOcd();
  const [targetOutput, setTargetOutput] = useState('');
  const recent = logs.slice(-8).reverse();

  useEffect(() => {
    if (wsConnected && !adapters && !scanningAdapters) void scanAdapters().catch(() => undefined);
  }, [adapters, scanAdapters, scanningAdapters, wsConnected]);

  async function refresh() {
    const poll = await sendCommand('poll');
    const targets = await sendCommand('targets').catch(() => '');
    setTargetOutput(`${poll.trim()}\n\n${targets.trim()}`.trim());
  }

  return (
    <div className="page-grid">
      <div className="hero-panel">
        <div>
          <p className="eyebrow">OpenOCD control center</p>
          <h1>Professional embedded debugging workspace</h1>
          <p>
            Launch sessions, inspect targets, manipulate memory and registers, program flash,
            manage breakpoints, and use advanced OpenOCD services from one TypeScript interface.
          </p>
        </div>
        <div className="hero-status">
          <StatusPill active={wsConnected} label={wsConnected ? 'Bridge online' : 'Bridge offline'} />
          <StatusPill active={status.connected} label={status.connected ? 'Tcl connected' : 'Tcl disconnected'} />
          <StatusPill active={status.process.running} label={status.process.running ? `Process ${status.process.pid ?? ''}` : 'Process stopped'} />
        </div>
      </div>

      <div className="metrics-grid">
        <Metric label="OpenOCD version" value={status.openOcdVersion ?? 'Unknown'} tone={status.openOcdVersion ? 'good' : 'default'} />
        <Metric label="Tcl endpoint" value={`${status.host}:${status.port}`} tone={status.connected ? 'good' : 'warn'} />
        <Metric label="Process PID" value={status.process.running ? status.process.pid ?? 'running' : 'not running'} tone={status.process.running ? 'good' : 'default'} />
        <Metric label="Detected adapters" value={scanningAdapters ? 'scanning…' : adapters ? adapters.length : 'not scanned'} tone={adapters?.length ? 'good' : 'default'} />
        <Metric label="Logged events" value={logs.length} />
      </div>

      <Card
        title="Target quick actions"
        subtitle="Common operations sent through the OpenOCD Tcl service"
        actions={<button onClick={() => void refresh()} disabled={!status.connected}>Refresh state</button>}
      >
        <div className="button-row">
          <button onClick={() => void sendCommand('init')}>Init</button>
          <button onClick={() => void sendCommand('reset init')}>Reset init</button>
          <button onClick={() => void sendCommand('halt')}>Halt</button>
          <button onClick={() => void sendCommand('resume')}>Resume</button>
          <button onClick={() => void sendCommand('step')}>Step</button>
          <button onClick={() => void sendCommand('poll')}>Poll</button>
          {status.connected ? (
            <button className="secondary" onClick={() => void disconnectTcl()}>Disconnect Tcl</button>
          ) : (
            <button className="primary" onClick={() => void connectTcl()} disabled={!wsConnected}>Connect Tcl</button>
          )}
          {status.process.running && <button className="danger" onClick={stopProcess}>Stop process</button>}
        </div>
        <OutputPanel output={targetOutput} empty="Connect to a target and press Refresh state." />
      </Card>

      <Card title="Activity" subtitle="Latest bridge, process, command, and target events">
        <div className="activity-list">
          {recent.length === 0 && <span className="muted">No activity yet.</span>}
          {recent.map(entry => (
            <div className="activity-row" key={entry.id}>
              <span className={`log-kind ${entry.kind}`}>{entry.kind}</span>
              <span>{entry.text}</span>
              <time>{new Date(entry.ts).toLocaleTimeString()}</time>
            </div>
          ))}
        </div>
      </Card>
    </div>
  );
}
