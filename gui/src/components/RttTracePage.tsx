import { useState } from 'react';
import { useOpenOcd } from '../state/OpenOcdContext';
import { tclQuote } from '../utils/tcl';
import { Card, Field, OutputPanel } from './common';

export function RttTracePage() {
  const { sendCommand, status } = useOpenOcd();
  const [output, setOutput] = useState('');
  const [rttAddress, setRttAddress] = useState('0x20000000');
  const [rttSize, setRttSize] = useState('0x10000');
  const [rttId, setRttId] = useState('SEGGER RTT');
  const [rttPort, setRttPort] = useState('9090');
  const [rttChannel, setRttChannel] = useState('0');
  const [polling, setPolling] = useState('100');
  const [traceCommand, setTraceCommand] = useState('tpiu config internal :3344 uart off 16000000 2000000');

  async function run(command: string) {
    const result = await sendCommand(command).catch(error => String(error));
    setOutput(result);
  }

  return (
    <div className="two-column-page">
      <div className="stack">
        <Card title="SEGGER RTT" subtitle="Control block discovery, polling, channels, and TCP streaming">
          <div className="form-grid three">
            <Field label="Search address"><input value={rttAddress} onChange={event => setRttAddress(event.target.value)} /></Field>
            <Field label="Search size"><input value={rttSize} onChange={event => setRttSize(event.target.value)} /></Field>
            <Field label="Control block ID"><input value={rttId} onChange={event => setRttId(event.target.value)} /></Field>
          </div>
          <div className="button-row">
            <button className="primary" disabled={!status.connected} onClick={() => void run(`rtt setup ${rttAddress} ${rttSize} ${tclQuote(rttId)}`)}>Setup</button>
            <button disabled={!status.connected} onClick={() => void run('rtt start')}>Start capture</button>
            <button disabled={!status.connected} onClick={() => void run('rtt channels')}>Channels</button>
            <button disabled={!status.connected} onClick={() => void run('rtt stop')}>Stop capture</button>
          </div>
          <div className="form-grid three">
            <Field label="Server port"><input value={rttPort} onChange={event => setRttPort(event.target.value)} /></Field>
            <Field label="Channel"><input value={rttChannel} onChange={event => setRttChannel(event.target.value)} /></Field>
            <Field label="Polling ms"><input value={polling} onChange={event => setPolling(event.target.value)} /></Field>
          </div>
          <div className="button-row">
            <button disabled={!status.connected} onClick={() => void run(`rtt server start ${rttPort} ${rttChannel}`)}>Start TCP stream</button>
            <button disabled={!status.connected} onClick={() => void run(`rtt server stop ${rttPort}`)}>Stop TCP stream</button>
            <button disabled={!status.connected} onClick={() => void run(`rtt polling_interval ${polling}`)}>Set polling</button>
          </div>
        </Card>

        <Card title="Semihosting">
          <div className="button-grid">
            <button disabled={!status.connected} onClick={() => void run('arm semihosting enable')}>Enable</button>
            <button disabled={!status.connected} onClick={() => void run('arm semihosting disable')}>Disable</button>
            <button disabled={!status.connected} onClick={() => void run('arm semihosting_fileio enable')}>File I/O on</button>
            <button disabled={!status.connected} onClick={() => void run('arm semihosting_fileio disable')}>File I/O off</button>
          </div>
        </Card>
      </div>

      <div className="stack last-fills">
        <Card title="Trace and instrumentation" subtitle="Architecture-specific helpers for TPIU, ETM, ITM, and trace capture">
          <Field label="Trace command" hint="Edit before running: 16000000 is the trace clock (on most chips the core clock), 2000000 the SWO bit rate. Support depends on target and adapter">
            <textarea rows={3} value={traceCommand} onChange={event => setTraceCommand(event.target.value)} />
          </Field>
          <div className="button-row">
            <button className="primary" disabled={!status.connected} onClick={() => void run(traceCommand)}>Run trace command</button>
          </div>
          <div className="template-list">
            {[
              ['SWO through this adapter, to TCP port 3344', 'tpiu config internal :3344 uart off 16000000 2000000'],
              ['SWO to another capture tool', 'tpiu config external uart off 16000000 2000000'],
              ['ETM trigger', 'etm trigger'],
              ['ITM stimulus on', 'itm port 0 on'],
              ['ITM stimulus off', 'itm port 0 off']
            ].map(([label, command]) => (
              <button key={label} className="ghost wide" onClick={() => setTraceCommand(command)}>{label}<code>{command}</code></button>
            ))}
          </div>
        </Card>

        <Card title="Output" className="fills">
          <OutputPanel output={output} empty="RTT, semihosting, and trace output appears here." />
        </Card>
      </div>
    </div>
  );
}
