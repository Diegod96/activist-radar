/** Vitest setup for the UI tests: keeps `findBy*` and `waitFor` reliable on slow machines. */

// Captured before any test installs fake timers. Not in the browser types this program uses.
const { setImmediate } = globalThis as unknown as { setImmediate(callback: () => void): void };

// Setup files run for every test file; only the jsdom ones need Testing Library.
if (typeof document !== 'undefined') {
  const { configure, getConfig } = await import('@testing-library/react');
  const { asyncWrapper } = getConfig();
  configure({
    // The default 1s is too short to render 250 rows on a busy CI container. Must stay below `testTimeout`.
    asyncUtilTimeout: 10_000,
    // React can commit the DOM one turn before it runs `useEffect`, so an element can be found before
    // its listeners exist. React has already queued that turn (via setImmediate); wait for it.
    asyncWrapper: (callback) =>
      asyncWrapper(async () => {
        const result = await callback();
        await new Promise<void>((resolve) => setImmediate(resolve));
        return result;
      }),
  });
}
