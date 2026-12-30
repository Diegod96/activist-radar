import { defaultParseSearch, useNavigate, useRouter } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { validateWorkspaceSearch, type WorkspaceSearch } from './state.ts';

const SEARCH_DEBOUNCE_MS = 250;

/**
 * The one way the views change their address. It adds a history step, so Back undoes it. Pass `replace`
 * for typing, for changes inside an open panel and for changes the app makes by itself.
 */
export function useSetSearch() {
  const navigate = useNavigate();
  return (patch: Partial<WorkspaceSearch>, { replace = false }: { replace?: boolean } = {}) =>
    void navigate({
      to: '.',
      search: (prev: WorkspaceSearch) => {
        // Panel state belongs to one campaign.
        if ('campaign' in patch && patch.campaign !== prev.campaign) {
          const { tab, citation, base, compare, mode, ...rest } = prev;
          return { ...rest, ...patch };
        }
        return { ...prev, ...patch };
      },
      replace,
      resetScroll: false,
    });
}

/** The search box: a local draft that reaches the address after a pause in typing. */
export function useSearchDraft(q: string | undefined, setSearch: ReturnType<typeof useSetSearch>) {
  const router = useRouter();
  const { history } = router;
  const [draft, setDraft] = useState(q ?? '');
  const written = useRef(q);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  /** The write that is still waiting, and the page it is for. */
  const waiting = useRef<{ pathname: string; write: () => void }>(undefined);

  const cancel = () => {
    clearTimeout(timer.current);
    waiting.current = undefined;
  };
  const show = (value: string | undefined) => {
    cancel();
    written.current = value;
    setDraft(value ?? '');
  };
  // Back and Forward win over a write that is still waiting.
  useEffect(() => history.subscribe(({ location, action }) => {
    if (action.type !== 'PUSH' && action.type !== 'REPLACE') show(validateWorkspaceSearch(defaultParseSearch(location.search)).q);
  }), [history]);
  // A shared link or another control changed the address.
  useEffect(() => {
    if (q !== written.current) show(q);
  }, [q]);
  useEffect(() => () => {
    // On the same page, the view closed because its snapshot did. The closed card reads the search from the address.
    if (waiting.current?.pathname === router.latestLocation.pathname) waiting.current.write();
    cancel();
  }, [router]);

  const type = (value: string) => {
    cancel();
    setDraft(value);
    const write = () => {
      cancel();
      written.current = value.trim() === '' ? undefined : value;
      setSearch({ q: written.current }, { replace: true });
    };
    waiting.current = { pathname: router.latestLocation.pathname, write };
    timer.current = setTimeout(write, SEARCH_DEBOUNCE_MS);
  };
  return { draft, type, clear: () => show(undefined) };
}
