import { diffLines, diffWords, type Change } from 'diff';
import { useMemo, type ReactElement } from 'react';
import type { CampaignFiling } from '../shared/contracts.ts';
import { AMENDMENT_BRANCH_LABEL, formatCount, formatFiledDate, formatFormLabel } from './format.ts';
import { EdgarLink } from './ui/edgar-link.tsx';
import { DiffTimeline } from './ui/diff-timeline.tsx';
import type { DiffMode, WorkspaceSearch } from './state.ts';

interface Item4DiffSummary {
  added: number;
  removed: number;
}

function countWords(value: string): number {
  return value.match(/\S+/g)?.length ?? 0;
}

function countLines(value: string): number {
  const trimmed = value.replace(/\n$/, '');
  return trimmed === '' ? 0 : trimmed.split('\n').length;
}

/** Deterministic Item 4 comparison: same inputs always yield the same change list and counts. */
function computeItem4Diff(base: string, compare: string, mode: DiffMode): { changes: Change[]; summary: Item4DiffSummary } {
  const changes = mode === 'words' ? diffWords(base, compare) : diffLines(base, compare);
  const count = mode === 'words' ? countWords : countLines;
  const summary = { added: 0, removed: 0 };
  for (const change of changes) {
    if (change.added) summary.added += count(change.value);
    else if (change.removed) summary.removed += count(change.value);
  }
  return { changes, summary };
}

function filingOptionLabel(filing: CampaignFiling): string {
  return `${formatFormLabel(filing.formType, filing.amendmentNo)} · filed ${formatFiledDate(filing.filingDate)}`;
}

function plural(count: number, unit: string): string {
  return `${formatCount(count)} ${unit}${count === 1 ? '' : 's'}`;
}

interface Selection {
  base: number;
  compare: number;
  mode: DiffMode;
}

export function diffSelection(
  filings: CampaignFiling[],
  search: WorkspaceSearch,
  setSearch: (patch: Partial<WorkspaceSearch>) => void,
) {
  const base = filings.findIndex((filing) => filing.accession === search.base);
  const compare = filings.findIndex((filing) => filing.accession === search.compare);
  // A stale half must never silently produce a different pair.
  const validPair = base >= 0 && compare >= 0;
  const selection: Selection = {
    base: validPair ? base : Math.max(0, filings.length - 2),
    compare: validPair ? compare : Math.max(0, filings.length - 1),
    mode: search.mode ?? 'words',
  };
  const update = (patch: Partial<Selection>) => {
    const next = { ...selection, ...patch };
    setSearch({ base: filings[next.base]?.accession, compare: filings[next.compare]?.accession, mode: next.mode });
  };
  return { selection, update };
}

/**
 * Item 4 (Purpose of Transaction) comparison across a campaign's filings, oldest first.
 * Defaults to the latest amendment against the filing before it.
 */
