/**
 * `pnpm extract`: AI extraction stage. Phase 0 is a no-op; Phase 2 wires the LangGraph 13D
 * extraction workflow, writing sidecars to data/cache/extractions/ (never data/releases/).
 */
import { disableLangSmithUnlessEnabled } from './env.ts';

disableLangSmithUnlessEnabled();

console.log(
  '[extract] Phase 0 has no extraction step: Phase 2 wires the LangGraph 13D extraction workflow ' +
    'into data/cache/extractions/. Nothing to do.',
);
