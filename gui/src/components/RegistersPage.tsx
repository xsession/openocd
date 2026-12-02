import { useMemo, useState } from 'react';
import { useOpenOcd } from '../state/OpenOcdContext';
import { parseRegisters } from '../utils/parsing';
import { Card, Field, OutputPanel } from './common';

export function RegistersPage() {
  const { sendCommand, status } = useOpenOcd();
  const [output, setOutput] = useState('');
  const [registerName, setRegisterName] = useState('pc');
  const [registerValue, setRegisterValue] = useState('0x00000000');
  const [filter, setFilter] = useState('');
  const rows = useMemo(() => parseRegisters(output), [output]);
  const filteredRows = rows.filter(row => row.name.toLowerCase().includes(filter.toLowerCase()));

  async function load(reg?: string) {
    const result = await sendCommand(reg ? `reg ${reg}` : 'reg').catch(error => String(error));
    setOutput(result);
  }

  return (
    <div className="two-column-page wide-left">
      <Card
        title="Architectural registers"
        subtitle="Inspect target registers and write individual values"
        actions={<button className="primary" disabled={!status.connected} onClick={() => void load()}>Load registers</button>}
      >
        <div className="table-toolbar">
          <input value={filter} onChange={event => setFilter(event.target.value)} placeholder="Filter registers…" />
          <span className="muted">{filteredRows.length} of {rows.length}</span>
        </div>
        {filteredRows.length > 0 ? (
          <div className="table-wrap tall">
            <table>
              <thead><tr><th>Name</th><th>Value</th><th>Details</th><th /></tr></thead>
              <tbody>
                {filteredRows.map(row => (
                  <tr key={row.name}>
                    <td className="mono strong">{row.name}</td>
                    <td className="mono">{row.value}</td>
                    <td>{row.details}</td>
                    <td><button className="ghost" onClick={() => { setRegisterName(row.name); setRegisterValue(row.value); }}>Edit</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <OutputPanel output={output} empty="Load registers after halting a target." />
        )}
      </Card>

      <div className="stack">
        <Card title="Register editor">
          <Field label="Register"><input value={registerName} onChange={event => setRegisterName(event.target.value)} /></Field>
          <Field label="Value"><input value={registerValue} onChange={event => setRegisterValue(event.target.value)} /></Field>
          <div className="button-row">
            <button className="primary" disabled={!status.connected} onClick={() => void sendCommand(`reg ${registerName} ${registerValue}`)}>Write register</button>
            <button disabled={!status.connected} onClick={() => void load(registerName)}>Read one</button>
          </div>
        </Card>

        <Card title="Execution context">
          <div className="button-grid">
            <button disabled={!status.connected} onClick={() => void sendCommand('halt')}>Halt</button>
            <button disabled={!status.connected} onClick={() => void sendCommand('step')}>Step</button>
            <button disabled={!status.connected} onClick={() => void sendCommand('resume')}>Resume</button>
            <button disabled={!status.connected} onClick={() => void sendCommand('arm disassemble pc 16')}>Disassemble</button>
          </div>
          <p className="muted">Register availability and names depend on the active target architecture.</p>
        </Card>
      </div>
    </div>
  );
}
