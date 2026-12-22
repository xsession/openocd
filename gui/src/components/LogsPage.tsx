import { useMemo, useState } from 'react';
import { useOpenOcd } from '../state/OpenOcdContext';
import type { LogKind } from '../types';
import { copyItem, openMenu } from '../utils/contextMenu';
import { Card, Field } from './common';

const kinds: Array<LogKind | 'all'> = ['all', 'action', 'command', 'response', 'stdout', 'stderr', 'event', 'error', 'info'];

export function LogsPage() {
  const { logs, clearLogs } = useOpenOcd();
  const [kind, setKind] = useState<LogKind | 'all'>('all');
  const [query, setQuery] = useState('');
  const filtered = useMemo(() => logs.filter(entry =>
    (kind === 'all' || entry.kind === kind) && entry.text.toLowerCase().includes(query.toLowerCase())
  ), [kind, logs, query]);

  function exportLogs() {
    const content = filtered.map(entry => `${new Date(entry.ts).toISOString()} [${entry.kind}] ${entry.text}`).join('\n');
    const url = URL.createObjectURL(new Blob([content], { type: 'text/plain' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `openocd-studio-${new Date().toISOString().replace(/[:.]/g, '-')}.log`;
    anchor.click();
    URL.revokeObjectURL(url);
  }

  return (
    <Card title="Diagnostics and logs" subtitle="Process output, command traffic, bridge events, and errors" className="logs-page">
      <div className="log-toolbar">
        <Field label="Kind">
          <select value={kind} onChange={event => setKind(event.target.value as LogKind | 'all')}>
            {kinds.map(item => <option key={item} value={item}>{item}</option>)}
          </select>
        </Field>
        <Field label="Search"><input value={query} onChange={event => setQuery(event.target.value)} placeholder="Filter log text…" /></Field>
        <div className="button-row align-end">
          <button onClick={exportLogs} disabled={filtered.length === 0}>Export</button>
          <button className="secondary" onClick={clearLogs}>Clear</button>
        </div>
      </div>
      <div className="log-view">
        {filtered.length === 0 && <div className="empty-state"><strong>No matching log entries</strong></div>}
        {filtered.map(entry => (
          <div className="log-line" key={entry.id} onContextMenu={event => openMenu(event, [
            copyItem('Copy the selected text', window.getSelection()?.toString() ?? ''),
            copyItem('Copy this entry', entry.text),
            copyItem('Copy all shown', filtered.map(item => `${new Date(item.ts).toISOString()} [${item.kind}] ${item.text}`).join('\n')),
            null,
            { label: kind === entry.kind ? 'Show every kind' : `Show only: ${entry.kind}`, run: () => setKind(kind === entry.kind ? 'all' : entry.kind) },
            { label: 'Export…', run: exportLogs },
            { label: 'Clear', run: clearLogs },
          ])}>
            <time>{new Date(entry.ts).toLocaleTimeString()}.{String(entry.ts % 1000).padStart(3, '0')}</time>
            <span className={`log-kind ${entry.kind}`}>{entry.kind}</span>
            <pre>{entry.text}</pre>
          </div>
        ))}
      </div>
    </Card>
  );
}
