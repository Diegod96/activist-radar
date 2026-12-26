// @vitest-environment jsdom
import { defaultParseSearch, defaultStringifySearch } from '@tanstack/react-router';
import { afterEach, describe, expect, it } from 'vitest';
import { createDemoHistory } from '../../src/web/demo/history.ts';

const original = window.location.href;

afterEach(() => {
  window.history.replaceState(null, '', original);
});

describe('Pages hash history', () => {
  it.each([
    ['/', { status: 'withheld', selected: 'cluster-0001900004:14d:2026-11-20' }],
    ['/campaigns', {
      campaign: '0001944048:0001517137', tab: 'evidence', citation: '0001104659-26-000456:item4:0',
      base: '0001104659-24-000010', compare: '0001104659-26-000456', mode: 'lines',
    }],
    ['/clusters', { window: '14d', cluster: '0001944048:14d:2026-11-18' }],
    ['/overlap', { quarter: '2026Q3', edge: '2026Q3:0001517137:0001791786' }],
    ['/overlap', { manager: '0001517137', q: 'A&B?x=1+#%' }],
  ] as const)('round-trips the selection on %s, independently of the page query', (path, search) => {
    const route = path + defaultStringifySearch(search);
    for (const page of ['/activist-radar/', '/activist-radar/?v=2&reload=1&q=outer']) {
      window.history.replaceState(null, '', page + '#' + route);
      const history = createDemoHistory();
      try {
        expect(history.location.pathname).toBe(path);
        expect(defaultParseSearch(history.location.search)).toEqual(search);
        expect(history.createHref(route)).toBe(page + '#' + route);
        history.push('/campaigns');
        history.flush();
        expect(window.location.href).toBe(window.location.origin + page + '#/campaigns');
        history.replace(route);
        history.flush();
        expect(window.location.href).toBe(window.location.origin + page + '#' + route);
      } finally {
        history.destroy();
      }

      const reloaded = createDemoHistory();
      try {
        expect(defaultParseSearch(reloaded.location.search)).toEqual(search);
      } finally {
        reloaded.destroy();
      }
    }
  });
});
