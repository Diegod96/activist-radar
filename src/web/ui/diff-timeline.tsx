import { formatCount } from '../format.ts';

interface FilingStep {
  id: string;
  form: string;
  date: string;
  branch: string;
  delta?: { added: number; removed: number };
}

export function DiffTimeline({ steps, selected, onSelect }: {
  steps: FilingStep[];
  selected: number | undefined;
  onSelect: (index: number) => void;
}) {
  return (
    <section className="diff-timeline" aria-label="Item 4 filing timeline">
      <h3>Item 4 changes by filing</h3>
      <p className="subtle">Select an amendment to compare it with the previous filing. Counts are in words.</p>
      <ol>
        {steps.map(({ id, form, date, branch, delta }, index) => {
          const content = (
            <>
              <strong>{form}</strong>
              <span>{date}</span>
              <span className="subtle">{branch}</span>
              {delta ? <b>+{formatCount(delta.added)} / −{formatCount(delta.removed)}</b> : <b>Baseline</b>}
            </>
          );
          return (
            <li key={id}>
              {delta ? (
                <button type="button" aria-pressed={selected === index} onClick={() => onSelect(index)}>{content}</button>
              ) : <div>{content}</div>}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
