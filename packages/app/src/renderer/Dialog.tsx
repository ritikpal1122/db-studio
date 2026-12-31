export function Dialog({ label, onClose, wide, size = '', onKey, children }: { label: string; onClose(): void; wide?: boolean; size?: string; onKey?(e: React.KeyboardEvent): void; children: React.ReactNode }) {
  return (
    <div className="shade" onMouseDown={(e) => { if (e.target === e.currentTarget && !wide) onClose(); }}>
      <div role="dialog" aria-modal aria-label={label} className={`dialog${wide ? ' wide' : ''} ${size}`} onKeyDown={(e) => { onKey?.(e); if (e.key === 'Escape') { e.stopPropagation(); onClose(); } }}>{children}</div>
    </div>
  );
}
