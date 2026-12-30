import { expect, it } from 'vitest';
import { applyServed, clearPrompt, isNews, startReader, type Notice } from '../../src/notices/notice.ts';

const at = (sequence: number, releaseId = `r${sequence}`): Notice => ({ sequence, releaseId });

it('starts from the served release and prompts a tab that is pinned to another one', () => {
  expect(startReader(at(3), 'r3')).toEqual({ processed: 3, prompt: null });
  expect(startReader(at(3), 'r1')).toEqual({ processed: 3, prompt: at(3) });
});

it('treats a hint only as a reason to check', () => {
  const state = startReader(at(3), 'r3');
  expect([at(4), at(3), at(2), { sequence: 4 }, { ...at(4), extra: 1 }, 'x', null].map((hint) => isNews(state, hint)))
    .toEqual([true, false, false, false, false, false, false]);
});

it('prompts once for the latest sequence, also when it returns to the release on screen', () => {
  let state = applyServed(startReader(at(0, 'a'), 'a'), at(1, 'b'));
  expect(state).toEqual({ processed: 1, prompt: at(1, 'b') });
  state = applyServed(state, at(2, 'a'));
  expect(state).toEqual({ processed: 2, prompt: at(2, 'a') });
  // Late and repeated responses change nothing, before and after the prompt is gone.
  expect([applyServed(state, at(2, 'a')), applyServed(state, at(1, 'b')), clearPrompt(state, 1)].every((next) => next === state)).toBe(true);
  state = clearPrompt(state, 2);
  expect(state).toEqual({ processed: 2, prompt: null });
  expect(applyServed(state, at(2, 'a'))).toBe(state);
  expect(applyServed(state, at(3)).prompt).toEqual(at(3));
  // A page with more after it moves the tab only that far, without a prompt.
  state = applyServed(state, at(5), 4);
  expect(state).toEqual({ processed: 4, prompt: null });
  expect(applyServed(state, at(5))).toEqual({ processed: 5, prompt: at(5) });
});
