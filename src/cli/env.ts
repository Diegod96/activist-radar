/** Shared CLI environment guards. */

/** LangSmith/LangChain tracing stays off unless `ACTIVIST_ENABLE_LANGSMITH=1`. */
export function disableLangSmithUnlessEnabled(env: NodeJS.ProcessEnv = process.env): void {
  if (env.ACTIVIST_ENABLE_LANGSMITH === '1') return;
  env.LANGSMITH_TRACING = 'false';
  env.LANGCHAIN_TRACING_V2 = 'false';
}
