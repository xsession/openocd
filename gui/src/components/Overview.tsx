import { useEffect, useState } from 'react';
import { sessionLabel, useOpenOcd } from '../state/OpenOcdContext';
import type { PageId } from '../types';
import { buildOpenOcdArgs } from '../utils/config';
import { lastOpenOcdError, launchProblem } from '../utils/session';
import { Card, Metric, OutputPanel } from './common';

export function Overview({ go }: { go: (page: PageId) => void }) {
  const { status, wsConnected, sendCommand, connectTcl, disconnectTcl, stopProcess, logs, adapters, scanningAdapters, scanAdapters, session, catalog, launchProcess } = useOpenOcd();
  const problem = launchProblem(session);
  const failure = !status.process.running ? lastOpenOcdError(logs) : '';
  const steps = [
    { done: !problem, title: 'Choose the probe and the target',
      text: problem ? problem : sessionLabel(session),
      action: <button className={problem ? 'primary' : 'secondary'} onClick={() => go('setup')}>{problem ? 'Session setup' : 'Change'}</button> },
    { done: status.process.running, title: 'Start OpenOCD',
      text: status.process.running ? `Running, pid ${status.process.pid ?? '?'}` : failure ? `Stopped: ${failure}` : 'Not running.',
      action: status.process.running ? <button className="danger" onClick={stopProcess}>Stop</button>
        : <button className={!problem ? 'primary' : ''} disabled={Boolean(problem) || !wsConnected} onClick={() => launchProcess(buildOpenOcdArgs(session, catalog?.root))}>Launch</button> },
    { done: status.connected, title: 'Connect to its Tcl service',
      text: status.connected ? `Connected to ${status.host}:${status.port}` : status.process.running ? 'OpenOCD runs; connect to send commands.' : 'Needs OpenOCD running.',
      action: status.connected ? <button className="secondary" onClick={() => void disconnectTcl()}>Disconnect</button>
        : <button className={status.process.running ? 'primary' : ''} disabled={!wsConnected || !status.process.running} onClick={() => void connectTcl()}>Connect</button> }
  ];
  const next = steps.findIndex(step => !step.done);
  const nextTitle = next < 0 ? '' : steps[next].title.charAt(0).toLowerCase() + steps[next].title.slice(1);
  const [targetOutput, setTargetOutput] = useState('');
  const recent = logs.slice(-8).reverse();

  useEffect(() => {
    if (wsConnected && !adapters && !scanningAdapters) void scanAdapters().catch(() => undefined);
  }, [adapters, scanAdapters, scanningAdapters, wsConnected]);

  // Whether the session has a CPU to run, halt and step; an FPGA or CPLD alone has only its JTAG chain.
  const [hasCpu, setHasCpu] = useState<boolean | undefined>(undefined);
  async function refresh() {
    const targets = await sendCommand('targets').catch(() => '');
    const rows = targets.split(/\r?\n/).filter(line => /^\s*\d+\*?\s+\S/.test(line));
    setHasCpu(rows.length > 0);
    if (rows.length === 0) {
      const chain = await sendCommand('scan_chain').catch(error => String(error));
      setTargetOutput(`No CPU in this session; the JTAG chain:\n\n${chain.trim()}`);
      return;
    }
    const poll = await sendCommand('poll').catch(error => String(error));
    setTargetOutput(`${poll.trim()}\n\n${targets.trim()}`.trim());
  }
  useEffect(() => {
    if (status.connected) void refresh().catch(() => undefined);
    else setHasCpu(undefined);
  }, [status.connected]);

  return (
    <div className="page-grid">
      <Card title={next < 0 ? 'Ready' : 'Getting started'} subtitle={next < 0 ? (hasCpu === false ? 'OpenOCD reaches the JTAG chain; there is no CPU to debug.' : 'The target answers; use the pages on the left.') : `Next: ${nextTitle}`}>
        {!wsConnected && <p className="callout bad">The page has lost its bridge to the OpenOCD Studio server; reload the page or check Settings.</p>}
        <ol className="steps">
          {steps.map((step, index) => (
            <li key={step.title} className={step.done ? 'done' : index === next ? 'next' : ''}>
              <span className="step-mark">{step.done ? '✓' : index + 1}</span>
              <div><strong>{step.title}</strong><small>{step.text}</small></div>
              {step.action}
            </li>
          ))}
        </ol>
      </Card>

      <div className="metrics-grid">
        <Metric label="OpenOCD version" value={status.openOcdVersion ?? 'Unknown'} tone={status.openOcdVersion ? 'good' : 'default'} />
        <Metric label="Tcl endpoint" value={`${status.host}:${status.port}`} tone={status.connected ? 'good' : 'warn'} />
        <Metric label="Process PID" value={status.process.running ? status.process.pid ?? 'running' : 'not running'} tone={status.process.running ? 'good' : 'default'} />
        <Metric label="Detected adapters" value={scanningAdapters ? 'scanning…' : adapters ? adapters.length : 'not scanned'} tone={adapters?.length ? 'good' : 'default'} />
        <Metric label="Logged events" value={logs.length} />
        {failure && <Metric label="Last OpenOCD error" value={failure} tone="warn" />}
      </div>

      <div className="two-column-page no-page-margin">
      <Card
        title="Target quick actions"
        subtitle={!status.connected ? 'Available once connected (step 3)' : hasCpu === false ? 'No CPU in this session: only Refresh state applies' : 'Sent through the OpenOCD Tcl service'}
        actions={<button onClick={() => void refresh()} disabled={!status.connected}>Refresh state</button>}
      >
        <div className="button-row">
          {([['Reset and halt', 'reset init', 'Reset the target and stop it before it runs any code'], ['Halt', 'halt', 'Stop the CPU where it is'],
            ['Resume', 'resume', 'Let the CPU run'], ['Step', 'step', 'Run one instruction'], ['Reset and run', 'reset run', 'Reset the target and let it run'],
            ['Poll', 'poll', 'Ask the target for its state']] as const).map(([label, command, hint]) => (
            <button key={command} title={`${hint} (${command})`} disabled={!status.connected || hasCpu === false}
              onClick={() => void sendCommand(command).then(output => setTargetOutput(`> ${command}\n${output.trim()}`)).catch(error => setTargetOutput(`> ${command}\n${String(error)}`))}>{label}</button>
          ))}
        </div>
        <OutputPanel output={targetOutput} empty={status.connected ? 'Press Refresh state, or one of the buttons above.' : 'Not connected yet.'} />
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
    </div>
  );
}
