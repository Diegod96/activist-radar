import { getRouteApi } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { formatDateTime, shortReleaseId } from './format.ts';
import { Icon } from './icons.tsx';
import { usePinnedRelease } from './state.ts';

const rootApi = getRouteApi('__root__');

/** While the newer-data notice is up, its button is the only one. A modal makes the toolbar inert, so render the same snapshot action inside it. */
export function PinnedSnapshot() {
  const { releaseId } = rootApi.useSearch();
  const { latest } = usePinnedRelease();
  if (!releaseId) return null;
  return (
    <div className="pinned" data-testid="pinned-release">
      Viewing snapshot {shortReleaseId(releaseId)}
      {!latest.changed && (
        <button type="button" className="link-button" disabled={latest.loading} onClick={latest.load}>
          {latest.loading ? 'Loading latest…' : 'Load latest data'}
        </button>
      )}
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

export function ResultsMeta({ children, builtAt, updating }: {
  children: ReactNode;
  builtAt: string;
  updating: boolean;
}) {
  return (
    <div className="results-meta">
      <span role="status" aria-atomic="true">
        {children}
        {updating && <span className="updating">, updating…</span>}
      </span>
      <span className="results-meta__snapshot">
        <Icon name="clock" size={14} /> Snapshot built <time dateTime={builtAt}>{formatDateTime(builtAt)}</time>
      </span>
    </div>
  );
}

export const SERVER_ERROR = 'The server did not respond properly. Your search and filters are kept.';
export const NO_FILINGS = 'No filings are available right now';

export function NoReleaseCard() {
  return (
    <div className="onboarding" data-testid="empty-no-release">
      <h1>{NO_FILINGS}</h1>
      <p className="subtle">This page checks again every 30 seconds.</p>
    </div>
  );
}

/** The only notice and the only button while the version on screen is gone. */
export function ReplacedCard({ loading, onLoad }: { loading: boolean; onLoad: () => void }) {
  return (
    <div className="empty-card" role="alert" data-testid="banner-release-expired">
      <p>This version of the data is no longer available. Your search and filters are kept.</p>
      <button type="button" className="button button--primary button--load" disabled={loading} onClick={onLoad}>
        {loading ? 'Loading latest…' : 'Load latest data'}
      </button>
    </div>
  );
}
