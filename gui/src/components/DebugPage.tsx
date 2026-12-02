import { useState } from 'react';
import { useOpenOcd } from '../state/OpenOcdContext';
import { Card, Field, OutputPanel } from './common';

export function DebugPage() {
  const { sendCommand, status } = useOpenOcd();
  const [output, setOutput] = useState('');
  const [bpAddress, setBpAddress] = useState('0x00000000');
  const [bpLength, setBpLength] = useState('2');
  const [bpHardware, setBpHardware] = useState(true);
  const [wpAddress, setWpAddress] = useState('0x20000000');
  const [wpLength, setWpLength] = useState('4');
  const [wpMode, setWpMode] = useState('w');
  const [speed, setSpeed] = useState('1000');
  const [resetConfig, setResetConfig] = useState('srst_only srst_nogate');

  async function run(command: string) {
    const result = await sendCommand(command).catch(error => String(error));
    setOutput(result);
  }

  return (
    <div className="page-grid">
      <Card title="Run control" subtitle="Reset, halt, step, resume, and inspect execution state">
        <div className="button-grid large">
          <button className="primary" disabled={!status.connected} onClick={() => void run('reset init')}>Reset init</button>
          <button disabled={!status.connected} onClick={() => void run('reset halt')}>Reset halt</button>
          <button disabled={!status.connected} onClick={() => void run('reset run')}>Reset run</button>
          <button disabled={!status.connected} onClick={() => void run('halt')}>Halt</button>
          <button disabled={!status.connected} onClick={() => void run('resume')}>Resume</button>
          <button disabled={!status.connected} onClick={() => void run('step')}>Step</button>
          <button disabled={!status.connected} onClick={() => void run('poll')}>Poll</button>
          <button disabled={!status.connected} onClick={() => void run('arm disassemble pc 16')}>Disassemble PC</button>
        </div>
      </Card>

      <div className="two-column-page no-page-margin">
        <Card title="Breakpoints">
          <div className="form-grid three">
            <Field label="Address"><input value={bpAddress} onChange={event => setBpAddress(event.target.value)} /></Field>
            <Field label="Length"><input value={bpLength} onChange={event => setBpLength(event.target.value)} /></Field>
            <label className="check-row compact"><input type="checkbox" checked={bpHardware} onChange={event => setBpHardware(event.target.checked)} />Hardware</label>
          </div>
          <div className="button-grid">
            <button className="primary" disabled={!status.connected} onClick={() => void run(`bp ${bpAddress} ${bpLength}${bpHardware ? ' hw' : ''}`)}>Set</button>
            <button disabled={!status.connected} onClick={() => void run('bp')}>List</button>
            <button className="danger" disabled={!status.connected} onClick={() => void run(`rbp ${bpAddress}`)}>Remove address</button>
            <button className="danger" disabled={!status.connected} onClick={() => void run('rbp all')}>Remove all</button>
          </div>
        </Card>

        <Card title="Watchpoints">
          <div className="form-grid three">
            <Field label="Address"><input value={wpAddress} onChange={event => setWpAddress(event.target.value)} /></Field>
            <Field label="Length"><input value={wpLength} onChange={event => setWpLength(event.target.value)} /></Field>
            <Field label="Mode">
              <select value={wpMode} onChange={event => setWpMode(event.target.value)}>
                <option value="r">Read</option><option value="w">Write</option><option value="a">Access</option>
              </select>
            </Field>
          </div>
          <div className="button-grid">
            <button className="primary" disabled={!status.connected} onClick={() => void run(`wp ${wpAddress} ${wpLength} ${wpMode}`)}>Set</button>
            <button disabled={!status.connected} onClick={() => void run('wp')}>List</button>
            <button className="danger" disabled={!status.connected} onClick={() => void run(`rwp ${wpAddress}`)}>Remove address</button>
            <button className="danger" disabled={!status.connected} onClick={() => void run('rwp all')}>Remove all</button>
          </div>
        </Card>
      </div>

      <div className="two-column-page no-page-margin">
        <Card title="Adapter and reset">
          <Field label="Adapter speed (kHz)"><input value={speed} onChange={event => setSpeed(event.target.value)} /></Field>
          <div className="button-row">
            <button disabled={!status.connected} onClick={() => void run(`adapter speed ${speed}`)}>Set speed</button>
            <button disabled={!status.connected} onClick={() => void run('adapter speed')}>Read speed</button>
          </div>
          <Field label="Reset configuration"><input value={resetConfig} onChange={event => setResetConfig(event.target.value)} /></Field>
          <div className="button-row">
            <button disabled={!status.connected} onClick={() => void run(`reset_config ${resetConfig}`)}>Apply reset config</button>
            <button disabled={!status.connected} onClick={() => void run('reset_config')}>Read reset config</button>
          </div>
        </Card>

        <Card title="GDB and server endpoints">
          <div className="button-grid">
            <button disabled={!status.connected} onClick={() => void run('gdb port')}>GDB port</button>
            <button disabled={!status.connected} onClick={() => void run('tcl port')}>Tcl port</button>
            <button disabled={!status.connected} onClick={() => void run('telnet port')}>Telnet port</button>
            <button disabled={!status.connected} onClick={() => void run('gdb memory_map')}>GDB memory map</button>
            <button disabled={!status.connected} onClick={() => void run('gdb target_description')}>Target XML</button>
            <button disabled={!status.connected} onClick={() => void run('scan_chain')}>Scan chain</button>
          </div>
        </Card>
      </div>

      <Card title="Operation output">
        <OutputPanel output={output} empty="Debug operation output appears here." />
      </Card>
    </div>
  );
}
