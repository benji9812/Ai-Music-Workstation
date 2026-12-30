import { useId, type CSSProperties, type ReactNode } from "react";

type PanelProps = {
  title: string;
  expanded: boolean;
  onToggle: () => void;
  children: ReactNode;
  actions?: ReactNode;
  className?: string;
  style?: CSSProperties;
};

export function CollapsiblePanel({ title, expanded, onToggle, children, actions, className = "", style }: PanelProps) {
  const panelId = useId();
  return <section className={`glass-panel workstation-panel ${!expanded ? "is-minimized" : ""} ${className}`}
    aria-label={title + " panel"} style={style}>
    <header className="workstation-panel-header">
      <h2 className="section-title">{title}</h2>
      {actions && <div className="workstation-panel-actions" hidden={!expanded}>{actions}</div>}
      <button type="button" className="workstation-panel-toggle" aria-expanded={expanded}
        aria-controls={panelId} aria-label={(expanded ? "Minimize " : "Maximize ") + title}
        title={(expanded ? "Minimize " : "Maximize ") + title} onClick={onToggle}>
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
          <path d={expanded ? "M4 10l4-4 4 4" : "M4 6l4 4 4-4"} fill="none" stroke="currentColor"
            strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"/>
        </svg>
      </button>
    </header>
    <div id={panelId} className="workstation-panel-content" hidden={!expanded}>{children}</div>
  </section>;
}
