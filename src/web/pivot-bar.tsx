import { useQuery } from '@tanstack/react-query';
import { defaultParseSearch, defaultStringifySearch, getRouteApi, Link, useNavigate } from '@tanstack/react-router';
import type { MouseEvent, ReactElement } from 'react';
import type { Pillar } from '../shared/contracts.ts';
import { NO_FILINGS } from './filters.tsx';
import { fetchTickerPivot, type TickerPivotResult } from './api/client.ts';
import { formatCount, formatQuarterLabel } from './format.ts';
import { snapshotQuery } from './snapshot.tsx';
import { asInternalPath, usePinnedRelease, validateWorkspaceSearch, type WorkspaceSearch } from './state.ts';

const rootApi = getRouteApi('__root__');

type AppPath = '/' | '/campaigns' | '/clusters' | '/overlap';
type PillarPath = Exclude<AppPath, '/'>;

const PATH_LABEL: Record<AppPath, string> = {
  '/': 'Overview',
  '/campaigns': '13D campaigns',
  '/clusters': 'Form 4 clusters',
  '/overlap': '13F overlap',
};

const PILLAR_PATH: Record<Pillar, PillarPath> = { '13f': '/overlap', form4: '/clusters', '13d': '/campaigns' };

function isAppPath(pathname: string): pathname is AppPath {
  return Object.hasOwn(PATH_LABEL, pathname);
}

/**
 * The current view as an internal path, e.g. `/overlap?quarter=2026Q3&edge=…&releaseId=…`, for `returnTo`.
 * A nested `returnTo` is dropped so the trail never grows.
 */
export function buildReturnToPath(pathname: AppPath, search: WorkspaceSearch): string {
  const { returnTo: _nested, ...rest } = search;
  return `${pathname}${defaultStringifySearch(rest)}`;
}

/** Parses a validated `returnTo` back into a typed route and search, or null when it is not an app route. */
export function parseReturnTo(returnTo: string | undefined): { to: AppPath; search: WorkspaceSearch } | null {
  const path = asInternalPath(returnTo);
  if (!path) return null;
  const url = new URL(path, 'http://internal.invalid');
  if (!isAppPath(url.pathname)) return null;
  return { to: url.pathname, search: validateWorkspaceSearch(defaultParseSearch(url.search)) };
}

/** Search for a pivot into `issuerCik`: keeps the pinned snapshot and the first `returnTo` of the trail. */
export function pivotSearch(
  pathname: AppPath,
  current: WorkspaceSearch,
  issuerCik: string,
  releaseId: string | undefined,
): WorkspaceSearch {
  return {
    issuer: issuerCik,
    releaseId,
    returnTo: current.returnTo ?? buildReturnToPath(pathname, current),
  };
}

/**
 * Returns a handler that pivots the current view to one issuer. `keep` lists filters the target view should
 * retain (e.g. the 13F quarter); everything else, including open drawers, is cleared.
 */
export function useIssuerPivot(pathname: PillarPath, keep: (search: WorkspaceSearch) => WorkspaceSearch = () => ({})) {
  const search: WorkspaceSearch = rootApi.useSearch();
  const navigate = useNavigate();
  const { shown } = usePinnedRelease().latest;
  return (issuerCik: string) => {
    void navigate({
      to: pathname,
      search: { ...keep(search), ...pivotSearch(pathname, search, issuerCik, shown) },
      resetScroll: false,
    });
  };
}

/** Small inline control that pivots one issuer across 13F, Form 4 and 13D. */
export function PivotIssuerButton({
  pathname,
  issuerCik,
  label,
  keep,
  children = 'See all filings',
}: {
  pathname: PillarPath;
  issuerCik: string;
  /** Who is being pivoted, for screen readers, e.g. `KVUE`. */
  label: string;
  keep?: (search: WorkspaceSearch) => WorkspaceSearch;
  children?: string;
}): ReactElement {
  const pivot = useIssuerPivot(pathname, keep);
  return (
    <button
      type="button"
      className="pivot-button"
      data-testid="pivot-issuer"
      data-issuer-cik={issuerCik}
      aria-label={`See all filings for ${label}`}
      title="13F, Form 4 and 13D filings for this issuer"
      onClick={(event: MouseEvent) => {
        event.stopPropagation();
        pivot(issuerCik);
      }}
    >
      {children}
    </button>
  );
}

// ---------------------------------------------------------------------------
// Ticker pivot bar
// ---------------------------------------------------------------------------

/** Without a quarter, the 13F holders are those of the latest one in which the issuer was held. */
export const tickerPivotQuery = (issuerCik: string, releaseId: string | undefined, quarter?: string) => snapshotQuery<TickerPivotResult>(
  releaseId,
  ['ticker-pivot', issuerCik, releaseId ?? null, quarter ?? null],
  (signal) => fetchTickerPivot(issuerCik, { releaseId, quarter }, signal),
);

