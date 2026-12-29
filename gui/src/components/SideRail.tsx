import { useEffect, useRef, useState } from 'react';

/** The bar of pages at the left: symbols, or symbols with names. The button at its top or its right edge makes it wider. */
export interface RailItem { id: string; label: string; title: string; icon: string; badge?: number }

const NARROW = 40, WIDE = 150, MOST = 260;

function kept(key: string): number {
  try { return Number(localStorage.getItem(key)) || NARROW; } catch { return NARROW; }
}

const Symbol = ({ d }: { d: string }) => (
  <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>
);

export function SideRail({ items, active, onSelect, storageKey }: { items: RailItem[]; active: string; onSelect: (id: string) => void; storageKey: string }) {
  const [width, setWidth] = useState(() => kept(storageKey));
  const bar = useRef<HTMLElement>(null);
  const wide = width > NARROW;
  const resize = (px: number) => setWidth(px < 90 ? NARROW : Math.min(MOST, Math.round(px)));
  useEffect(() => {
    try { localStorage.setItem(storageKey, String(width)); } catch { /* without storage the width lasts as long as the page */ }
    window.dispatchEvent(new Event('resize'));
  }, [storageKey, width]);
  const action = wide ? 'Show only the symbols' : 'Show the names of the pages';
  return (
    <nav ref={bar} className={wide ? 'side-rail wide' : 'side-rail'} style={{ width }} aria-label="Pages">
      <div className="side-rail-items">
        <button type="button" className="side-rail-names" title={action} aria-label={action} aria-expanded={wide} onClick={() => setWidth(wide ? NARROW : WIDE)}>
          <Symbol d={wide ? 'M3 4h18v16H3zM9 4v16M16 9l-3 3 3 3' : 'M3 4h18v16H3zM9 4v16M13 9l3 3-3 3'} />{wide && <span>Collapse</span>}
        </button>
        {items.map(item => (
          <button type="button" key={item.id} className={item.id === active ? 'active' : ''} title={item.title} aria-label={item.label}
            aria-current={item.id === active ? 'page' : undefined} onClick={() => onSelect(item.id)}>
            <Symbol d={item.icon} />{wide && <span>{item.label}</span>}{Boolean(item.badge) && <i className="side-rail-badge">{item.badge}</i>}
          </button>
        ))}
      </div>
      <div className="side-rail-edge" role="separator" tabIndex={0} aria-orientation="vertical" aria-label="Width of the bar" aria-valuemin={NARROW} aria-valuemax={MOST} aria-valuenow={width}
        title="Drag to resize. Double click: usual width" onDoubleClick={() => setWidth(NARROW)}
        onPointerDown={event => { event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); }}
        onPointerMove={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) resize(event.clientX - (bar.current?.getBoundingClientRect().left ?? 0)); }}
        onKeyDown={event => {
          const by = event.key === 'ArrowLeft' ? -10 : event.key === 'ArrowRight' ? 10 : 0;
          if (by) { event.preventDefault(); resize(!wide && by > 0 ? 90 : width + by); }
        }} />
    </nav>
  );
}
