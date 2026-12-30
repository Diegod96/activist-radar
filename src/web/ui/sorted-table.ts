import { createSortedRowModel, rowSortingFeature, sortFn_alphanumeric, sortFn_basic, tableFeatures, type SortingState } from '@tanstack/react-table';
import type { SortColumn, WorkspaceSearch } from '../state.ts';

export const features = tableFeatures({
  rowSortingFeature,
  sortedRowModel: createSortedRowModel(),
  sortFns: { alphanumeric: sortFn_alphanumeric, basic: sortFn_basic },
});

export const ARIA_SORT = { asc: 'ascending', desc: 'descending' } as const;
export const SORT_INDICATOR = { asc: '↑', desc: '↓' } as const;

/** The order named in the address, if this table has that column; otherwise its own. */
export function sortingFromSearch({ sort, dir }: WorkspaceSearch, columns: readonly string[], fallback: SortingState): SortingState {
  return sort && columns.includes(sort) ? [{ id: sort, desc: dir !== 'asc' }] : fallback;
}

/** The default order stays out of the address. */
export function sortingToSearch([next]: SortingState, [fallback]: SortingState): Pick<WorkspaceSearch, 'sort' | 'dir'> {
  return !next || (next.id === fallback!.id && next.desc === fallback!.desc)
    ? { sort: undefined, dir: undefined }
    : { sort: next.id as SortColumn, dir: next.desc ? 'desc' : 'asc' };
}
