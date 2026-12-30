import { useSyncExternalStore } from 'react';

const query = () => window.matchMedia?.('(max-width: 720px)');

const subscribe = (onChange: () => void) => {
  const media = query();
  media?.addEventListener('change', onChange);
  return () => media?.removeEventListener('change', onChange);
};

/** A phone-width screen, where the list comes before the summary. */
export const useNarrow = () => useSyncExternalStore(subscribe, () => query()?.matches ?? false);
