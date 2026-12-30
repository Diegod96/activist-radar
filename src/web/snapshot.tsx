import { skipToken, useQuery, useQueryClient, type Query, type QueryClient, type QueryKey } from '@tanstack/react-query';
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactElement, type RefObject } from 'react';
import { fetchRelease, fetchStatus, isSequence, type ReleaseResult, type StatusResult } from './api/client.ts';
import { NO_FILINGS, SERVER_ERROR } from './filters.tsx';
import { PinnedReleaseContext, usePinnedRelease, type LatestSnapshot, type WorkspaceSearch } from './state.ts';

const POLL_MS = 30_000;
/** Hints arrive by push while connected, so polling only has to recover the ones that were lost. */
const CONNECTED_POLL_MS = 300_000;
/** Hints the server did not confirm that may each start a check within one POLL_MS. More of them share the next one. */
const MAX_UNCONFIRMED_HINTS = 2;
/** Longest wait for one answer from a snapshot. */
const DATA_TIMEOUT_MS = 30_000;

/**
 * Push source for "a newer snapshot may exist". Hints are untrusted: one only starts a check with the
 * server, so it can repeat, arrive out of order or be wrong. Without a source the page polls every 30 seconds.
 */
export interface SnapshotHintSource {
  subscribe(listener: { onHint(servedSequence: number): void; onConnected(connected: boolean): void }): () => void;
}

// ---------------------------------------------------------------------------
// Queries that belong to one snapshot
// ---------------------------------------------------------------------------

type SnapshotResult =
  | { kind: 'ok'; envelope: { releaseId: string } }
  | { kind: 'not_found' | 'no_release' }
  | { kind: 'evicted'; conflict: { requestedReleaseId: string } };

const lastMark = (client: QueryClient) => client.getQueryData<Mark>(MARK_KEY);

/** Query options for data read from one snapshot, or from the current one without an ID. An answer from any other snapshot is an error. */
export function snapshotQuery<T extends SnapshotResult>(
  releaseId: string | undefined,
  queryKey: QueryKey,
  fetch: (signal: AbortSignal) => Promise<T>,
) {
  return {
    queryKey,
    queryFn: async ({ signal, client }: { signal: AbortSignal; client: QueryClient }): Promise<T> => {
      for (;;) {
        const asked = lastMark(client)?.servedSequence;
        const result = await fetch(AbortSignal.any([signal, AbortSignal.timeout(DATA_TIMEOUT_MS)]));
        if (result.kind !== 'ok') return result;
        if (releaseId !== undefined && result.envelope.releaseId !== releaseId) throw new Error('The server answered from a different snapshot.');
        const mark = lastMark(client);
        // A first answer that a later sequence has overtaken. Asking again saves a first visitor from a closed card.
        if (releaseId === undefined && asked !== mark?.servedSequence && result.envelope.releaseId !== mark?.releaseId) continue;
        return result;
      }
    },
  };
}

/** Filter results stay until the new ones are in, but only those of the snapshot on screen. */
const keepRowsOf = <T extends { kind: string; envelope?: { releaseId: string } }>(shown: string | undefined) =>
  (previous: T | undefined): T | undefined => (previous?.envelope && previous.envelope.releaseId === shown ? previous : undefined);

/**
 * The list of one view, from the snapshot on screen. The first answer of a tab names that snapshot, and counts as no
 * answer until then, so its rows show in the next render, under the same rule as all others: see `closed`.
 */
export function useSnapshotList<T extends SnapshotResult>(query: (releaseId: string | undefined) => ReturnType<typeof snapshotQuery<T>>) {
  const queryClient = useQueryClient();
  const { latest: { shown }, setCapturedReleaseId, withheld } = usePinnedRelease();
  const list = useQuery<T>({
    ...query(shown),
    // The status check says when there is something to read again.
    enabled: !withheld,
    placeholderData: keepRowsOf(shown),
    // For when the status check failed, so only this answer says that nothing is published.
    refetchInterval: ({ state }) => (state.data?.kind === 'no_release' ? POLL_MS : false),
  });
  const result: SnapshotResult | undefined = list.data;
  const first = shown === undefined && result?.kind === 'ok' ? result.envelope.releaseId : undefined;
  useLayoutEffect(() => {
    if (!first) return;
    // Pin the first snapshot we read so later filters and drill-downs stay consistent.
    queryClient.setQueryData(query(first).queryKey, list.data);
    setCapturedReleaseId(first);
  }, [first]);
  const { isPlaceholderData, isFetching, isError, refetch } = list;
  return { result: first ? undefined : list.data, isPending: list.isPending || first !== undefined, isPlaceholderData, isFetching, isError, refetch };
}