export function Item4DiffView({ filings, selection, update }: {
  filings: CampaignFiling[];
} & ReturnType<typeof diffSelection>): ReactElement {
  const steps = useMemo(() => filings.map((filing, index) => ({
    id: filing.accession,
    form: formatFormLabel(filing.formType, filing.amendmentNo),
    date: formatFiledDate(filing.filingDate),
    branch: AMENDMENT_BRANCH_LABEL[filing.classificationBranch],
    delta: index === 0 ? undefined : computeItem4Diff(filings[index - 1]!.item4Text, filing.item4Text, 'words').summary,
  })), [filings]);

  if (filings.length === 0) {
    return (
      <div className="diff-view" data-testid="item4-diff">
        <p className="diff-view__empty">No Item 4 purpose disclosure in this campaign.</p>
      </div>
    );
  }

  if (filings.length === 1) {
    const only = filings[0]!;
    return (
      <div className="diff-view" data-testid="item4-diff">
        <p className="diff-view__note">
          Only the {formatFormLabel(only.formType, only.amendmentNo)} filed {formatFiledDate(only.filingDate)} is on
          record, so there are no amendments to compare yet.
        </p>
        <div className="diff-view__text">
          {only.item4Text.trim() === '' ? <span className="subtle">This filing has no Item 4 text.</span> : only.item4Text}
        </div>
        <EdgarLink url={only.edgarUrl} label="View filing on SEC EDGAR ↗" />
      </div>
    );
  }

  const base = filings[selection.base] ?? filings[0]!;
  const compare = filings[selection.compare] ?? filings[filings.length - 1]!;
  const sameFiling = base.accession === compare.accession;
  const { changes, summary } = computeItem4Diff(base.item4Text, compare.item4Text, selection.mode);
  const unit = selection.mode === 'words' ? 'word' : 'line';
  const unchanged = summary.added === 0 && summary.removed === 0;

  return (
    <div className="diff-view" data-testid="item4-diff">
      <DiffTimeline
        steps={steps}
        selected={selection.compare === selection.base + 1 ? selection.compare : undefined}
        onSelect={(index) => update({ base: index - 1, compare: index })}
      />
      <div className="diff-view__controls">
        <label className="select-field">
          <span>Base filing</span>
          <select value={selection.base} onChange={(event) => update({ base: Number(event.target.value) })}>
            {filings.map((filing, index) => (
              <option key={filing.accession} value={index}>
                {filingOptionLabel(filing)}
              </option>
            ))}
          </select>
        </label>
        <span className="diff-view__arrow" aria-hidden="true">
          →
        </span>
        <label className="select-field">
          <span>Compare filing</span>
          <select value={selection.compare} onChange={(event) => update({ compare: Number(event.target.value) })}>
            {filings.map((filing, index) => (
              <option key={filing.accession} value={index}>
                {filingOptionLabel(filing)}
              </option>
            ))}
          </select>
        </label>
        <div className="filter-group" role="group" aria-label="Comparison detail">
          <button
            type="button"
            className="filter-pill"
            aria-pressed={selection.mode === 'words'}
            onClick={() => update({ mode: 'words' })}
          >
            Word diff
          </button>
          <button
            type="button"
            className="filter-pill"
            aria-pressed={selection.mode === 'lines'}
            onClick={() => update({ mode: 'lines' })}
          >
            Line diff
          </button>
        </div>
      </div>

      <div className="diff-view__meta">
        <div className="diff-view__filings">
          <span>
            Base: {formatFormLabel(base.formType, base.amendmentNo)}{' '}
            <EdgarLink url={base.edgarUrl} label="SEC EDGAR ↗" />
          </span>
          <span>
            Compare: {formatFormLabel(compare.formType, compare.amendmentNo)}{' '}
            <span className={`badge badge--branch badge--branch-${compare.classificationBranch}`}>
              {AMENDMENT_BRANCH_LABEL[compare.classificationBranch]}
            </span>{' '}
            <EdgarLink url={compare.edgarUrl} label="SEC EDGAR ↗" />
          </span>
        </div>
        <div className="diff-view__summary tabular" data-testid="diff-summary" aria-live="polite">
          {sameFiling ? (
            'Choose two different filings to compare.'
          ) : unchanged ? (
            'No text changes in Item 4'
          ) : (
            <>
              <span className="diff-count diff-count--added">+{plural(summary.added, unit)} added</span>
              <span className="diff-count diff-count--removed">−{plural(summary.removed, unit)} removed</span>
            </>
          )}
        </div>
      </div>

      <ul className="diff-legend" aria-label="Legend">
        <li>
          <ins className="diff-added">Added text</ins>
        </li>
        <li>
          <del className="diff-removed">Removed text</del>
        </li>
      </ul>

      <div
        className={`diff-view__text diff-view__text--${selection.mode}`}
        data-testid="diff-body"
        aria-label={`Item 4 changes from ${filingOptionLabel(base)} to ${filingOptionLabel(compare)}`}
      >
        {changes.map((change, index) =>
          change.added ? (
            <ins key={index} className="diff-added">
              {change.value}
            </ins>
          ) : change.removed ? (
            <del key={index} className="diff-removed">
              {change.value}
            </del>
          ) : (
            <span key={index}>{change.value}</span>
          ),
        )}
      </div>
    </div>
  );
}
