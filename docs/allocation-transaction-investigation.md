# Allocation transaction investigation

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
