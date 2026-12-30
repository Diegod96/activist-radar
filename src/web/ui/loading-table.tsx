/**
 * The table's real headings over blank rows, so nothing moves when the data arrives. The rows are not
 * table rows: an answer that has not arrived must not look like results.
 */
export function LoadingTable({ label, columns }: { label: string; columns: string[] }) {
  return (
    <div className="table-frame loading-table" role="status" aria-busy="true">
      <span className="visually-hidden">{label}</span>
      <table className="evidence-table" aria-hidden="true">
        <thead>
          <tr>{columns.map((column) => <th key={column}>{column}</th>)}</tr>
        </thead>
      </table>
      {Array.from({ length: 6 }, (_, row) => <div key={row} className="loading-table__row" aria-hidden="true" />)}
    </div>
  );
}