/** The browser can bring back a page it saved, rows and all, after its snapshot was withdrawn. Show nothing until it has loaded again. */
export function reloadSavedPage() {
  window.addEventListener('pagehide', (event) => {
    // Not `visibility`: an open dialog stays visible inside a hidden page.
    if (event.persisted) document.documentElement.style.display = 'none';
  });
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) location.reload();
  });
}

/** Everything in the cache except the status checks below was read from a snapshot. */
const isSnapshotQuery = (query: Query) => query.queryKey[0] !== CURRENT_KEY[0];

type Read = <T extends SnapshotResult>(query: ReturnType<typeof snapshotQuery<T>>) => Promise<Extract<T, { kind: 'ok' | 'not_found' }>>;

/**
 * Reads everything one view shows for `search` from `releaseId`, with the same queries the view uses.
 * Returns the search without the selections that snapshot no longer has, or `search` itself if it has them all.
 * `latestQuarter` is the latest 13F quarter the reader has seen, if any.
 */
export type ViewLoader = (search: WorkspaceSearch, releaseId: string, read: Read, latestQuarter?: string) => Promise<WorkspaceSearch>;

// ---------------------------------------------------------------------------
// Verified current release
// ---------------------------------------------------------------------------

const CURRENT_KEY = ['release', 'current'];
const pinnedKey = (releaseId: string | undefined) => ['release', 'pinned', releaseId];
/**
 * The highest sequence in any answer so far, also one whose request was given up since. `releaseId` is the release
 * served at it, or null until a status has named it. There is no mark on the unprotected path. It is kept in the cache
 * so that no reset, reload or unmount forgets it.
 */
interface Mark { servedSequence: number; releaseId: string | null }
const MARK_KEY = ['release', 'mark'];

/** Rejects an answer from before the mark, or that names another release for the same sequence. Otherwise moves the mark. */
function observe(queryClient: QueryClient, servedSequence: number | null, releaseId: string | null) {
  const mark = lastMark(queryClient);
  const same = mark?.servedSequence === servedSequence;
  if (mark && (servedSequence === null || servedSequence < mark.servedSequence
    || (same && releaseId !== null && mark.releaseId !== null && releaseId !== mark.releaseId))) {
    throw new Error('The snapshot status is out of date.');
  }
  if (servedSequence === null) return;
  queryClient.setQueryDefaults(MARK_KEY, { gcTime: Infinity });
  queryClient.setQueryData<Mark>(MARK_KEY, { servedSequence, releaseId: releaseId ?? (same ? mark!.releaseId : null) });
}

/** Releases that may not be read, with the sequence known then. Apart from the lookups, where an older answer can come in later. */
type Denied = Record<string, { servedSequence: number } | undefined>;
// Without sharing, every denial is an object of its own, so an answer can tell whether its question is from before one.
const DENIED = { queryKey: ['release', 'denied'], queryFn: skipToken, gcTime: Infinity, structuralSharing: false } as const;
const lastDenied = (client: QueryClient) => client.getQueryData<Denied>(DENIED.queryKey);
const setDenied = (client: QueryClient, releaseId: string, denial: Denied[string]) =>
  client.setQueryData<Denied>(DENIED.queryKey, { ...lastDenied(client), [releaseId]: denial });

/** Notes what the server says about one release. Only the answer to a later question, at a later sequence, lifts a denial. */
function note(client: QueryClient, releaseId: string, answer: ReleaseResult, asked: Denied | undefined, servedSequence = -1) {
  const denial = lastDenied(client)?.[releaseId];
  if (answer.kind === 'not_found') setDenied(client, releaseId, { servedSequence: Math.max(servedSequence, denial?.servedSequence ?? -1) });
  else if (denial && denial === asked?.[releaseId] && answer.kind === 'ok' && (answer.release.servedSequence ?? Infinity) > denial.servedSequence) {
    setDenied(client, releaseId, undefined);
  }
  // Nothing more is kept about a snapshot the tab has left.
  if (client.getQueryState(pinnedKey(releaseId))) client.setQueryData(pinnedKey(releaseId), answer);
}

