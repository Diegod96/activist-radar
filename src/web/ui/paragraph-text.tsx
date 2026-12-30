const SEPARATOR = /^\s*\|?(\s*:?-{3,}:?\s*\|)+\s*(:?-{3,}:?)?\s*$/;
const cells = (line: string) => line.trim().replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim());

/** Filing text, with an exhibit's pipe table shown as a table. The words and numbers are unchanged. */
export function ParagraphText({ id, text }: { id: string; text: string }) {
  const lines = text.split('\n');
  const separator = lines.findIndex((line) => line.includes('|') && SEPARATOR.test(line));
  let end = separator + 1;
  while (end < lines.length && lines[end]!.trim().startsWith('|')) end += 1;
  const head = separator > 0 ? cells(lines[separator - 1]!) : [];
  const body = lines.slice(separator + 1, end).map(cells);
  const readable = head.length > 1 && cells(lines[separator]!).length === head.length
    && body.length > 0 && body.every((row) => row.length === head.length);

  if (!readable) {
    return (
      <>
        <p id={id} className="paragraph__text">{text}</p>
        {/\|\s*:?-{3,}/.test(text) && <p className="subtle">Table layout was lost. Check the filing.</p>}
      </>
    );
  }
  const before = lines.slice(0, separator - 1).join('\n').trim();
  const after = lines.slice(end).join('\n').trim();
  return (
    <div id={id} className="paragraph__text">
      {before && <p>{before}</p>}
      <table className="paragraph-table">
        <thead>
          <tr>{head.map((cell, index) => <th key={index} scope="col">{cell}</th>)}</tr>
        </thead>
        <tbody>
          {body.map((row, index) => <tr key={index}>{row.map((cell, column) => <td key={column}>{cell}</td>)}</tr>)}
        </tbody>
      </table>
      {after && <p>{after}</p>}
    </div>
  );
}
