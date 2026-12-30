import { useContext, useEffect, useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { SnapshotPrompt } from './snapshot.tsx';
import { SnapshotSourceContext } from './state.ts';
import './detail-panel.css';

type DetailPanelProps = {
  label: string;
  /** Who the panel is about, for the browser tab. */
  subject?: string;
  closeLabel: string;
  testId: string;
  contentClassName: string;
  onClose: () => void;
  children: ReactNode;
  wide?: boolean;
};

/** A single, page-independent surface for filing and audit detail. */
export function DetailPanel({ label, subject, closeLabel, testId, contentClassName, onClose, children, wide = false }: DetailPanelProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const sourceLabel = useContext(SnapshotSourceContext);

  useEffect(() => {
    if (!subject) return;
    const pageTitle = document.title;
    document.title = `${subject} ${label}, ActivistRadar`;
    return () => { document.title = pageTitle; };
  }, [label, subject]);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // Tour links disappear when the disclosure closes. Restore its visible trigger instead.
    const disclosure = trigger?.closest('details');
    const selected = document.querySelector<HTMLElement>('.workspace [aria-selected="true"][tabindex], .manager-card__name[aria-pressed="true"]');
    const priorOverflow = document.body.style.overflow;
    const priorScrollX = window.scrollX;
    const priorScrollY = window.scrollY;

    document.body.style.overflow = 'hidden';
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', ''); // jsdom does not implement the native dialog top layer.
    closeRef.current?.focus();

    return () => {
      if (typeof dialog.close === 'function' && dialog.open) dialog.close();
      else dialog.removeAttribute('open');
      document.body.style.overflow = priorOverflow;
      if (window.scrollX !== priorScrollX || window.scrollY !== priorScrollY) {
        window.scrollTo(priorScrollX, priorScrollY);
      }
      const priorFocus = disclosure && !disclosure.open ? disclosure.querySelector('summary') : trigger;
      if (priorFocus?.isConnected && priorFocus !== document.body && priorFocus.id !== 'main') {
        priorFocus.focus({ preventScroll: true });
      } else if (selected?.isConnected) {
        // A deep link or pivot return has no live opener. Reveal the row we're focusing.
        selected.focus();
      }
    };
  }, []);

  const handleKeyDown = (event: KeyboardEvent<HTMLDialogElement>) => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (event.key === 'Escape' && typeof dialog.showModal !== 'function') {
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key !== 'Tab') return;
    const candidates = Array.from(
      dialog.querySelectorAll<HTMLElement>('a[href], summary, button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'),
    ).filter((element) => element.tabIndex >= 0 && !element.closest('[hidden]') && element.getAttribute('aria-hidden') !== 'true');
    if (!candidates.length) return;
    const first = candidates[0]!;
    const last = candidates[candidates.length - 1]!;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  return createPortal(
    <dialog
      ref={dialogRef}
      className={`detail-sheet${wide ? ' detail-sheet--wide' : ''}`}
      aria-label={label}
      data-testid={testId}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onKeyDown={handleKeyDown}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="detail-sheet__topbar">
        <span className="detail-sheet__label">{label}</span>
        <button ref={closeRef} type="button" className="detail-sheet__close" aria-label={closeLabel} onClick={onClose}>
          <span aria-hidden="true">×</span>
        </button>
      </div>
      <div className="detail-sheet__source">
        Source: {sourceLabel}
        {sourceLabel === 'Sample data' && <span>. Includes simulated filings and thesis summaries</span>}
      </div>
      <div className="detail-sheet__scroll">
        <div className={`detail-sheet__content ${contentClassName}`}>{children}</div>
      </div>
      <SnapshotPrompt />
    </dialog>,
    document.body,
  );
}

export function DrawerMessage({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="cluster-drawer__message" role="status">
      <div className="cluster-drawer__message-head">
        <h2>{title}</h2>
      </div>
      {children}
    </div>
  );
}
