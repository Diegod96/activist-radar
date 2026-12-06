# ActivistRadar

Institutional smart-money, **Schedule 13D** activist thesis diffing, and **Form 4** non-10b5-1 insider-cluster intelligence built on SEC EDGAR data and DuckDB.

## What It Does
- **Institutional Overlap Graph (13F):** Computes quarterly hedge-fund position deltas, conviction scores, and manager-ticker overlap networks deterministically in DuckDB.
- **Non-10b5-1 Insider Clusters (Form 4):** Clusters open-market C-suite buys while filtering out pre-scheduled trades using the SEC's `AFF10B5ONE` flag.
- **13D Activist Thesis Diffing (Vendor-Agnostic AI):** Diffs Schedule 13D vs. 13D/A `Item 4` (*"Purpose of Transaction"*) filings across ≥2 swappable LLM providers to extract catalysts (board seats, spin-offs, buybacks, M&A pressure) with exact filing paragraph citations.

## Stack
- **Frontend:** Vite 8 + React 19 + TypeScript, TanStack Router & TanStack Query, Cytoscape.js overlap graph
- **API & Data:** Node 22 + Hono (`@hono/node-server`, typed `hc` RPC client) + DuckDB (`@duckdb/node-api`) over SEC TSV/Parquet bulk sets, published as immutable read-only release snapshots
- **AI:** LangChain.js + LangGraph.js with Zod structured output across ≥2 swappable providers; `@llamaindex/liteparse` for local PDF exhibit parsing

## Local Development
Requires Node `>= 22.14` and pnpm. Copy `.env.example` to `.env` and set `SEC_USER_AGENT`.

```sh
pnpm install
pnpm typecheck   # Node + web TypeScript projects
pnpm test        # Vitest, fully offline
pnpm build       # deterministic offline DuckDB release build
pnpm dev         # Hono API on 127.0.0.1:3001 + Vite UI on localhost:5173
```

## Verified Free Public Data Sources (Dec 2026)
- **SEC Form 13F Bulk Data Sets:** `https://www.sec.gov/data-research/sec-markets-data/form-13f-data-sets`
- **SEC Form 3/4/5 Insider Transactions Bulk Data Sets:** `https://www.sec.gov/data-research/sec-markets-data/insider-transactions-data-sets`
- **SEC EDGAR EFTS Full-Text Search (`SCHEDULE 13D`):** `https://efts.sec.gov/LATEST/search-index?forms=SCHEDULE%2013D` *(note: legacy `SC 13D` returns 0 modern XML hits)*
- **SEC EDGAR Submissions JSON:** `https://data.sec.gov/submissions/CIK{10-digit}.json`

## Disclaimer
Educational market-filing analytics only — not investment advice. Form 13F carries a 45-day reporting lag and is framed strictly as historical institutional positioning paired with real-time 13D/Form 4 filings.
