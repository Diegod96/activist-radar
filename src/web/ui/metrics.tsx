import { useState, type ReactNode } from 'react';

export function StatCard({ label, value, status, children }: {
  label: string;
  value: string;
  status?: 'verified' | 'withheld';
  children?: ReactNode;
}) {
  return (
    <div className="kpi">
      <dt className={status}>{label}</dt>
      <dd>{value}{children}</dd>
    </div>
  );
}

export interface BreakdownRow {
  id: string;
  label: ReactNode;
  value: number;
  display: string;
  detail?: ReactNode;
  onSelect?: () => void;
  link?: (content: ReactNode) => ReactNode;
}

export function CompactBreakdown({ title, total, caption, rows, barValues = rows, action, children }: {
  title: string;
  total?: string;
  caption?: string;
  rows: BreakdownRow[];
  barValues?: Pick<BreakdownRow, 'id' | 'value'>[];
  action?: ReactNode;
  children?: ReactNode;
}) {
  const [active, setActive] = useState<string>();
  return (
    <section className="breakdown" aria-label={title}>
      <h2>{title}</h2>
      {total && <strong className="breakdown__total">{total}</strong>}
      {caption && <span className="subtle">{caption}</span>}
      {action}
      {barValues.some((row) => row.value > 0) && (
        <div className="breakdown__bar" aria-hidden="true" onPointerLeave={() => setActive(undefined)}>
          {barValues.map(({ id, value }, index) => value > 0 && (
            <i key={id} data-tone={index % 5} onPointerEnter={() => setActive(id)}
              style={{ flex: value, opacity: active == null || active === id ? 1 : 0.35 }} />
          ))}
        </div>
      )}
      <div className="breakdown__rows" tabIndex={rows.length > 4 ? 0 : undefined} onPointerLeave={() => setActive(undefined)} onBlur={() => setActive(undefined)}>
        {rows.map(({ id, label, display, detail, link, onSelect }, index) => {
          const content = (
            <>
              <i aria-hidden="true" data-tone={index % 5} />
              <span>{label}</span>
              <strong>{display}</strong>
              {detail}
            </>
          );
          return (
            <div key={id} data-active={id === active} onPointerEnter={() => setActive(id)} onFocus={() => setActive(id)}>
              {link ? link(content) : onSelect ? (
                <button type="button" onClick={onSelect}>{content}</button>
              ) : <div>{content}</div>}
            </div>
          );
        })}
      </div>
      {children}
    </section>
  );
}
