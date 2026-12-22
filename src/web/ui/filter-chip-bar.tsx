interface Chip {
  label: string;
  value: string | undefined;
  remove: () => void;
}

export function FilterChipBar({ filters, onClear, emptyTitle }: {
  filters: Chip[];
  onClear: () => void;
  emptyTitle?: string;
}) {
  const active = filters.filter(({ value }) => value);
  if (active.length === 0) return null;
  const bar = (
    <div className="filter-chips" role="group" aria-label="Active filters">
      {active.map(({ label, value, remove }) => (
        <button type="button" className="filter-chip" key={label} aria-label={`Remove ${label} ${value}`} onClick={remove}>
          <span>{label}{label === 'Search' ? '' : ':'}</span> {value} <span aria-hidden="true">×</span>
        </button>
      ))}
      <button type="button" className="link-button" onClick={onClear}>
        {emptyTitle ? 'Reset filters' : 'Clear all'}
      </button>
    </div>
  );
  if (!emptyTitle) return bar;
  return (
    <div className="empty-card" data-testid="empty-no-matches">
      <h2>{emptyTitle}</h2>
      {bar}
    </div>
  );
}
