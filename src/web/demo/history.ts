import { createHashHistory } from '@tanstack/react-router';

/**
 * The host page owns the part before #, including any query. TanStack appends location.search
 * to the route when reading a hash, and uses pathname + search when writing one.
 * Keep that query in the page prefix only, including on reload and history traversal.
 */
export function createDemoHistory() {
  return createHashHistory({
    window: {
      history: window.history,
      document: window.document,
      addEventListener: window.addEventListener.bind(window),
      removeEventListener: window.removeEventListener.bind(window),
      get location() {
        const { href, pathname, search, hash } = window.location;
        return { href, pathname: pathname + search, search: '', hash };
      },
    },
  });
}
