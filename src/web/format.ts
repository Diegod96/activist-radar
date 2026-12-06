import type { EvidenceStatus, Pillar } from '../shared/contracts.ts';

const numberFormat = new Intl.NumberFormat('en-US');
const dateTimeFormat = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short' });
const dateFormat = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'UTC' });

export function formatCount(value: number): string {
  return numberFormat.format(value);
}

export function formatDateTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : dateTimeFormat.format(date);
}

/** SEC filing dates are calendar dates; format them in UTC so they never shift a day. */
export function formatFiledDate(value: string): string {
  const date = new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00Z` : value);
  return Number.isNaN(date.getTime()) ? value : dateFormat.format(date);
}

export function shortReleaseId(releaseId: string): string {
  return releaseId.length > 14 ? `${releaseId.slice(0, 14)}…` : releaseId;
}

export const PILLAR_LABEL: Record<Pillar, string> = { '13d': '13D', form4: 'Form 4', '13f': '13F' };

export const STATUS_LABEL: Record<EvidenceStatus, string> = {
  verified: 'Verified',
  withheld: 'Withheld',
  pending_extraction: 'Pending review',
};
