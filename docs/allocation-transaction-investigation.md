# Allocation transaction investigation

## Allocation edit jobs

Deploy migrations `20261220000000_add_allocation_edit_jobs` and
`20261220001000_harden_allocation_edit_steps` before the matching
API and frontend. It adds edit job/step tables and optional per-destination
sources; it does not rewrite balances or existing transfer history. Back up and
verify staging first. The existing API processor handles both queues; no new
worker or environment flag is needed. Do not deploy an older API while an edit
is active.

Financial PATCH requests carry an idempotency key and the history version and
return HTTP 202 with `editJobId`. Metadata-only edits finish synchronously.
Each destination commits separately; a final transaction applies metadata.
Failure preserves completed steps, and full rollback restores original transfer
identities and balances. Monitor `allocation_edit_step` and
`allocation_edit_failed`; local timings are not proof of production latency.
On staging, exercise 1, 4 and 10 destinations, source changes, cancellation,
recovery after API restart, and concurrent wallet operations with synthetic data.

### Local verification (2026-12-20)

Both migrations were applied to the dedicated Docker PostgreSQL database
`walpaca_allocation_test`. Regression tests exercised one-step commits,
insufficient funds/resume, mixed source duplication, zero history deletion,
expired lease recovery, wallet deletion guards, parent balance auditing, and
atomic rollback failure/retry. Browser tests exercised the editor, duplicate,
delete, mobile layout, and reopening a failed edit after reload.