/** Offline checks fail at once instead of waiting, so Load latest never hangs or trusts an old answer. */
const REVALIDATE = { networkMode: 'always', refetchOnWindowFocus: 'always', refetchOnReconnect: 'always' } as const;

/** Why the views had to close: an answer for the snapshot on screen, and the denial it left. */
interface Closure {
  kind: 'evicted' | 'no_release';
  releaseId: string;
  denial: Denied[string];
}

/**
 * Compares the snapshot on screen with the one the server serves. It never changes the snapshot itself:
 * only a load, which the user starts, calls `swap`.
 */
export function useSnapshot(
  shown: string | undefined,
  hints: SnapshotHintSource | null,
  /** The view on screen, or behind the closed card. A load starts over when it changes. */
  view: {
    key: string;
    load: (releaseId: string, read: Read) => Promise<WorkspaceSearch>;
    /**
     * Returns false when the load has to start over, such as when the user has already moved to another view. Otherwise
     * it calls `keep`, which puts the loaded answers in the cache, in the render that shows them. If that render never
     * comes, nothing is kept. `keep` returns false, and keeps nothing, once the answers may be out of date.
     */
    swap: (releaseId: string, search: WorkspaceSearch, keep: () => boolean) => boolean;
  },
) {
  const queryClient = useQueryClient();
  const [connected, setConnected] = useState(false);
  const [closure, setClosure] = useState<Closure | null>(null);
  /** The sequence each release was first shown at, or last loaded at. The same release can be served again later. */
  const [seen, setSeen] = useState<Record<string, number>>({});
  const [dismissed, setDismissed] = useState<number | string>();
  /** The load the user asked for: the snapshot it leaves and the button that was pressed. */
  const [load, setLoad] = useState<{ from: string | undefined; trigger: Element | null } | null>(null);
  const loading = load !== null && load.from === shown;
  const [loadFailed, setLoadFailed] = useState(false);
  const [reloads, setReloads] = useState(0);

  // Triggers that arrive during a check share it.
  const check = useCallback(
    () => queryClient.refetchQueries({ queryKey: ['release'], type: 'active' }, { cancelRefetch: false }),
    [queryClient],
  );

  const pollInterval = ({ state }: { state: { status: string; data?: { kind: string } } }) =>
    connected && closure?.kind !== 'no_release' && state.status === 'success' && state.data?.kind === 'ok'
      && queryClient.getQueryState(CURRENT_KEY)?.status === 'success' ? CONNECTED_POLL_MS : POLL_MS;
  const current = useQuery({
    queryKey: CURRENT_KEY,
    queryFn: async ({ signal }) => {
      const ask = async () => {
        const asked = lastDenied(queryClient);
        const answer = await fetchStatus(shown, signal);
        if (answer.kind !== 'ok') return answer;
        const { release, about } = answer;
        const noteAbout = () => about && note(queryClient, about.releaseId, about.answer, asked, release.servedSequence ?? undefined);
        // A refusal holds even if the other half turns out to be out of date.
        const refused = about?.answer.kind === 'not_found';
        if (refused) noteAbout();
        // Read last, so never the lower one. If it is higher, the release served at it has not been named yet.
        const highest = about?.answer.kind === 'ok' ? about.answer.release.servedSequence : release.servedSequence;
        observe(queryClient, highest, highest === release.servedSequence ? release.releaseId : null);
        // In the same step as the mark, so that no render sees it without them.
        note(queryClient, release.releaseId, { kind: 'ok', release }, asked);
        if (!refused) noteAbout();
        // Something is published, so a 503 from before the question no longer says otherwise. Its denial stays until someone answers for the snapshot.
        setClosure((value) => (value?.kind === 'no_release' && value.denial === asked?.[value.releaseId] ? null : value));
        return queryClient.setQueryData<StatusResult>(CURRENT_KEY, answer)!;
      };
      const before = lastMark(queryClient);
      return ask().catch((error) => {
        // Overtaken by a later answer while it was open, so only a new request can name the current release.
        if (signal.aborted || lastMark(queryClient) === before) throw error;
        return ask();
      });
    },
    refetchInterval: pollInterval,
    ...REVALIDATE,
  });
  // Not `useQuery`, which tells the page a moment later: rows could be drawn in between.
  const mark = useSyncExternalStore(
    useCallback((onChange) => queryClient.getQueryCache().subscribe(({ query }) => { if (query.queryKey[1] === MARK_KEY[1]) onChange(); }), [queryClient]),
    () => lastMark(queryClient),
  ) ?? null;
  const denial = useQuery<Denied>(DENIED).data?.[shown!];
  const answered = current.data?.kind === 'ok' ? current.data.release : undefined;
  // Another answer has shown a later sequence since, so this one no longer says what is current.
  const outdated = answered !== undefined && answered.servedSequence !== (mark?.servedSequence ?? null);
  const release = outdated ? undefined : answered;
  const watermark = release?.servedSequence ?? null;
  const differs = shown !== undefined && release?.releaseId !== shown;
  // One request says it all, unless the server does not answer both questions or the tab has moved to another snapshot since.
  // A failed check keeps the last good answer, which may name a snapshot that has been denied since.
  const told = current.isSuccess && current.data.about?.releaseId === shown;
  const checkPinned = differs ? !told : shown !== undefined && mark !== null && current.isError;
  const pinned = useQuery({
    queryKey: pinnedKey(shown),
    queryFn: async ({ signal }) => {
      const asked = lastDenied(queryClient);
      const sequence = lastMark(queryClient)?.servedSequence;
      const answer = await fetchRelease(shown!, signal);
      if (answer.kind === 'ok') observe(queryClient, answer.release.servedSequence, null);
      if (answer.kind !== 'no_release') note(queryClient, shown!, answer, asked, sequence);
      return answer;
    },
    enabled: checkPinned,
    refetchInterval: pollInterval,
    ...REVALIDATE,
    staleTime: 0,
    gcTime: 0,
  });

  useEffect(() => {
    if (outdated) void queryClient.refetchQueries({ queryKey: CURRENT_KEY }, { cancelRefetch: false });
  }, [outdated, mark?.servedSequence, queryClient]);
  const pinnedSequence = pinned.data?.kind === 'ok' ? pinned.data.release.servedSequence : null;
  // Wait for the shown snapshot's own metadata: a newer sequence there means `release` is the one out of date.
  const settled = !differs || !pinned.isPending;
  // The sequence at which the shown snapshot was first compared with the current one. It becomes the latest again
  // only at a later one. Without a status, its own sequence has to do.
  const compared = watermark === null ? differs ? pinnedSequence : null : settled ? watermark : null;
  useEffect(() => {
    if (shown === undefined || compared === null) return;
    setSeen((value) => (value[shown] === undefined ? { ...value, [shown]: compared } : value));
  }, [shown, compared]);

  useEffect(() => {
    // The library listens for tab visibility only, not for moving between windows.
    const onFocus = () => void check();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [check]);

  useEffect(() => {
    if (!hints) return;
    // A sequence that only a lookup has shown still needs a status to name its release.
    const behind = (sequence: number) => {
      const known = lastMark(queryClient);
      return !known || sequence > known.servedSequence || (sequence === known.servedSequence && known.releaseId === null);
    };
    const unconfirmed = new Set<number>();
    let waiting = -1;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onHint = async (sequence: number) => {
      if (!isSequence(sequence) || !behind(sequence)) return;
      if (unconfirmed.has(sequence) || unconfirmed.size >= MAX_UNCONFIRMED_HINTS) {
        waiting = Math.max(waiting, sequence);
        return;
      }
      unconfirmed.add(sequence);
      timer ??= setTimeout(() => {
        const next = waiting;
        timer = undefined;
        waiting = -1;
        unconfirmed.clear();
        void onHint(next);
      }, POLL_MS);
      const joined = queryClient.isFetching({ queryKey: CURRENT_KEY }) > 0;
      await check();
      // A check that was already running may have been answered before this hint's release was served.
      if (joined && behind(sequence)) await check();
      if (!behind(sequence)) unconfirmed.delete(sequence);
    };
    const unsubscribe = hints.subscribe({
      onConnected: (next) => {
        setConnected(next);
        void check();
      },
      onHint: (sequence) => void onHint(sequence),
    });
    return () => {
      unsubscribe();
      clearTimeout(timer);
      setConnected(false);
    };
  }, [hints, queryClient, check]);

  // --- Closing views -----------------------------------------------------------
  /** Closes the snapshot on screen after an answer that says it may not be read. */
  const close = (kind: Closure['kind']) => {
    if (shown === undefined) return;
    // A denial like any other, so that no answer to an older question opens the views again. After a 503 the same sequence will do.
    const known = kind === 'evicted' ? lastMark(queryClient)?.servedSequence : undefined;
    const denial = { servedSequence: Math.max(known ?? -1, lastDenied(queryClient)?.[shown]?.servedSequence ?? -1) };
    setDenied(queryClient, shown, denial);
    setClosure({ kind, releaseId: shown, denial });
    // Not after a 503: the next poll reopens the views, so a server that disagrees with itself can't cause a tight loop.
    if (kind === 'evicted') void check();
  };
  const onAnswer = useRef<(result: SnapshotResult) => void>(undefined);
  onAnswer.current = (result) => {
    if (result.kind === 'no_release' || (result.kind === 'evicted' && result.conflict.requestedReleaseId === shown)) close(result.kind);
  };
  useEffect(() => queryClient.getQueryCache().subscribe((event) => {
    // Only the views on screen count, not a request they have left behind.
    if (event.type !== 'updated' || event.action.type !== 'success' || !isSnapshotQuery(event.query) || !event.query.isActive()) return;
    onAnswer.current?.(event.query.state.data as SnapshotResult);
  }), [queryClient]);

  // Only a status without a sequence shows that a server is not protected. Until one arrives, treat it as protected.
  const unprotected = release !== undefined && mark === null;
  const blocked = closure !== null && closure.releaseId === shown ? closure : null;
  // The one rule for rows, drawers and all: they show only while the snapshot is the current one, or confirmed as readable,
  // at the highest sequence the tab knows. A server that can't be reached moves no sequence, so then the tab stays as it is.
  const readable = mark === null || mark.releaseId === shown || pinnedSequence === mark.servedSequence;
  let closed: Closure['kind'] | 'checking' | null = null;
  if (shown !== undefined) {
    if (current.data?.kind === 'no_release' || (checkPinned && pinned.data?.kind === 'no_release')
      || (blocked?.kind === 'no_release' && denial === blocked.denial)) {
      closed = 'no_release';
    } else if (!unprotected) {
      // A protected server gives the same answer for a denied snapshot and a replaced one, so neither may stay on
      // screen. The snapshot opens again only once it is readable at a later sequence.
      if (denial) closed = 'evicted';
      else if (!readable) closed = 'checking';
    }
  }
  useEffect(() => {
    // Also when the lookup runs already, or the status has answered both questions before.
    if (closed === 'checking') void pinned.refetch({ cancelRefetch: false });
  }, [closed, mark?.servedSequence]);
  useEffect(() => {
    // The cache holds rows of the snapshot on screen and nothing else: Back can name another one, which a server without
    // sequences may have dropped since. What counts is the answer, because the first request does not name a snapshot in its key.
    const onScreen = closed && closed !== 'checking' ? undefined : shown;
    queryClient.removeQueries({
      predicate: (query) => {
        if (!isSnapshotQuery(query)) return false;
        const answer = query.state.data as SnapshotResult | undefined;
        return answer?.kind === 'ok' ? answer.envelope.releaseId !== onScreen : !query.isActive();
      },
    });
  }, [closed, shown, queryClient]);
  useEffect(() => {
    // The reader is back at a snapshot that was refused before. That may have passed since.
    if (shown !== undefined && lastDenied(queryClient)?.[shown]) void check();
  }, [shown, queryClient, check]);
  useEffect(() => {
    // Forget a closure that has ended, or that was for a snapshot the user has left. Without sequences an
    // evicted snapshot never closes, and the view shows its own notice.
    const ended = (value: Closure) => value.releaseId !== shown || (!closed && (value.kind === 'no_release' || !unprotected));
    setClosure((value) => (value && ended(value) ? null : value));
  }, [closed, shown, unprotected]);

  // --- Load latest -------------------------------------------------------------
  /** A new request every time: a check that is already running may have been answered too early. */
  const verify = async () => {
    await queryClient.refetchQueries({ queryKey: CURRENT_KEY, exact: true }, { throwOnError: true });
    const data = queryClient.getQueryData<StatusResult>(CURRENT_KEY);
    return data?.kind === 'ok' ? data.release : null;
  };

  /**
   * Reads the latest snapshot's version of the view without touching the screen or the cache.
   * Returns null when the release and its data can't both be confirmed.
   */
  const stage = async (signal: AbortSignal) => {
    let target = await verify();
    // The second attempt is for a release published while the first one loaded.
    for (let attempt = 0; target && attempt < 2; attempt += 1) {
      const answers: [QueryKey, SnapshotResult][] = [];
      const requests = new AbortController();
      const reading = AbortSignal.any([signal, requests.signal]);
      const search = await view.load(target.releaseId, async (query) => {
        const result = await query.queryFn({ signal: reading, client: queryClient });
        reading.throwIfAborted();
        onAnswer.current?.(result);
        if (result.kind !== 'ok' && result.kind !== 'not_found') throw new Error('The latest snapshot could not be read.');
        answers.push([query.queryKey, result]);
        return result as Extract<typeof result, { kind: 'ok' | 'not_found' }>;
      }).catch(() => {
        requests.abort();
        return null;
      });
      signal.throwIfAborted();
      const denied = lastDenied(queryClient)?.[target.releaseId];
      const confirmed = await verify();
      if (confirmed?.releaseId === target.releaseId && confirmed.servedSequence === target.servedSequence) {
        return search && { ...confirmed, search, answers, denied };
      }
      target = confirmed;
    }
    return null;
  };

  useEffect(() => {
    // Leaving the snapshot ends the load. Coming back must not resume it.
    if (!loading) return setLoad(null);
    const controller = new AbortController();
    const { signal } = controller;
    let finished = false;
    void stage(signal).catch(() => null).then((ready) => {
      if (signal.aborted) return;
      finished = true;
      if (!ready) {
        setLoad(null);
        setLoadFailed(true);
        // The browser drops focus from the pressed button while it is disabled.
        if (document.activeElement === document.body) moveFocus();
        return;
      }
      const { releaseId, servedSequence } = ready;
      const keep = () => {
        // The snapshot was confirmed at this sequence. It may have been withdrawn at a later one.
        if ((lastMark(queryClient)?.servedSequence ?? null) !== servedSequence) return false;
        const denied = lastDenied(queryClient)?.[releaseId];
        if (denied && denied !== ready.denied) return false;
        // The server has named it as the current one since, twice.
        if (denied) setDenied(queryClient, releaseId, undefined);
        for (const [queryKey, answer] of ready.answers.splice(0)) {
          // A request from before the load must not answer after it.
          void queryClient.cancelQueries({ queryKey, exact: true });
          queryClient.setQueryData(queryKey, answer);
        }
        return true;
      };
      // The snapshot on screen is loaded again, so its rows count at once.
      if (releaseId === shown) keep();
      // The user has moved to another view, or a later sequence came in. Start over.
      if (!view.swap(releaseId, ready.search, keep)) return setLoad((value) => value && { ...value });
      setLoad(null);
      if (servedSequence !== null) setSeen((value) => ({ ...value, [releaseId]: servedSequence }));
      // The latest release can be the one that was closed. Otherwise the old pin stays closed until the swap lands.
      if (releaseId === shown) {
        setClosure(null);
        // Ask again for anything still open that the load did not cover, such as another thesis preview.
        void queryClient.resetQueries({ predicate: (query) => isSnapshotQuery(query) && query.state.fetchStatus !== 'idle' });
        setReloads((count) => count + 1);
      }
      if (document.activeElement === load?.trigger || document.activeElement === document.body) moveFocus();
    });
    return () => {
      if (!finished) controller.abort();
    };
  }, [load, loading, view.key]);

  const promptKey = release && (release.servedSequence ?? release.releaseId);
  const servedLater = shown !== undefined && watermark !== null && watermark > (seen[shown] ?? watermark);
  const changed = release !== undefined && !closed && blocked?.kind !== 'evicted' && dismissed !== promptKey
    && (differs ? settled : servedLater);
  const latestId = release?.releaseId;
  // The same object until something in it changes, so that a check does not draw every row again.
  const latest = useMemo((): LatestSnapshot => ({
    shown,
    current: latestId,
    changed,
    loading,
    loadFailed,
    reloads,
    load: () => {
      setLoadFailed(false);
      setLoad({ from: shown, trigger: document.activeElement });
    },
    dismiss: () => {
      setLoad(null);
      setLoadFailed(false);
      setDismissed(promptKey);
      moveFocus();
    },
  }), [shown, latestId, changed, loading, loadFailed, reloads, promptKey]);
  // Before the first snapshot there is nothing to close, but an answer that is still on its way must not open.
  const withheld = shown === undefined && current.data?.kind === 'no_release';
  return { current, pinned, release, differs, closed, withheld, latest, check };
}

/** Where the reader is in the views, to put back after the card that says "Checking". The control with focus goes away, so by its position. */
export function readPlace() {
  let focus = '';
  for (let node = document.activeElement; node?.parentElement && node !== document.body; node = node.parentElement) {
    focus = ` > :nth-child(${[...node.parentElement.children].indexOf(node) + 1})${focus}`;
  }
  return {
    focus: `body${focus}`,
    drawerTop: document.querySelector('.detail-sheet__scroll')?.scrollTop ?? 0,
    /** The page keeps it under the card, so that it does not scroll. */
    height: document.getElementById('main')?.offsetHeight,
  };
}

/** For when the focused control goes away. An open drawer makes the page behind it inert, so focus stays inside. */
export function moveFocus() {
  const target = document.querySelector<HTMLElement>('dialog[open] .detail-sheet__close, #snapshot-closed') ?? document.getElementById('main');
  target?.focus({ preventScroll: true });
}

// ---------------------------------------------------------------------------
// UI
// ---------------------------------------------------------------------------

const LOAD_FAILED = 'The latest data could not be loaded. Try again.';

/** `next` takes the focus when the button goes away. Without it the page does. */
export function RetryButton({ className, retry, next }: { className: string; retry: () => void; next?: RefObject<HTMLElement | null> }) {
  const button = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const pressed = button.current;
    // It goes away once the retry works.
    return () => {
      if (document.activeElement !== pressed) return;
      if (next?.current) next.current.focus({ preventScroll: true });
      else moveFocus();
    };
  }, []);
  return (
    <button ref={button} type="button" className={className} onClick={(event) => {
      // It can stand in a table row that opens on a click.
      event.stopPropagation();
      retry();
    }}>Try again</button>
  );
}

