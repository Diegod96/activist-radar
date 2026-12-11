import { useQuery } from '@tanstack/react-query';
import { defaultParseSearch, defaultStringifySearch, getRouteApi, Link, useNavigate } from '@tanstack/react-router';
import type { MouseEvent, ReactElement } from 'react';
import { fetchTickerPivot, type TickerPivotResult } from './api/client.ts';
import { formatCount } from './format.ts';
import { asInternalPath, usePinnedRelease, validateWorkspaceSearch, type WorkspaceSearch } from './state.ts';

const rootApi = getRouteApi('__root__');

export type PivotPillar = '13f' | 'form4' | '13d';
export type AppPath = '/' | '/campaigns' | '/clusters' | '/overlap';
export type PillarPath = Exclude<AppPath, '/'>;

const PATH_LABEL: Record<AppPath, string> = {
  '/': 'Overview',
  '/campaigns': '13D Campaigns',
  '/clusters': 'Form 4 Clusters',
  '/overlap': '13F Overlap',
};

const PILLAR_PATH: Record<PivotPillar, PillarPath> = { '13f': '/overlap', form4: '/clusters', '13d': '/campaigns' };

function isAppPath(pathname: string): pathname is AppPath {
  return Object.hasOwn(PATH_LABEL, pathname);
}

function definedOnly(search: WorkspaceSearch): Record<string, unknown> {
  return Object.fromEntries(Object.entries(search).filter(([, value]) => value !== undefined));
}

/**
 * The current view as an internal path, e.g. `/overlap?quarter=2026Q3&edge=…&releaseId=…`, for `returnTo`.
 * A nested `returnTo` is dropped so the trail never grows.
 */
export function buildReturnToPath(pathname: AppPath, search: WorkspaceSearch): string {
  const { returnTo: _nested, ...rest } = search;
  return `${pathname}${defaultStringifySearch(definedOnly(rest))}`;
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
  const { capturedReleaseId } = usePinnedRelease();
  return (issuerCik: string) => {
    const releaseId = search.releaseId ?? capturedReleaseId ?? undefined;
    void navigate({
      to: pathname,
      search: { ...keep(search), ...pivotSearch(pathname, search, issuerCik, releaseId) },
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
  children = 'Pivot',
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
      aria-label={`Pivot ${label} across 13F, Form 4 and 13D`}
      title="Pivot across 13F, Form 4 and 13D"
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

export function TickerPivotBar({
  issuerCik,
  activePillar,
  releaseId,
  returnTo,
  onClear,
}: {
  issuerCik: string;
  activePillar: PivotPillar;
  releaseId: string | undefined;
  returnTo: string | undefined;
  onClear: () => void;
}): ReactElement {
  const pivot = useQuery({
    queryKey: ['ticker-pivot', issuerCik, releaseId ?? null],
    queryFn: ({ signal }) => fetchTickerPivot(issuerCik, { releaseId }, signal),
    // Keep counts on screen while the same issuer is re-read against a newly pinned snapshot.
    placeholderData: (previous, previousQuery) => (previousQuery?.queryKey[1] === issuerCik ? previous : undefined),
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
  const back = parseReturnTo(returnTo);

  const pillars: { pillar: PivotPillar; label: (count: string) => string }[] = [
    {
      pillar: '13f',
      label: (count) => `13F Overlap (${count} ${counts?.['13f'] === 1 ? 'holder' : 'holders'})`,
    },
    { pillar: 'form4', label: (count) => `Form 4 Clusters (${count})` },
    { pillar: '13d', label: (count) => `13D Campaigns (${count})` },
  ];

  const identity = [data?.ticker, data?.issuerName, `CIK ${issuerCik}`].filter(Boolean).join(' · ');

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
      <nav className="pivot-bar__links" aria-label="Pivot this issuer across pillars">
        {pillars.map(({ pillar, label }) => {
          const active = pillar === activePillar;
          const count = counts ? formatCount(counts[pillar]) : '…';
          return (
            <Link
              key={pillar}
              to={PILLAR_PATH[pillar]}
              search={linkSearch}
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
        <p className="pivot-bar__note subtle">This issuer has no 13F, Form 4 or 13D records in this snapshot.</p>
      )}
      {result?.kind === 'evicted' && (
        <p className="pivot-bar__note subtle">This snapshot has been replaced; record counts are unavailable.</p>
      )}
      {result?.kind === 'no_release' && <p className="pivot-bar__note subtle">{result.message}</p>}
      {pivot.isError && <p className="pivot-bar__note subtle">Record counts could not be loaded.</p>}
    </section>
  );
}
