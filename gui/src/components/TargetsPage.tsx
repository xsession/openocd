import { useState } from 'react';
import { useOpenOcd } from '../state/OpenOcdContext';
import { Card, Field, OutputPanel } from './common';

export function TargetsPage() {
  const { sendCommand, status } = useOpenOcd();
  const [output, setOutput] = useState('');
  const [targetName, setTargetName] = useState('');
  const [eventName, setEventName] = useState('examine-end');
  const [eventBody, setEventBody] = useState('echo "target examined"');

  async function run(command: string) {
    const result = await sendCommand(command).catch(error => String(error));
    setOutput(result);
    return result;
  }

  async function refreshAll() {
    const targets = await run('targets');
    const names = await sendCommand('target names').catch(() => '');
    const current = await sendCommand('target current').catch(() => '');
    setOutput([targets, names && `target names:\n${names}`, current && `current target:\n${current}`].filter(Boolean).join('\n\n'));
  }

  const targetPrefix = targetName.trim() ? `${targetName.trim()} ` : '';

  return (
    <div className="two-column-page wide-left">
      <Card
        title="Target inventory"
        subtitle="Inspect configured targets, examine state, and switch the active target"
        actions={<button onClick={() => void refreshAll()} disabled={!status.connected}>Refresh</button>}
      >
        <OutputPanel output={output} empty="Press Refresh to query targets, target names, and the current target." />
      </Card>

      <div className="stack">
        <Card title="Target selection">
          <Field label="Target name" hint="Use a value from target names, for example stm32f4x.cpu">
            <input value={targetName} onChange={event => setTargetName(event.target.value)} placeholder="optional current target override" />
          </Field>
          <div className="button-grid">
            <button disabled={!status.connected || !targetName.trim()} onClick={() => void run(`targets ${targetName.trim()}`)}>Make current</button>
            <button disabled={!status.connected} onClick={() => void run(`${targetPrefix}arp_examine`)}>Examine</button>
            <button disabled={!status.connected} onClick={() => void run(`${targetPrefix}arp_halt`)}>Halt</button>
            <button disabled={!status.connected} onClick={() => void run(`${targetPrefix}arp_resume`)}>Resume</button>
            <button disabled={!status.connected} onClick={() => void run(`${targetPrefix}arp_reset assert`)}>Assert reset</button>
            <button disabled={!status.connected} onClick={() => void run(`${targetPrefix}arp_reset deassert`)}>Deassert reset</button>
          </div>
        </Card>

        <Card title="Target events" subtitle="Install small Tcl callbacks for target lifecycle events">
          <Field label="Event name">
            <select value={eventName} onChange={event => setEventName(event.target.value)}>
              {['examine-start', 'examine-end', 'examine-fail', 'reset-start', 'reset-end', 'halted', 'resumed', 'gdb-attach', 'gdb-detach'].map(name => <option key={name} value={name}>{name}</option>)}
            </select>
          </Field>
          <Field label="Tcl callback body">
            <textarea rows={4} value={eventBody} onChange={event => setEventBody(event.target.value)} />
          </Field>
          <div className="button-row">
            <button disabled={!status.connected || !targetName.trim()} onClick={() => void run(`${targetPrefix}configure -event ${eventName} {${eventBody}}`)}>Install event</button>
            <button className="secondary" disabled={!status.connected || !targetName.trim()} onClick={() => void run(`${targetPrefix}configure -event ${eventName} {}`)}>Clear event</button>
          </div>
        </Card>

        <Card title="Examination and polling">
          <div className="button-grid">
            <button disabled={!status.connected} onClick={() => void run('poll')}>Poll</button>
            <button disabled={!status.connected} onClick={() => void run('poll on')}>Poll on</button>
            <button disabled={!status.connected} onClick={() => void run('poll off')}>Poll off</button>
            <button disabled={!status.connected} onClick={() => void run('scan_chain')}>Scan chain</button>
            <button disabled={!status.connected} onClick={() => void run('jtag init')}>JTAG init</button>
            <button disabled={!status.connected} onClick={() => void run('target current')}>Current target</button>
          </div>
        </Card>
      </div>
    </div>
  );
}
