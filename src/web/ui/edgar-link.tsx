import { usePinnedRelease } from '../state.ts';

export function EdgarLink({ url, label = 'View on SEC EDGAR ↗' }: { url: string | null; label?: string }) {
  const { sourceMode } = usePinnedRelease();
  if (sourceMode === 'sample_fixtures' || url?.startsWith('urn:activist-radar:sample:')) return <span className="source-note">Sample evidence</span>;
  if (!url || !/^https:\/\/(?:www\.)?sec\.gov\/Archives\//i.test(url)) return <span className="source-note">Source unavailable</span>;
  if (sourceMode !== 'edgar_release') return <span className="source-note">Source unconfirmed</span>;
  return (
    <a
      className="edgar-link"
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(event) => event.stopPropagation()}
    >
      {label}
    </a>
  );
}
