# Allocation transaction investigation

## Status

Production reported Prisma P2028 during allocation. The cause has not been
confirmed. Transaction pooler configuration, multiple PrismaClient pools,
network latency, lock waits, and transaction duration must not be treated as
confirmed causes without measurements. Do not retry a financial request whose
commit outcome is unknown until its result has been checked.

The unit-test baseline at production commit 9b21d91 was 20 suites and 136
tests passing. No baseline PostgreSQL query count, latency, rollback, or
concurrency result is available until a dedicated test database is running.

## Isolated integration tests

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
and concurrent allocations. A skipped suite is not a passing database test.

## Follow-up before deployment

- Run the isolated integration suite and add update/delete concurrency cases.
- Measure query counts and duration before and after any proposed optimization.
- Test against a separate pooler/staging environment with representative latency.
- Investigate transaction timings, connection pressure, and lock waits before
  considering timeout or pooler changes.
- Design idempotency before adding retries for financial operations.
- Verify the deployed artifact and obtain approval before deployment.
