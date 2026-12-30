# ActivistRadar

[![CI](https://github.com/Diegod96/activist-radar/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Diegod96/activist-radar/actions/workflows/ci.yml)
[![Live Demo](https://img.shields.io/badge/Live_Demo-Vercel-08685e?logo=vercel&logoColor=white)](https://activist-radar-flax.vercel.app)
[![License: MIT](https://img.shields.io/badge/License-MIT-f59e0b.svg)](LICENSE)
[![Stack](https://img.shields.io/badge/Stack-Vite%208%20%7C%20React%2019%20%7C%20Hono%20%7C%20Supabase%20Postgres-11283c)](#stack)

**Where do two fund managers’ portfolios overlap?** ActivistRadar breaks down the overlap by holding using SEC filings. Follow a company from a 13F portfolio to an activist’s Schedule 13D amendments and the purchases its officers reported on Form 4.

[**Open the live demo**](https://activist-radar-flax.vercel.app/) · [Guided tour](#guided-tour) · [Run offline](#3-command-offline-quickstart) · [Architecture](#architecture) · [Engineering decisions](#key-engineering-decisions)

The walkthrough uses **simulated filings and thesis summaries** from the offline demo. The hosted app shows the currently published snapshot. Open its source badge to check the build time and latest filing dates.

![Sample walkthrough from the 13F graph through the overlap audit, KVUE pivot, cited 13D word changes and Form 4 purchase audit](docs/assets/walkthrough.gif)

## Guided tour

Start with [13F Overlap](https://activist-radar-flax.vercel.app/overlap), [13D Campaigns](https://activist-radar-flax.vercel.app/campaigns) or [Form 4 Clusters](https://activist-radar-flax.vercel.app/clusters?window=14d). The available records depend on [snapshot coverage](docs/snapshot-provenance.md). **Sample data** includes simulated records. **SEC EDGAR snapshot** identifies imported filings. **Snapshot source unknown** means the release lacks a source declaration.

To follow the exact KVUE example, [start the offline demo](#3-command-offline-quickstart) first. The links in the last column open that local server.

| Stop | What to check in the sample | Local demo |
| --- | --- | --- |
| 1. 13F graph | Select the line between Starboard Value and Elliott. The two managers share five holdings in 2026 Q3. | [Graph](http://127.0.0.1:4173/#/overlap?quarter=2026Q3) |
| 2. Overlap audit | Each holding contributes the smaller of the two portfolio weights. KVUE contributes 31.93 percentage points to the pair’s 84.93% overlap. | [Shared holdings](http://127.0.0.1:4173/#/overlap?quarter=2026Q3&edge=2026Q3:0001517137:0001791786) |
| 3. Issuer pivot | In the audit from stop 2, select **Pivot 13F / Form 4 / 13D** beside KVUE. The [issuer bar](docs/assets/issuer-pivot.png) keeps Kenvue selected as you switch forms. | [KVUE](http://127.0.0.1:4173/#/overlap?quarter=2026Q3&issuer=0001944048) |
| 4. Schedule 13D | Open Kenvue’s campaign. Compare the board proposal and its paragraph citations with the words added in **Item 4 changes**. | [Amendments](http://127.0.0.1:4173/#/campaigns?campaign=0001944048:0001517137) |
| 5. Form 4 | Open the 14-day cluster. Read the two officers’ trade footnotes to see why each purchase qualifies as **Open-market verified**. | [Trade audit](http://127.0.0.1:4173/#/clusters?window=14d&cluster=0001944048:14d:2026-11-18) |

### Screenshots

[View the social preview card](docs/assets/og-image.png) or select a screenshot to view it at full size.

| 13F manager overlap | Shared holdings and portfolio weights |
| --- | --- |
| ![Sample 13F graph with the five holdings behind the selected pair](docs/assets/13f-overlap-graph.png) | ![Sample overlap audit showing each holding’s contribution](docs/assets/13f-edge-audit-drawer.png) |
| **Schedule 13D citations and Item 4 changes** | **Form 4 officer purchases** |
| ![Simulated Kenvue campaign with cited language and a word-level diff](docs/assets/13d-thesis-diff-citations.png) | ![Simulated Kenvue cluster with two officers and their attributed trades](docs/assets/form4-cluster-audit-drawer.png) |

## Architecture

```mermaid
flowchart TD
    SEC["SEC EDGAR · 13F, Schedule 13D, Form 4"] --> Ingest["Rate-limited ingest · at least 125 ms between requests"]
    Ingest --> Build["TypeScript processing and release builder"]
    Ingest -. "Optional 13D extraction" .-> AI["LangGraph · Zod and citation checks"]
    AI --> Build
    Build --> DB["Immutable releases in Supabase Postgres"]
    DB --> API["Typed Hono RPC on Vercel"]
    Fixtures["Sample fixtures · PGlite export"] --> Demo["Static JSON · in-browser Hono API"]
    API --> UI["React · TanStack · Cytoscape.js"]
    Demo --> UI
```

### Stack

- **Web** · TypeScript, React 19, Vite 8, TanStack Router, Query and Table, Cytoscape.js
- **API and storage** · Node.js 22, [Hono on Vercel](api/index.ts), Supabase Postgres, PGlite for local tests and demo export
- **Document processing** · LiteParse for PDF exhibits, LangChain.js and [LangGraph](src/ai/graph.ts) for optional catalyst extraction

## Key engineering decisions

| Decision | Why | Tradeoff |
| --- | --- | --- |
| [No LLM math](src/ingest/13f/portfolio.ts) | TypeScript and Postgres determine portfolio changes, conviction scores, overlap and officer counts. A model can identify a proposed action in filing text. | Each calculation needs explicit rules and test cases. |
| [Immutable releases](src/db/snapshot-manager.ts) | A pinned release keeps the graph and its audits consistent across a refresh. | Retention costs storage. If the release expires, HTTP 409 prompts the reader to **Load latest snapshot** with filters preserved. |
| [LangGraph, Zod and 18 labeled cases](docs/ai-evaluation.md) | Swappable providers return structured catalysts. Offline tests use mocked responses to check adapters, labels and paragraph references. | Each provider needs an adapter. Valid paragraph IDs alone cannot establish that a summary is accurate. |
| [Explicit withholding and Rule 10b5-1 checks](src/ingest/form4/clusters.ts) | Code P can include private purchases. The app separates footnote-confirmed open-market trades and excludes plan-indicated purchases and those predating the checkbox. | Ambiguous joint filings and amendments can appear as `withheld`, reducing the number of qualifying trades. |
| [In-browser Hono adapter](src/web/demo/bootstrap.ts) | The offline demo runs the same API routes against an exported snapshot without a database server or credentials. | The static reader must [match the database reader](tests/demo/static-reader-parity.test.ts) as the API evolves. |

## 3-command offline quickstart

From the repository root, use Node.js 22.14 or later in the 22.x line and pnpm 10.33.0. After dependency installation, the sample build and preview need no external services or keys.

```sh
pnpm install --frozen-lockfile
pnpm build:demo
pnpm preview:demo
```

Open [the local demo](http://127.0.0.1:4173/) and select **Guided tour** for three shortcuts, or follow the five links in the table above. The build uses temporary PGlite storage and exports a read-only JSON snapshot. The browser uses hash routes so you can reload any stop.

## Local development

For the full application, start with [the configuration template](.env.example) and [the refresh guide](docs/refresh.md). Use separate read and publish connections for hosted Postgres. SEC requests require a configured `SEC_USER_AGENT` with contact information. Keep credentials and contact details out of Git.

If the app says "No filings are available right now", the server is not serving a snapshot. On a new database, collect filings with `pnpm ingest`, then publish a snapshot with `pnpm build`.

Check the target database before running `pnpm refresh`, which publishes to the configured database. With a local snapshot in place, `pnpm dev` starts Hono on port 3001 and Vite on port 5173. Run `pnpm typecheck && pnpm test` for offline checks and `pnpm build:web` for the hosted web bundle.

See [SEC validation](docs/sec-validation.md), [refresh monitoring and rollback](docs/operations.md), [protected publication](docs/publication.md), [provider evaluation](docs/ai-evaluation.md) and [release verification](docs/release.md).

## Data and limitations

The [ingestion code](src/cli/ingest.ts) reads SEC EDGAR filings, including Schedule 13D amendments, Form 4 transactions and quarterly Form 13F holdings. A 13F shows quarter-end holdings. A manager may have changed a position by the time the filing appears. A snapshot may cover only part of a filing period.

ActivistRadar is for educational use only. It does not provide investment advice.
