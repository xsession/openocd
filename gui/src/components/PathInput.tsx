import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { DirListing } from '../../shared/protocol';
import { useOpenOcd } from '../state/OpenOcdContext';

/**
 * A path field with a Browse button that opens a file-browser dialog (a popup over the page). It lists folders of the machine the bridge (and so OpenOCD) runs on, so a
 * chosen path is one OpenOCD can open. Every field that takes a file or folder path uses this; the path-field test
 * fails on a bare <input> under a label that names a file, folder, directory, executable or path.
 */
export function PathInput({ value, onChange, mode = 'file', extensions = [], placeholder, title }: {
  value: string;
  onChange: (value: string) => void;
  /** file: pick an existing file; save: a folder and a typed name; dir: a folder. */
  mode?: 'file' | 'save' | 'dir';
  extensions?: string[];
  placeholder?: string;
  title?: string;
}) {
  const { bridge, session } = useOpenOcd();
  const [listing, setListing] = useState<DirListing | null>(null);
  const [error, setError] = useState('');
  const [all, setAll] = useState(false);
  const filter = all ? [] : extensions;
  const box = useRef<HTMLDivElement>(null);
  const shown = Boolean(listing || error);
  useEffect(() => { if (shown) box.current?.focus(); }, [shown]);       // so Esc closes it straight away

  async function show(path: string, onlyThese = filter) {
    setError('');
    try {
      const found = await bridge.listDir({ path, kind: mode === 'dir' ? 'dir' : 'file', extensions: onlyThese, base: session.cwd || '.' });
      setListing(found);
      if (found.error) setError(found.error);
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : String(problem));
    }
  }

  function open() {
    if (listing) { setListing(null); return; }
    // save: the folder part of the typed path; a bare name starts in OpenOCD's working folder;
    // an empty folder field starts in the home folder (OpenOCD's own folder is rarely where a project lives)
    if (mode === 'dir' && !value.trim()) { void show('~'); return; }
    void show(mode === 'save' ? (/[/\\]/u.test(value) ? value.replace(/[/\\][^/\\]*$/u, '') || value.slice(0, 1) : '') : value);
  }

  const join = (name: string) => (listing ? `${listing.path.replace(/[/\\]+$/u, '')}${listing.sep}${name}` : name);
  const name = (value.split(/[/\\]/u).pop() || '').trim();

  const close = () => { setListing(null); setError(''); };
  const heading = title ?? (mode === 'dir' ? 'Choose a folder' : mode === 'save' ? 'Save as' : 'Choose a file');
  const dialog = (listing || error) && createPortal(
    <div className="path-dialog-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) close(); }}>
      <div className="path-dialog" role="dialog" aria-modal="true" aria-label={heading} ref={box} tabIndex={-1}
        onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); close(); } }}>
        <div className="path-dialog-head">
          <strong>{heading}</strong>
          <span className="path-panel-space" />
          <button type="button" className="path-dialog-x" title="Close (Esc)" onClick={close}>✕</button>
        </div>
        {listing && (
          <div className="path-panel-bar">
            <button type="button" disabled={!listing.parent} title="Up one folder" onClick={() => void show(listing.parent)}>↑</button>
            <button type="button" title="Home folder" onClick={() => void show(listing.home)}>⌂</button>
            {listing.roots.length > 1 && (
              <select aria-label="Drive" value="" onChange={event => event.target.value && void show(event.target.value)}>
                <option value="">Drive</option>
                {listing.roots.map(root => <option key={root} value={root}>{root}</option>)}
              </select>
            )}
            <input key={listing.path} className="path-panel-where" aria-label="Folder shown; type a path and press Enter" title={listing.path}
              defaultValue={listing.path} spellCheck={false}
              onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); void show((event.target as HTMLInputElement).value.trim()); } }} />
            {extensions.length > 0 && mode !== 'dir' && (
              <label className="path-panel-all"><input type="checkbox" aria-label="Show all files" checked={all}
                onChange={event => { setAll(event.target.checked); void show(listing.path, event.target.checked ? [] : extensions); }} />all files</label>
            )}
          </div>
        )}
        {error && <div className="path-panel-error">{error}</div>}
        {listing && (
          <div className="path-panel-list">
            {listing.entries.map(entry => (
              <button type="button" key={entry.name} className={`path-entry ${entry.dir ? 'dir' : 'file'} ${entry.name === listing.selected ? 'selected' : ''}`}
                title={entry.dir ? 'Open this folder' : 'Choose this file'}
                onClick={() => {
                  if (entry.dir) { void show(join(entry.name)); return; }
                  onChange(join(entry.name));
                  close();
                }}>
                <span>{entry.dir ? '📁' : '📄'} {entry.name}</span>
                {!entry.dir && <small>{entry.size.toLocaleString()} B</small>}
              </button>
            ))}
            {!listing.entries.length && <span className="path-panel-empty">Nothing to choose here.</span>}
            {listing.more > 0 && <span className="path-panel-empty">{listing.more} more not shown.</span>}
          </div>
        )}
        <div className="path-panel-bar path-dialog-foot">
          <span className="path-dialog-hint">{mode === 'file' ? 'Click a file to choose it; a folder opens.' : 'Open folders, then choose.'}</span>
          <span className="path-panel-space" />
          <button type="button" onClick={close}>Cancel</button>
          {listing && (mode === 'dir' || mode === 'save') && (
            <button type="button" className="primary" onClick={() => {
              onChange(mode === 'dir' ? listing.path : join(name || 'dump.bin'));
              close();
            }}>{mode === 'dir' ? 'Use this folder' : 'Save here'}</button>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );

  return (
    <span className="path-input">
      <span className="path-input-row">
        <input value={value} onChange={event => onChange(event.target.value)} placeholder={placeholder} spellCheck={false} />
        <button type="button" className="path-browse" title={title ?? (mode === 'dir' ? 'Choose a folder' : 'Choose a file')}
          aria-haspopup="dialog" aria-expanded={Boolean(listing)} onClick={event => { event.preventDefault(); open(); }}>Browse…</button>
      </span>
      {dialog}
    </span>
  );
}
