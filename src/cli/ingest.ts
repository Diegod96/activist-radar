/**
 * `pnpm ingest`: SEC download stage. Phase 0 only validates configuration; Phase 1 wires the
 * live Schedule 13D / exhibit ingest through `SecFetcher` into data/raw/.
 */
import { MissingUserAgentError, SecFetcher } from '../sec/fetcher.ts';
import { disableLangSmithUnlessEnabled } from './env.ts';

disableLangSmithUnlessEnabled();

try {
  const fetcher = SecFetcher.fromEnv();
  console.log(
    `[ingest] SEC_USER_AGENT is set (${fetcher.minSpacingMs} ms min spacing, <= 8 req/s). ` +
      'Phase 0 has no live ingest: Phase 1 wires the Schedule 13D and exhibit download into data/raw/.',
  );
} catch (error) {
  if (error instanceof MissingUserAgentError) {
    console.error(`[ingest] ${error.message}`);
    process.exitCode = 1;
  } else {
    throw error;
  }
}
