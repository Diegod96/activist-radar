# AGENTS.md — activist-radar

## Core Rules
1. **No LLM Math:** Conviction scores, 13F deltas, overlap edges, and Form 4 cluster counts are computed deterministically in Postgres/TypeScript — never in LLM prose.
2. **SEC EDGAR Etiquette:** Every SEC request must send a configured `SEC_USER_AGENT` header and stay at or below 8 req/s (`>= 125 ms` spacing). Never commit `SEC_USER_AGENT` values, `.env`, or bulk ZIP downloads (`data/raw/`).
3. **EFTS Form Query Gotcha:** Query `forms=SCHEDULE 13D` (not legacy `SC 13D`).
4. **Vendor-Agnostic AI:** Never hardcode one LLM provider; support ≥2 swappable providers via config and keep unit tests 100% offline with committed fixtures.

## Gitflow & Delivery
- **Branches:** `main` holds released snapshots; `develop` is the ongoing integration branch.
- **Feature work:** Cut `feature/<short-name>` from `origin/develop`, open a PR targeting `develop`, verify (`pnpm typecheck && pnpm test`), and merge.