export function ServerError({ retry }: { retry: () => void }) {
  return (
    <>
      <p>{SERVER_ERROR}</p>
      <RetryButton className="button" retry={retry} />
    </>
  );
}

/** Shown above the page and inside an open drawer, which makes the page behind it inert. */
export function SnapshotPrompt(): ReactElement {
  const latest = useContext(PinnedReleaseContext)?.latest;
  return (
    <div className="snapshot-prompt" role="status">
      {latest?.shown && (latest.changed || latest.loadFailed) && (
        <div className="banner banner--warning" data-testid="snapshot-prompt" data-latest={latest.current}>
          <div>
            <strong>{latest.loadFailed ? LOAD_FAILED : 'The published data has changed.'}</strong>{' '}
            Your search and filters will be kept.
          </div>
          <div className="snapshot-prompt__actions">
            <button type="button" className="button button--primary button--load" disabled={latest.loading} onClick={latest.load}>
              {latest.loading ? 'Loading latest…' : 'Load latest data'}
            </button>
            <button type="button" className="button" onClick={latest.dismiss}>Dismiss</button>
          </div>
        </div>
      )}
    </div>
  );
}

/** Replaces every view while the snapshot on screen may not be read. */
export function ClosedSnapshot({ reason, latest, failed, onCheck }: {
  reason: 'checking' | 'evicted' | 'no_release';
  latest: LatestSnapshot;
  /** The check that keeps the views closed has failed. */
  failed: boolean;
  onCheck: () => void;
}): ReactElement {
  const checking = reason === 'checking';
  const [title, text] = {
    checking: ['Checking whether this version is still available', 'The check did not work. This page tries again every 30 seconds.'],
    evicted: ['This version of the data is no longer available', 'Your search and filters are kept.'],
    no_release: [NO_FILINGS, 'This page checks again every 30 seconds.'],
  }[reason];
  return (
    <div className={`empty-card${checking ? ' empty-card--checking' : ''}`} role={checking ? 'status' : 'alert'} data-testid="snapshot-closed">
      <h2 id="snapshot-closed" tabIndex={-1}>{title}</h2>
      {(!checking || failed) && <p>{text}</p>}
      {reason === 'no_release' && <button type="button" className="button" onClick={onCheck}>Check again</button>}
      {/* The latest data does not depend on the check, so it can be loaded when that fails. */}
      {(reason === 'evicted' || (checking && failed)) && (
        <>
          {latest.loadFailed && <p>{LOAD_FAILED}</p>}
          {checking && <RetryButton className="button" retry={onCheck} />}{' '}
          <button type="button" className="button button--primary button--load" disabled={latest.loading} onClick={latest.load}>
            {latest.loading ? 'Loading latest…' : 'Load latest data'}
          </button>
        </>
      )}
    </div>
  );
}