Single-run worker timings from `allocation_edit_step` logs (milliseconds,
including each transaction's work after claiming its lease, not HTTP time):

| Changed destinations | Transactions including metadata | Sum of logged ms | Slowest logged ms |
| ---: | ---: | ---: | ---: |
| 1 | 2 | 205 | 152 |
| 4 | 5 | 372 | 97 |
| 10 | 11 | 726 | 85 |

These are individual local runs during the integration suite, not a
benchmark distribution or measurement of Render/Supabase latency. The existing
interactive transaction timeout was not changed.

## Background Allocation staging checklist

Before applying `20261208002000_link_allocation_job_history`, back up the
database and verify restore on staging. Stop the old API/processor and all
allocation writers until the migration and matching API are deployed. The
migration takes write-conflicting locks and links prior jobs to history using
their existing transfers; it does not write balances or create ledger rows.
Verify legacy history counts, linked job counts, wallet balances and ledger row
counts before and after. Do not deploy the pre-link processor against the new
history because it creates jobs and transfers without the new linkage.

Apply the two additive Allocation Job migrations to the staging database,
then generate the Prisma client and build the Backend. The API process starts
the allocation processor automatically; no separate worker or feature flags
are needed. Jobs remain in the database when the API stops. Processing resumes
after it starts again, including after an expired lease is recovered. A sleeping
service cannot advance jobs until it wakes up.

Verify that jobs advance while the browser is closed, reappear when the page
reopens, and resume safely after an API restart. Test insufficient balance,
both cancellation buttons, and a negative destination balance on full
reversal using synthetic wallets. The normal debit check still applies to
forward transfers; the negative-balance exception is restricted to a job
reversal. A reversal failure never requeues forward work.

Do not roll back the migrations or deploy a pre-job backend while any jobs are
active. Verify the deployment on staging before enabling it for users.

## Status

Production reported Prisma P2028 during allocation. The cause has not been
confirmed. Transaction pooler configuration, multiple PrismaClient pools,
network latency, lock waits, and transaction duration must not be treated as
confirmed causes without measurements. Do not retry a financial request whose
commit outcome is unknown until its result has been checked.

The unit-test baseline at production commit 9b21d91 was 20 suites and 136
tests passing. On local PostgreSQL 17, the allocation create path executed
11, 32, and 74 Prisma middleware operations for 1, 4, and 10 destination
wallets respectively. These are Prisma operations, not measured SQL statement
counts or production round trips. Single local runs took approximately 28,
47, and 97 ms; these are not production latency or a benchmark distribution.

Integration testing exposed double reversal when two requests deleted the
same allocation concurrently while the destination had a sufficient balance.
Allocation updates and deletes now lock the allocation row in the transaction
before reading it. The local suite passed rollback and concurrent create,
update, and delete cases after the fix. This race is not evidence of the
production P2028 root cause.

The same double-reversal race was reproduced in standalone transfer deletion.
Standalone transfer updates and deletes now lock the transfer row and read its
current state within the same transaction. Local integration tests cover
concurrent standalone transfer deletes and updates.

## Query Cost Decision Report: 2026-12-07

**Recommendation:** remove intermediate transfer relation reads from the
allocation-only path first, keeping standalone Transfer responses and the
final Allocation read unchanged. Then measure on staging with the existing
timeout and pooler. Only consider changing region, indexing, or raising
the create timeout based on those measurements. The optimization below is
a benchmark-only prototype, not a production code change.

**Method:** PostgreSQL 17 local, isolated fixtures; 2 warm-ups and 10 measured
creates per case. Both source and destinations are children of the same parent
in the parented case. Each run checks balances and record counts. Client SQL
events, Prisma operations and PostgreSQL executor times are different units.

| Destinations | Flat SQL before / prototype | Parented SQL before / prototype | Flat median ms before / prototype | Parented median ms before / prototype |
| ---: | ---: | ---: | ---: | ---: |
| 1 | 23 / 18 | 25 / 20 | 18.44 / 17.10 | 19.50 / 18.34 |
| 2 | 35 / 25 | 39 / 29 | 27.53 / 29.26 | 30.70 / 27.42 |
| 4 | 59 / 39 | 67 / 47 | 46.29 / 37.18 | 53.91 / 43.77 |
| 10 | 131 / 81 | 151 / 101 | 98.49 / 77.25 | 115.97 / 98.66 |

A flat Transfer emits 12 statements: 4 wallet SELECT, 2 wallet UPDATE,
2 transaction INSERT, 1 transfer INSERT, 1 transfer SELECT, and
2 transaction SELECT. The parented case adds 2 wallet UPDATE. Omitting
the intermediate create include removes 5 SELECT per Transfer in both
fixtures, leaving 7 or 9 statements respectively. This does not reduce
the number of top-level Prisma operations; it reduces SQL inside a call.
The local timing differences come from separate runs and are not a
production speedup guarantee.

**Latency sensitivity:** injecting a 30 ms timer before each measured
Prisma operation gave median request times of 0.59 / 0.89 / 1.53 / 3.38 s
for flat allocations and 0.67 / 1.07 / 1.88 / 4.32 s for parented
allocations (1 / 2 / 4 / 10 destinations). This is an application-side
delay, not a network emulator or a per-SQL delay; in particular it cannot
measure the latency savings from removing SQL inside one Prisma operation.
The 19-case integration suite also passed on the isolated database,
including controlled lock waits and rollback, but no production lock
wait or saturation was measured.

**Server-side sample:** for 4 destinations, the representative wallet
eligibility SELECT took 0.053 ms flat / 0.051 ms parented (median);
the representative transfer-list SELECT took 0.0175 / 0.018 ms.
These are PostgreSQL EXPLAIN ANALYZE execution times on small fixtures,
not results for all generated SQL, writes, or production lock waits.
The local database has no preloaded pg_stat_statements; no database
configuration or writes via EXPLAIN were performed.

**Decision after staging:** if wall time falls after removing the reads
on the same pooler, keep the optimization; if a specific statement is
slow in server metrics on representative data, inspect its plan/indexes;
if backend time falls when compute moves nearer the same database while
server timings stay similar, consider a region change. Collect lock wait
metrics under contention separately. Production region A/B, production
server execution metrics and actual pooler latency were not measured.

To repeat from `apps/backend`, set `ALLOCATION_TEST_DATABASE_URL` for the
isolated database, then run `pnpm exec ts-node scripts/benchmark-allocation-sql.ts`.
Use `ALLOCATION_BENCHMARK_OMIT_INCLUDES=1` for the prototype, or
`ALLOCATION_BENCHMARK_DELAY=30` for the artificial-delay comparison.

## SQL baseline: 2026-12-06

The dedicated local PostgreSQL 17.10 database was measured with Prisma query
events, two warm-up runs and ten measured runs per destination count. All
rounds passed balance and record checks. Each measured round recorded the
same statement breakdown:

| Destinations | SQL events | SELECT | INSERT | UPDATE | Transaction control | Total ms min / median / max | Sum of event duration ms min / median / max |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 21 | 13 | 4 | 2 | 2 | 15.56 / 16.37 / 19.09 | 1 / 1 / 1 |
| 4 | 57 | 34 | 13 | 8 | 2 | 40.36 / 41.81 / 44.37 | 1 / 1 / 1 |
| 10 | 129 | 76 | 31 | 20 | 2 | 87.09 / 92.71 / 105.18 | 1 / 1 / 2 |

Reported event durations have millisecond granularity, so short queries can
report zero and their sum is not a precise measure of database or network
time. Statement count is not necessarily network round trips. No production or
pooler latency is represented. Candidate areas for further inspection include
repeated per-transfer wallet lookups and response relation loads; no query
optimization has been implemented based on this measurement alone.

To repeat, set `ALLOCATION_TEST_DATABASE_URL` in the test process only, then run
`pnpm exec ts-node scripts/benchmark-allocation-sql.ts`. The benchmark refuses
other database names and non-local targets, does not fall back to
`DATABASE_URL`, and never prints SQL text or query parameters. Its cleanup
deletes only fixtures it created; the local database must not be a remote proxy.

## Isolated integration tests

### Ordered wallet locks

Transfer and Allocation now lock the complete set of affected wallets and
their parents in ascending wallet ID order before the first balance write.
The opposing transfer test now confirms an actual PostgreSQL lock wait and
requires both requests to commit with balanced ledger records. Integration
passed 19 tests per run for five runs; the Nest E2E suites passed 16 tests
across five suites, unit tests passed 152, and build and lint passed.

Local allocation benchmark (10 measured requests per destination count):

| Destinations | SQL events before / after | Median total ms before / after |
| --- | --- | --- |
| 1 | 21 / 23 | 16.37 / 23.27 |
| 4 | 57 / 59 | 41.81 / 53.28 |
| 10 | 129 / 131 | 92.71 / 104.20 |

The two additional statements discover the wallet hierarchy and lock the
complete set. Timings were sampled in separate local runs and do not isolate
lock cost or estimate production pooler latency. Manual transaction writes
and wallet moves/deletes do not share this lock protocol; overlapping
operations outside Transfer and Allocation can still contend or deadlock.
The production P2028 cause remains unconfirmed.

Wallet listing now reads committed stored balances without trying to repair
them. The local test helper `test/wallet-balance-audit.ts` compares stored
balances with active income minus expenses and direct child totals in a
single PostgreSQL statement, scoped to one fixture user. It returns only
checked and mismatched counts. The fixtures confirmed one deliberate mismatch
remained untouched by a wallet read, and zero mismatches after allocation
committed across source, destination and parent wallets. There is no
production audit or reconciliation in this change; investigate and approve
any correction separately rather than assuming a mismatch should be rewritten.

The dedicated integration suite passed 13 cases in each of five consecutive
runs. For double deletes and both allocation update/delete orders, a separate
PostgreSQL connection confirmed the second request was blocked before the
first was released. Tests check the expected rejection type, final balances,
and that deleted records have no active paired transactions. This does not
establish behavior for all cross-wallet lock orders or the cause of P2028.

### Mixed operations and full-app regression

- Allocation and standalone transfer both committed when crediting different
  children of the same parent, regardless of which request held the parent
  lock first. A separate connection verified the wait; wallet balances and
  paired ledger records matched afterward.
- Opposing standalone transfers deadlocked in all five controlled runs after
  both had debited their respective sources. PostgreSQL recorded one deadlock
  per run and Prisma 5.22 returned `PrismaClientUnknownRequestError` containing
  SQLSTATE `40P01`. Exactly one transfer committed, and the aborted transfer
  left no balance changes or ledger rows. The test passed by verifying this
  rollback, not by eliminating the deadlock. Lock ordering remains a
  follow-up; this does not explain production P2028.
- Allocation integration: 16 passed per run across five runs. Full Nest E2E:
  5 suites / 16 tests passed with open-handle detection (app, resource
  authorization including Auth and Dashboard, Spending Budget, Release
  Announcement, Financial Workflows). Unit: 149 passed. Build and lint passed.

From `apps/backend`, run `pnpm exec ts-node scripts/run-local-db-e2e.ts`
with an explicit `ALLOCATION_TEST_DATABASE_URL` for the dedicated loopback
database. The launcher validates the URL before starting Jest and sets both
Prisma datasource variables in that child only. Run the mixed tests serially
without other workloads on this database so the deadlock-counter comparison
can be attributed to the controlled run.

Provision a disposable local PostgreSQL database named
`walpaca_allocation_test` and apply this branch's migrations to that database
only. Never use a production database, a shared database, or personal data.
Supply its URL as `ALLOCATION_TEST_DATABASE_URL` to the test process. The
suite accepts only localhost and that exact database name. It is skipped when
the variable is absent. The dedicated database must not be exposed through a
local proxy forwarding to a remote system.

From `apps/backend`, run:

```powershell
pnpm exec jest --config ./test/jest-e2e.json --runInBand allocation.integration.e2e-spec.ts
```

The suite creates test users and wallets and deletes those records afterward.
It tests one, four, and ten destinations, a forced mid-allocation failure,
and concurrent allocations, updates, and deletes. A skipped suite is not a
passing database test.

## Follow-up before deployment

- Extend concurrency coverage to parent wallets and mixed operations.
- Measure SQL query counts and duration before and after any proposed optimization.
- Test against a separate pooler/staging environment with representative latency.
- Investigate transaction timings, connection pressure, and lock waits before
  considering timeout or pooler changes.
- Design idempotency before adding retries for financial operations.
- Verify the deployed artifact and obtain approval before deployment.
