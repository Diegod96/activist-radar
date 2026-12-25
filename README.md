# ActivistRadar

[![CircleCI](https://dl.circleci.com/status-badge/img/gh/Diegod96/activist-radar/tree/main.svg?style=svg)](https://dl.circleci.com/status-badge/redirect/gh/Diegod96/activist-radar/tree/main)
[![Live Demo](https://img.shields.io/badge/Live_Demo-Vercel-08685e?logo=vercel&logoColor=white)](https://activist-radar-flax.vercel.app)
[![License: MIT](https://img.shields.io/badge/License-MIT-f59e0b.svg)](LICENSE)
[![Stack](https://img.shields.io/badge/Stack-Vite%208%20%7C%20React%2019%20%7C%20Hono%20%7C%20Supabase%20Postgres-11283c)](#stack)

**Auditable SEC filing intelligence on Supabase Postgres.** ActivistRadar turns SEC EDGAR Schedule 13D, Form 4, and 13F filings into deterministic manager overlap networks, paragraph-cited activist thesis diffs, and reported officer purchase cluster audits.

[**Open the Live Demo**](https://activist-radar-flax.vercel.app) · [Guided Tour](#live-demo-and-guided-tour) · [Architecture](#architecture) · [Engineering Decisions](#key-engineering-decisions) · [Quickstart](#3-command-offline-quickstart)

> The live Vercel deployment runs the Hono API against read-only Supabase Postgres seeded with the sample fixture release, including simulated filings and thesis summaries. Run locally with a `SEC_USER_AGENT` and Postgres credentials to ingest live EDGAR data.

![Walkthrough: filing overview, 13F overlap graph and edge audit drawer, KVUE cross-pillar pivot, 13D Item 4 word diff and citations, Form 4 cluster audit drawer](docs/assets/walkthrough.gif)

## What It Does

- **13F Manager Overlap:** Computes quarter-over-quarter institutional position deltas, conviction scores, pinned portfolio denominators, and manager-ticker overlap networks deterministically in Postgres and TypeScript. Overlap edges expand into shared holdings, split-adjusted share deltas, weight deltas, and filing audit rows.
- **Schedule 13D Thesis Diffing:** Diffs Item 4 ("Purpose of Transaction") across base filings and amendments, tracks verified current evidence separately from permanent history, and extracts catalysts (board seats, strategic alternatives, capital allocation, governance) with exact filing paragraph citations. Catalyst extraction runs on swappable LLM providers with Zod-validated structured output.
- **Form 4 Officer Purchase Clusters:** Clusters reported officer purchases (no plan indicated) under SEC Transaction Code `P` within 7/14/30-day windows, excluding trades flagged under a Rule 10b5-1 plan and filings from before that checkbox existed. Code `P` includes private purchases as well as open-market buys, so clusters are not assumed to be open-market; purchases whose footnotes verify an open-market execution are badged separately. Ambiguous joint filings and amendments are shown as `withheld` with their reasons.

## Live Demo and Guided Tour

**[https://activist-radar-flax.vercel.app](https://activist-radar-flax.vercel.app)**

The live app is deployed on Vercel with serverless Hono API routes backed by a least-privilege read-only Supabase Postgres role. Every deep link below opens the seeded sample fixture release. Figures, filings, and thesis text shown for named managers and issuers are simulated.

| Stop | What to look for | Deep link |
| --- | --- | --- |
| 13F Overlap Graph | Quarter-scoped manager pairs, shared holdings, pinned denominators, and the Cytoscape overlap graph | [Open graph](https://activist-radar-flax.vercel.app/overlap?quarter=2026Q3) |
| Edge Audit Drawer | Starboard Value LP and Elliott Investment Management at 84.93% overlap, plus shared holdings and filing audits | [Open edge audit](https://activist-radar-flax.vercel.app/overlap?quarter=2026Q3&edge=2026Q3:0001517137:0001791786) |
| Cross-Pillar Ticker Pivot | Pivot issuer KVUE across 13F holders, Form 4 clusters, and 13D campaigns | [Open KVUE pivot](https://activist-radar-flax.vercel.app/overlap?quarter=2026Q3&issuer=0001944048) |
| 13D Item 4 Word Diff | Starboard Value at Kenvue: verified thesis catalysts with paragraph citations and an Item 4 word diff | [Open 13D diff](https://activist-radar-flax.vercel.app/campaigns?campaign=0001944048:0001517137) |
| Form 4 Cluster Audit | Kenvue 14-day officer purchase cluster, attributed trades, and footnote-verified open-market evidence | [Open cluster audit](https://activist-radar-flax.vercel.app/clusters?window=14d&cluster=0001944048:14d:2026-11-18) |

### Screenshots

Walkthrough and screenshots are captured from the offline demo bundle (which adds a guided tour banner) using the same simulated sample fixture set.

| 13F Overlap Graph | Edge Audit Drawer |
| --- | --- |
| ![13F manager overlap table and Cytoscape overlap graph](docs/assets/13f-overlap-graph.png) | ![13F overlap edge audit drawer with shared holdings](docs/assets/13f-edge-audit-drawer.png) |
| **13D Item 4 word diff and citations** | **Form 4 cluster audit drawer** |
| ![13D thesis catalysts, citations, and Item 4 word diff](docs/assets/13d-thesis-diff-citations.png) | ![Form 4 cluster audit drawer with attributed trades](docs/assets/form4-cluster-audit-drawer.png) |

## Architecture

```mermaid
flowchart LR
    EDGAR["SEC EDGAR<br/>13F bulk data, Form 4, Schedule 13D"] --> INGEST["Rate-Limited Ingest<br/>configured SEC_USER_AGENT, >= 125 ms spacing"]
    INGEST --> SNAPSHOT["Immutable Postgres Releases<br/>Supabase schema, releaseId, manifest, filingCoverage"]
    SNAPSHOT --> RPC["Typed Hono RPC on Vercel<br/>Zod contracts, hc client, 409 on evicted release"]
    RPC --> UI["React + Cytoscape<br/>TanStack Router, Query and Table"]
    SNAPSHOT -. "offline static export" .-> DEMO["In-Browser Hono Adapter<br/>StaticSnapshotReader + demo-snapshot.json"]
    DEMO --> UI
```

### Stack

- **Frontend:** Vite 8, React 19, TypeScript, TanStack Router, TanStack Query, TanStack Table, Cytoscape.js
- **API and Data:** Node 22, Hono (Vercel serverless API in `api/index.ts`, `@hono/node-server` locally, typed `hc` RPC client), Supabase Postgres (`pg` via Supavisor pooler + direct migrations and writes, least-privilege reader/writer roles), immutable versioned releases, `@electric-sql/pglite` for offline tests and demo export
- **AI:** LangChain.js and LangGraph.js with Zod structured output across swappable providers, plus `@llamaindex/liteparse` for local exhibit PDF parsing

## Key Engineering Decisions

| Decision | Why | Tradeoff / Alternative Rejected |
| --- | --- | --- |
| **No LLM Math** | Conviction scores, 13F deltas, overlap edges, and Form 4 cluster counts are computed deterministically in Postgres and TypeScript. An LLM only extracts catalysts from verified filing text with paragraph IDs, so every number is reproducible and offline-testable. | More SQL, pipeline code, and fixture coverage is needed, and extraction scope stays narrow. Rejected letting an LLM compute or narrate financial metrics. |
| **Immutable Postgres releases with 409 handling** | Each publish writes a complete versioned release (`releaseId`, `builtAt`, manifest, and filing coverage) in `activist_radar.*` and atomically swaps the active pointer. Requests pin a `releaseId`; if a newer release evicts it, the API returns HTTP 409 and the UI keeps filters while offering "Load latest snapshot". | Requires release retention/pruning and client pin/refresh state. Rejected serving mutable live tables where reads and drill-downs could see inconsistent data. |
| **Vendor-agnostic LangGraph, Zod, and 18-case offline evals** | The extraction graph validates structured output with Zod, verifies paragraph citations, and runs through swappable provider adapters. The default labeled evaluation dataset has 18 cases with deterministic grading and mocked-HTTP offline tests, avoiding provider lock-in. | Each provider needs its own adapter, key, and request budget. Rejected hardcoding one LLM provider and judging free-form output without deterministic checks. |
| **Explicit `withheld` and Rule 10b5-1 provenance modeling** | Form 4 Code `P` can include private or plan purchases, so plan status is modeled explicitly: plan-indicated and pre-mandate trades are excluded, ambiguous joint filings and amendments are marked `withheld`, and open-market execution is only badged when a footnote verifies it. 13F managers with incomplete coverage are withheld with a reason instead of showing partial weights. | Fewer rows qualify as verified and more reconciliation logic is required. Rejected treating every Code P purchase or partial 13F portfolio as verified signal. |
| **Offline PGlite tests and in-browser Hono static adapter** | `@electric-sql/pglite` runs the real Postgres schema and test suite 100% offline in CI, while `StaticSnapshotReader` mounts the real Hono app in-browser for zero-dependency static demo previews without duplicating API logic. | Adds a read-only static export contract to maintain alongside the live Postgres reader. Rejected requiring live cloud credentials in CI or a separate mock-data frontend fork. |

## 3-Command Offline Quickstart

Requires Node 22 (22.14 or newer) and pnpm. After install, the sample demo runs via PGlite and needs no Postgres connection, SEC contact, API keys, or network calls:

```sh
pnpm install --frozen-lockfile
pnpm build:demo
pnpm preview:demo
```

Open `http://127.0.0.1:4173/` to explore the offline read-only demo bundle. For verification, run `pnpm typecheck && pnpm test && pnpm build:web && pnpm build:demo`; the full unit and database test suite runs offline on PGlite.

### Local Development with Supabase and Live EDGAR Ingest

Copy `.env.example` to `.env`, configure `DATABASE_URL`, `DIRECT_URL`, and `SEC_USER_AGENT` with your organization and contact email (never commit `.env`), then use the full pipeline:

```sh
pnpm ingest   # SEC EDGAR Schedule 13D, rate-limited; add --source form4, 13f or all for the rest
pnpm build    # deterministic Postgres release publish
pnpm dev      # Hono API on 127.0.0.1:3001 + Vite UI on localhost:5173
```

See [docs/operations.md](docs/operations.md), [docs/refresh.md](docs/refresh.md), [docs/sec-validation.md](docs/sec-validation.md), and [docs/ai-evaluation.md](docs/ai-evaluation.md) for refresh operations, live SEC validation, and provider evaluation.

## Verified Free Public Data Sources

- **SEC Form 13F Bulk Data Sets:** `https://www.sec.gov/data-research/sec-markets-data/form-13f-data-sets`
- **SEC Form 3/4/5 Insider Transactions Bulk Data Sets:** `https://www.sec.gov/data-research/sec-markets-data/insider-transactions-data-sets`
- **SEC EDGAR EFTS Full-Text Search (`SCHEDULE 13D`):** `https://efts.sec.gov/LATEST/search-index?forms=SCHEDULE%2013D` (legacy `SC 13D` returns 0 modern XML hits)
- **SEC EDGAR Submissions JSON:** `https://data.sec.gov/submissions/CIK{10-digit}.json`

## Disclaimer

Educational market-filing analytics only. This is not investment advice. Form 13F carries a 45-day reporting lag and is presented as historical institutional positioning paired with Schedule 13D and Form 4 filings. The live demo currently serves simulated filings and thesis summaries from the sample fixture release.
