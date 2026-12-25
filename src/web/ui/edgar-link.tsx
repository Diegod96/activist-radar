export function EdgarLink({ url, label = 'View on SEC EDGAR ↗' }: { url: string; label?: string }) {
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
