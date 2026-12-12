import { getRouteApi } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { formatDateTime, shortReleaseId } from './format.ts';
import { Icon } from './icons.tsx';

const rootApi = getRouteApi('__root__');

/** A modal makes the toolbar inert, so render the same snapshot action inside it. */
export function PinnedSnapshot({ onReturn }: { onReturn: () => void }) {
  const { releaseId } = rootApi.useSearch();
  if (!releaseId) return null;
  return (
    <div className="pinned" data-testid="pinned-release">
      Viewing snapshot <span className="mono">{shortReleaseId(releaseId)}</span>
      <button type="button" className="link-button" onClick={onReturn}>
        Return to latest
      </button>
    </div>
  );
}

interface FilterProps<T extends string> {
  label: string;
  options: { value: T | undefined; label: string }[];
  value: T | undefined;
  onChange: (value: T | undefined) => void;
}

export function FilterGroup<T extends string>({ label, options, value, onChange }: FilterProps<T>) {
  return (
    <div className="filter-field" role="group" aria-label={label}>
      <span className="field-label">{label}</span>
      <div className="filter-group">
        {options.map((option) => (
          <button
            key={option.label}
            type="button"
            className="filter-pill"
            aria-pressed={option.value === value}
            onClick={() => onChange(option.value)}
          >
            {option.label}
          </button>
        ))}
      </div>
    </div>
  );
}

/** Longer lists of options get a single native control at every viewport size. */
export function FilterSelect<T extends string>({ label, options, value, onChange }: FilterProps<T>) {
  return (
    <label className="filter-field">
      <span className="field-label">{label}</span>
      <select
        className="filter-select"
        value={value ?? ''}
        onChange={(event) => onChange(options.find((option) => option.value === event.target.value)?.value)}
      >
        {options.map((option) => <option key={option.label} value={option.value ?? ''}>{option.label}</option>)}
      </select>
    </label>
  );
}

export function SearchField({ label, placeholder, value, onChange }: {
  label: string;
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <label className="search-field">
      <span className="field-label">{label}</span>
      <Icon name="search" />
      <input type="search" placeholder={placeholder} value={value} onChange={(event) => onChange(event.target.value)} />
    </label>
  );
}

export function ResultsMeta({ children, builtAt, updating, onReset }: {
  children: ReactNode;
  builtAt: string;
  updating: boolean;
  onReset?: () => void;
}) {
  return (
    <div className="results-meta">
      <span role="status" aria-atomic="true">
        {children}
        {updating && <span className="updating"> · Updating…</span>}
      </span>
      {onReset && <button className="link-button" type="button" onClick={onReset}>Reset filters</button>}
      <span className="results-meta__snapshot">
        <Icon name="clock" size={14} /> Snapshot built <time dateTime={builtAt}>{formatDateTime(builtAt)}</time>
      </span>
    </div>
  );
}