export function TickerPivotBar({
  issuerCik,
  activePillar,
  releaseId,
  quarter,
  returnTo,
  onClear,
}: {
  issuerCik: string;
  activePillar: Pillar;
  releaseId: string | undefined;
  /** /overlap only: the 13F quarter on screen, or null while it is not known yet. */
  quarter?: string | null;
  returnTo: string | undefined;
  onClear: () => void;
}): ReactElement {
  const search: WorkspaceSearch = rootApi.useSearch();
  const pivot = useQuery({
    ...tickerPivotQuery(issuerCik, releaseId, quarter ?? undefined),
    enabled: releaseId !== undefined && quarter !== null,
  });
  const result: TickerPivotResult | undefined = pivot.data;
  const data = result?.kind === 'ok' ? result.envelope.data : null;
  const counts = data
    ? {
        '13f': new Set(data.f13Holders.filter((holder) => holder.deltaStatus !== 'exited').map((holder) => holder.managerCik)).size,
        form4: data.form4Clusters.length,
        '13d': data.campaigns13d.length,
      }
    : result?.kind === 'not_found'
      ? { '13f': 0, form4: 0, '13d': 0 }
      : null;

  const linkSearch: WorkspaceSearch = { issuer: issuerCik, releaseId, returnTo };
  // The link opens the quarter that was counted. On /overlap that is the one in the address, or none for the latest.
  const linkQuarter = activePillar === '13f' ? search.quarter : data?.f13Holders[0]?.quarterLabel;
  const back = parseReturnTo(returnTo);

  const pillars: { pillar: Pillar; label: (count: string) => string }[] = [
    {
      pillar: '13f',
      // The count covers every position, also while the page shows common stock only.
      label: (count) => `13F overlap (${count} ${counts?.['13f'] === 1 ? 'holder' : 'holders'}${activePillar === '13f' && search.commonStockOnly ? ' of any security type' : ''})`,
    },
    { pillar: 'form4', label: (count) => `Form 4 clusters (${count} across all windows)` },
    { pillar: '13d', label: (count) => `13D campaigns (${count})` },
  ];

  const identity = [data?.ticker, data?.issuerName, `CIK ${issuerCik}`].filter(Boolean).join(', ');

  return (
    <section className="pivot-bar" aria-label="Issuer pivot" data-testid="ticker-pivot-bar" data-issuer-cik={issuerCik}>
      <div className="pivot-bar__head">
        {back && (
          <Link
            to={back.to}
            search={{ ...back.search, releaseId: releaseId ?? back.search.releaseId }}
            className="pivot-bar__return"
            data-testid="pivot-return"
          >
            ← Return to {PATH_LABEL[back.to]}
          </Link>
        )}
        <span className="pivot-bar__issuer" data-testid="pivot-issuer-badge">
          <span className="pivot-bar__eyebrow">Issuer</span>
          <span className="pivot-bar__identity">{identity}</span>
        </span>
        <button type="button" className="link-button pivot-bar__clear" onClick={onClear}>
          Clear issuer
        </button>
      </div>
      <nav className="pivot-bar__links" aria-label="This issuer across filing types">
        {pillars.map(({ pillar, label }) => {
          const active = pillar === activePillar;
          const count = counts ? formatCount(counts[pillar]) : pivot.isPending ? '…' : 'unavailable';
          return (
            <Link
              key={pillar}
              to={PILLAR_PATH[pillar]}
              search={pillar === '13f' ? { ...linkSearch, quarter: linkQuarter } : linkSearch}
              className={`pivot-bar__link${active ? ' pivot-bar__link--active' : ''}`}
              aria-current={active ? 'page' : undefined}
              data-testid={`pivot-link-${pillar}`}
            >
              {label(count)}
            </Link>
          );
        })}
      </nav>
      {result?.kind === 'not_found' && (
        <p className="pivot-bar__note subtle">
          {quarter
            ? `This issuer has no 13F records for ${formatQuarterLabel(quarter)}, and no Form 4 or 13D records in this snapshot.`
            : 'This issuer has no 13F, Form 4 or 13D records in this snapshot.'}
        </p>
      )}
      {result?.kind === 'evicted' && (
        <p className="pivot-bar__note subtle">This snapshot has been replaced; record counts are unavailable.</p>
      )}
      {result?.kind === 'no_release' && <p className="pivot-bar__note subtle">{NO_FILINGS}.</p>}
      {pivot.isError && <p className="pivot-bar__note subtle">Record counts could not be loaded.</p>}
    </section>
  );
}
