import { useMemo, useRef, useState } from 'react';
import { commandGroups } from '../data/commandLibrary';
import { useOpenOcd } from '../state/OpenOcdContext';
import { copyItem, openMenu } from '../utils/contextMenu';
import { Card, EmptyState, Field } from './common';

/** The command itself: the log notes it as `TCL TX: command`. */
const sent = (text: string) => text.replace(/^TCL TX: /, '');

export function ConsolePage() {
  const { sendCommand, status, logs, clearLogs } = useOpenOcd();
  const [input, setInput] = useState('');
  const [filter, setFilter] = useState('');
  const [history, setHistory] = useState<string[]>([]);
  const historyIndex = useRef<number>(-1);
  const consoleEntries = logs.filter(entry => ['command', 'response', 'error', 'event', 'info'].includes(entry.kind));

  const groups = useMemo(() => {
    const query = filter.trim().toLowerCase();
    if (!query) return commandGroups;
    return commandGroups
      .map(group => ({
        ...group,
        templates: group.templates.filter(item => `${item.label} ${item.command} ${item.description}`.toLowerCase().includes(query))
      }))
      .filter(group => group.templates.length > 0);
  }, [filter]);

  async function run(command = input) {
    const trimmed = command.trim();
    if (!trimmed) return;
    setHistory(current => [...current.filter(item => item !== trimmed), trimmed].slice(-100));
    historyIndex.current = -1;
    setInput('');
    await sendCommand(trimmed).catch(() => undefined);
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Enter') {
      event.preventDefault();
      void run();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (!history.length) return;
      const next = historyIndex.current < 0 ? history.length - 1 : Math.max(0, historyIndex.current - 1);
      historyIndex.current = next;
      setInput(history[next]);
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (historyIndex.current < 0) return;
      const next = historyIndex.current + 1;
      if (next >= history.length) {
        historyIndex.current = -1;
        setInput('');
      } else {
        historyIndex.current = next;
        setInput(history[next]);
      }
    }
  }

  return (
    <div className="console-layout">
      <Card title="Tcl console" subtitle={`Direct command channel ${status.connected ? 'connected' : 'disconnected'}`} className="console-main">
        <div className="console-output">
          {consoleEntries.length === 0 && <EmptyState title="Console is empty">Run a command or choose a template.</EmptyState>}
          {consoleEntries.map(entry => (
            <div className={`console-line ${entry.kind}`} key={entry.id} onContextMenu={event => openMenu(event, [
              copyItem('Copy the selected text', window.getSelection()?.toString() ?? ''),
              copyItem('Copy this line', sent(entry.text)),
              copyItem('Copy the whole console', consoleEntries.map(item => `${item.kind === 'command' ? '> ' : ''}${sent(item.text)}`).join('\n')),
              ...(entry.kind === 'command' ? [null, { label: 'Run it again', off: !status.connected, run: () => run(sent(entry.text)) }, { label: 'Put it in the input', off: !status.connected, run: () => setInput(sent(entry.text)) }] : []),
              null,
              { label: 'Clear', run: clearLogs },
            ])}>
              <time>{new Date(entry.ts).toLocaleTimeString()}</time>
              <span className="console-prefix">{entry.kind === 'command' ? '›' : entry.kind === 'error' ? '!' : '·'}</span>
              <pre>{entry.text}</pre>
            </div>
          ))}
        </div>
        <div className="console-input-row">
          <input
            value={input}
            onChange={event => setInput(event.target.value)}
            onKeyDown={onKeyDown}
            placeholder={status.connected ? 'Enter an OpenOCD Tcl command…' : 'Connect to OpenOCD first'}
            disabled={!status.connected}
            autoFocus
          />
          <button className="primary" onClick={() => void run()} disabled={!status.connected || !input.trim()}>Run</button>
          <button className="secondary" onClick={clearLogs}>Clear</button>
        </div>
      </Card>

      <Card title="Command library" subtitle="OpenOCD feature templates" className="command-library">
        <Field label="Filter templates">
          <input value={filter} onChange={event => setFilter(event.target.value)} placeholder="flash, breakpoint, rtt…" />
        </Field>
        <div className="library-scroll">
          {groups.map(group => (
            <section key={group.title}>
              <h3>{group.title}</h3>
              {group.templates.map(item => (
                <div className="template-row" key={`${group.title}-${item.label}`} onContextMenu={event => openMenu(event, [
                  item.label,
                  { label: 'Put it in the input', run: () => setInput(item.command) },
                  { label: 'Run', off: !status.connected, run: () => run(item.command) },
                  copyItem('Copy the command', item.command),
                ])}>
                  <button onClick={() => setInput(item.command)} title="Insert into console">{item.label}</button>
                  <code title={item.command}>{item.command}</code>
                  <small title={item.description}>{item.description}</small>
                  <button className="ghost" onClick={() => void run(item.command)} disabled={!status.connected}>Run</button>
                </div>
              ))}
            </section>
          ))}
        </div>
      </Card>
    </div>
  );
}
