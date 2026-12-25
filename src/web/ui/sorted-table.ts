import { createSortedRowModel, rowSortingFeature, sortFn_alphanumeric, sortFn_basic, tableFeatures } from '@tanstack/react-table';

export const features = tableFeatures({
  rowSortingFeature,
  sortedRowModel: createSortedRowModel(),
  sortFns: { alphanumeric: sortFn_alphanumeric, basic: sortFn_basic },
});

export const ARIA_SORT = { asc: 'ascending', desc: 'descending' } as const;
export const SORT_INDICATOR = { asc: '↑', desc: '↓' } as const;
