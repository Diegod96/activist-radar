// @vitest-environment jsdom
import { useState } from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DetailPanel } from '../../src/web/detail-panel.tsx';
import { SnapshotSourceContext } from '../../src/web/state.ts';

function Fixture() {
  const [open, setOpen] = useState(false);
  return (
    <SnapshotSourceContext.Provider value="Sample data">
      <button type="button" onClick={() => setOpen(true)}>Open filing</button>
      <p data-testid="list-context">Filtered filing list</p>
      {open && (
        <DetailPanel label="Filing detail" closeLabel="Close filing detail" testId="evidence-drawer" contentClassName="drawer" onClose={() => setOpen(false)}>
          <h2>Acme Corp</h2>
          <a href="https://www.sec.gov/">SEC EDGAR</a>
        </DetailPanel>
      )}
    </SnapshotSourceContext.Provider>
  );
}

beforeEach(() => {
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('shared detail sheet', () => {
  it('opens a modal with focus inside, contains Tab, and restores focus and scroll lock on Escape', () => {
    render(<Fixture />);
    const trigger = screen.getByRole('button', { name: 'Open filing' });
    trigger.focus();
    fireEvent.click(trigger);

    const dialog = screen.getByTestId('evidence-drawer') as HTMLDialogElement;
    expect(dialog.getAttribute('open')).not.toBeNull();
    expect(document.body.style.overflow).toBe('hidden');
    const close = within(dialog).getByRole('button', { name: 'Close filing detail' });
    expect(document.activeElement).toBe(close);
    expect(dialog.textContent).toContain('Source: Sample data');
    expect(dialog.textContent).toContain('simulated filings');

    fireEvent.keyDown(close, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(within(dialog).getByRole('link', { name: 'SEC EDGAR' }));
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.queryByTestId('evidence-drawer')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(document.body.style.overflow).toBe('');
    expect(screen.getByTestId('list-context').textContent).toBe('Filtered filing list');
  });

  it('closes from the backdrop and always offers a close control while content is pending', () => {
    render(<Fixture />);
    fireEvent.click(screen.getByRole('button', { name: 'Open filing' }));
    const dialog = screen.getByTestId('evidence-drawer');
    expect(within(dialog).getByRole('button', { name: 'Close filing detail' })).toBeTruthy();
    fireEvent.click(dialog);
    expect(screen.queryByTestId('evidence-drawer')).toBeNull();
    expect(screen.getByTestId('list-context')).toBeTruthy();
  });

  it('handles the native cancel event and restores the original overflow value', () => {
    document.body.style.overflow = 'auto';
    render(<Fixture />);
    const trigger = screen.getByRole('button', { name: 'Open filing' });
    trigger.focus();
    fireEvent.click(trigger);
    fireEvent(screen.getByTestId('evidence-drawer'), new Event('cancel', { bubbles: false, cancelable: true }));
    expect(screen.queryByTestId('evidence-drawer')).toBeNull();
    expect(document.body.style.overflow).toBe('auto');
    expect(document.activeElement).toBe(trigger);
    document.body.style.overflow = '';
  });

  it('restores the page scroll position if the route changes it while detail is open', () => {
    vi.spyOn(window, 'scrollY', 'get').mockReturnValueOnce(420).mockReturnValue(0);
    render(<Fixture />);
    fireEvent.click(screen.getByRole('button', { name: 'Open filing' }));
    fireEvent.click(within(screen.getByTestId('evidence-drawer')).getByRole('button', { name: 'Close filing detail' }));
    expect(window.scrollTo).toHaveBeenCalledWith(0, 420);
  });
});
