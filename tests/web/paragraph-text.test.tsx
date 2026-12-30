// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ParagraphText } from '../../src/web/ui/paragraph-text.tsx';

afterEach(cleanup);

describe('exhibit pipe tables', () => {
  it('draws a readable pipe table as a table', () => {
    render(<ParagraphText id="p" text={'| Metric | FY2024 |\n| --- | --- |\n| Margin | 19% |'} />);
    expect(screen.getByRole('table').textContent).toBe('MetricFY2024Margin19%');
  });

  it('keeps the text and says so when the table cannot be read', () => {
    render(<ParagraphText id="p" text={'| Metric | FY2024 |\n| --- | --- |\n| Margin |'} />);
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.getByText('Table layout was lost. Check the filing.')).toBeTruthy();
    expect(document.body.textContent).toContain('| Margin |');
  });

  it('leaves ordinary text alone', () => {
    render(<ParagraphText id="p" text="The board should act." />);
    expect(screen.queryByText('Table layout was lost. Check the filing.')).toBeNull();
  });
});
