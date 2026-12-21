# Compare 13D extraction providers

The evaluation runs the production 13D extraction graph against a labeled fixture. Its default dataset has 18 cases covering catalyst categories and stances, empty answers, amendments, and Item 4, HTML and PDF exhibit evidence. The same selected cases run in fixture order for every profile. A pinned model and identical inputs make runs comparable. Provider outputs can still vary.

## Preview and run

Run preflight from the repository root. It reads the dataset and checks the selected profiles, local key presence, expected citation scope and worst-case request count. It prints JSON and makes no network requests.

```sh
pnpm --silent eval --preflight
```

The command defaults to the repository's pinned Anthropic and OpenAI profiles. Supply `--profiles <provider:model,provider:model>` to use other pinned models from at least two distinct providers. To opt into a single-provider comparison, pass `--single-profile <provider:model>` with exactly one pinned model ID. `--single-profile` cannot be combined with `--profiles` or a comma-separated list, and it requires only that provider's key. The default and `--profiles` still require at least two distinct providers. Configure the selected providers' keys locally with `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or `GOOGLE_API_KEY`. Preflight checks key presence. Key validity, model access and available quota are verified only by live requests.

```sh
pnpm --silent eval --preflight --single-profile anthropic:claude-sonnet-5-5
```

Live requests use the selected providers' direct HTTPS origins. Preflight reports `incompatible_provider_routing` and the relevant variable names when `LANGSMITH_GATEWAY` or a selected provider's base-URL override selects another endpoint. Request-time checks enforce the allowed origin and reject redirects.

Once you have spend authorization, run the same configuration with `--live`. The following two-case run allows at most 24 provider requests, including retries. Run preflight with the same arguments to see the planned budget first.

```sh
pnpm --silent eval --live \
  --cases board-demand-slate,passive-boilerplate-empty \
  --max-requests 24 \
  --output data/eval/two-case-comparison.json
```

- Omit `--cases` to use the whole dataset. Use `--dataset <path>` for a different labeled dataset. Choose evidence you are authorized to send to every selected provider.
- The default request budget is 240, configurable up to 600. Each eligible case can make up to six requests per profile, covering two extraction attempts with up to three transport attempts each. Preflight blocks the entire run if that maximum would exceed the budget. The default 18-case, two-profile run allows up to 216 requests.
- Profiles run sequentially with two cases in flight by default. Set `--concurrency` from 1 to 4. Each provider HTTP request has a 60-second deadline, a 4,096-token output limit, and no redirect following. The graph caps evidence prompts at 120,000 characters, including on retry. These bounds constrain requests and tokens. Actual charges depend on provider pricing and tokenization.
- The live report is written to a new file under `data/eval/` by default. An existing output path blocks execution before any provider calls. Cases run without production cache reads or writes.

## Read the report

The JSON includes the report schema version, dataset version and SHA-256 of the canonical dataset, selected cases, profile IDs, generation settings, extraction version constants, planned request limits and observed request counts. Save the report alongside the source revision to reproduce its configuration.

| Case status | Meaning |
| --- | --- |
| `pass` | The final answer passed every deterministic check. |
| `model_failure` | The answer differed from the gold labels or failed schema and citation verification after the graph's targeted retry. Provider-confirmed refusals, generation limits, and terminal no-output responses count here. |
| `execution_error` | A provider HTTP, timeout, transport, destination, request-limit or evaluation error interrupted the case. Malformed response envelopes and missing or nonterminal completion states count as transport errors. The report includes a safe error code and HTTP status when available. |
| `skipped` | The case had no active evidence or exceeded the input size gate. |

Grades check the production schema and whether paragraph IDs are valid, exact multiset equality of catalyst/stance pairs, and coverage of each gold catalyst's required citations by a distinct same-pair prediction. Overall exact match requires all three. A valid empty extraction can pass an empty gold case. Grades do not evaluate free-form summary quality or whether an additional allowed citation supports the summary. Rates divide by graded cases, including model failures. Skipped cases and execution errors have no grade, and rates are `null` when a profile has zero graded cases. Compare counts alongside rates, especially if a profile is incomplete.

Exit status `0` means preflight is ready or live execution completed. A low grade has no special exit status. Status `1` means execution or requested publication failed. Status `2` means preflight blocked execution or the arguments were invalid.

## Sharing and verification

The evaluation suppresses automatic tracing and SDK debug logs. Live mode sends the case prompt to each opted-in provider. `--upload-langsmith` separately enables publication of the report's graded outcomes and run metadata to the `activist-radar-eval` LangSmith project. It requires `LANGSMITH_API_KEY` and publishes after grading. The default publication endpoint is `https://api.smith.langchain.com`. To use the hosted EU endpoint, set `LANGSMITH_ENDPOINT=https://eu.api.smith.langchain.com`. Conflicting or untrusted endpoint settings block preflight. The report uses the destination selected during preflight and rejects redirects.

The local report records publication success or failure. CLI output, reports and publication omit API keys, prompts, raw model responses, refusal text and provider error messages.

Run `pnpm test tests/cli/eval.test.ts tests/cli/eval-transport.test.ts tests/ai` for offline verification. Tests exercise all three provider adapters with mocked HTTP, deterministic grades, destination checks, and CLI and report redaction. Live provider and LangSmith access were left unverified for this change because no provider spend or upload was authorized.
