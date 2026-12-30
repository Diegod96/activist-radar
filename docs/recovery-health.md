# Recovery health

`src/db/recovery-health.ts` diagnoses the two-pointer publication state in one read-only transaction. [`pnpm publication show-state`](publication.md) runs it as the owner of the tables and prints its codes, except the two about capacity evidence, which nobody collects yet. No schedule or narrower role uses it. The live monitor is still `check` in [operations.md](operations.md).

Run it against the synthetic releases. Every step, size and time is printed.

```sh
node_modules/.bin/vitest run --maxWorkers=1 --reporter=verbose tests/restore/recovery-health.test.ts
```

It returns `healthy`, `warning` or `failed`, with fixed codes and counts. It never returns release IDs, freeze or denial reasons, accessions or error text. Missing or unreadable evidence is a failure. It never settles, releases or retries anything, whatever its age.

## Codes

| Failure | Meaning |
| --- | --- |
| `evidence-unreadable`, `control-missing`, `baseline-missing`, `pointer-missing` | The state cannot be judged. |
| `restore-id-invalid` | The caller's restore ID is malformed. Nothing was queried. |
| `publication-frozen` | A conflict stopped all writes. Investigate before clearing it. |
| `restore-gate-closed`, `restore-id-mismatch`, `reads-closed` | Guests get 503. The gate is closed, belongs to another copy, or the served release is denied or not approved. |
| `release-damaged` | A served release that is not withdrawn no longer matches its approved manifest, checkpoint and filing rows, or a committed candidate no longer matches its intent. |
| `denial-unjournaled` | A denial holds here, but losing this database would lose it. |
| `pointer-divergence`, `ledger-divergence` | The pointers or the ledger do not match the pending publication, from its proposal on, or changed without one. The ledger also diverges when the served release does not match the reservation, outbox row, approval and journal marker that confirmed it, or when a partial restore left the reservations, outbox, markers and pointers at different sequences, or kept the marker or outbox row that settled a publication which is pending again. So does an outbox row that its reservation does not explain, or a journal marker whose text does not match its stored digest. |
| `pending-refused` | A denial landed after the pending publication was proposed, or it is being abandoned. It can never be served, only rejected or abandoned. |
| `handoff-overdue` | More than 15 minutes since the proposal, or since the reservation. |
| `confirmation-overdue` | More than five minutes since the database committed the candidate. |
| `refresh-missing`, `refresh-invalid`, `refresh-failed`, `refresh-overdue` | The last refresh is absent, malformed, failed, or finished more than 26 hours ago. |
| `refresh-divergence` | The last refresh names a release that is not the committed one, and nothing proves that it was replaced or rejected after the refresh finished. The proof is a reservation, intent, outbox row and, for a rejection, a journal marker that all agree. |
| `coverage-missing`, `notices-missing` | There is no checkpoint, or notices should be on and are not. |
| `sequence-exhausted` | No publication sequences are left. |
| `<clock>-clock-invalid`, `<clock>-clock-future` | A time is missing, unreadable or in the future. The clocks are `pending`, `refresh`, `build`, `coverage` and `notice`. |
| `capacity-emergency`, `capacity-refused`, `capacity-plan-unverified`, `capacity-evidence-missing` | See below. |

| Warning | Meaning |
| --- | --- |
| `refresh-displaced` | A later publication, rollback or rejection replaced the release that the last refresh named. Expected until the next refresh. `check` calls the same state `invalid`. |
| `refresh-warnings`, `archives-deferred`, `poison-skipped` | The last refresh warned, 13F archives wait for a retry, or a filing is skipped after repeated failures. |
| `coverage-behind` | Filings are covered to more than three days ago. |
| `notice-backlog` | A confirmed release has waited more than five minutes for its notice. |
| `sequence-near-limit`, `capacity-warning` | 90% of the sequences are used, or 350 MiB are needed. |

The completion age counts refreshes that changed nothing. The build age is only reported, because an unchanged release may be old and healthy.

## Capacity

`decideCapacity` takes the measured size, the forecast peak, and reserves for confirming and for a denial. It adds the reserves to the larger of the two sizes.

- **480 MiB measured** is an emergency, whatever else is known.
- **The lower of 420 MiB and the verified plan** refuses the candidate.
- **350 MiB** warns.
- **An unknown or refused plan, or any missing size,** is never allowed.

Reaching a threshold counts as exceeding it. Call it before staging and again inside the staging transaction. The builder does not call it yet.

## What the drill does not show

- **Older history.** Only the served and the pending publication are checked in full. For earlier ones, only the state of each outbox row and the digest of each marker are checked, not what they say. Nor are the approvals of the baseline and of the previous release against their markers.
- **An old but complete copy.** If every table goes back to the same moment, nothing here disagrees. Only the journal and the restore gate can tell.
- **A real year.** The 364 extra publications in the timings are synthetic rows. They agree with each other, but no journal signed them.
- **Full retention.** The fixtures are three tiny releases, so nearly all of the measured database is empty schema. Five 13F windows, 180 days of Form 4 and real manifests are unmeasured, so no real forecast exists.
- **Reclaimed space.** Deleting the old release after a safe check did not make the database smaller, and `VACUUM` made it slightly larger. Count on the peak, not on pruning.
- **The plan and the bill.** The plan and reserves in the test are made up. The hosted allowance, current bill, remaining credits, R2 and Actions usage, and transfer are not checked.
- **The journal and stored objects.** They are outside the database. `healthy` does not prove that a backup exists or can be restored.
- **A lost alert.** A receiver conflict is returned by the notice dispatcher and stored nowhere, so only its backlog shows here.
- **Production.** Monitor grants, an independent restore, alert delivery, source rights, identity and schedule approval are separate gates, and all are still closed.
