import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { PrismaClient } from '@prisma/client';
import { AllocationService } from '../src/allocation/allocation.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { requireLocalAllocationTestDatabase } from '../src/prisma/local-test-database';
import { TransferService } from '../src/transfer/transfer.service';

type Category = 'SELECT' | 'INSERT' | 'UPDATE' | 'TRANSACTION' | 'OTHER';
interface Sample {
  totalMs: number;
  queryDurationMs: number;
  statements: number;
  categories: Record<Category, number>;
  operations: number;
  transfers: Array<{
    ms: number;
    queries: Record<string, { count: number; ms: number }>;
  }>;
  plans?: Record<string, number>;
}

function categoryOf(query: string): Category {
  const verb = query
    .trimStart()
    .match(/^[a-z]+/i)?.[0]
    ?.toUpperCase();
  if (verb === 'SELECT' || verb === 'INSERT' || verb === 'UPDATE') return verb;
  if (
    verb &&
    ['BEGIN', 'COMMIT', 'ROLLBACK', 'SAVEPOINT', 'RELEASE'].includes(verb)
  )
    return 'TRANSACTION';
  return 'OTHER';
}

function summary(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length / 2;
  return {
    min: sorted[0],
    median:
      (sorted[Math.floor((sorted.length - 1) / 2)] +
        sorted[Math.floor(middle)]) /
      2,
    max: sorted[sorted.length - 1],
  };
}

async function main() {
  const url = requireLocalAllocationTestDatabase(
    process.env.ALLOCATION_TEST_DATABASE_URL,
  );
  const prisma = new PrismaClient({
    datasources: { db: { url } },
    log: [{ emit: 'event', level: 'query' }],
  });
  let active: Sample | undefined;
  let currentTransfer: Sample['transfers'][number] | undefined;
  const delayMs = process.env.ALLOCATION_BENCHMARK_DELAY === '30' ? 30 : 0;
  const omitTransferIncludes =
    process.env.ALLOCATION_BENCHMARK_OMIT_INCLUDES === '1';
  prisma.$use(async (params, next) => {
    if (active) {
      active.operations++;
      if (delayMs) await delay(delayMs);
    }
    if (
      omitTransferIncludes &&
      currentTransfer &&
      params.model === 'transfers' &&
      params.action === 'create'
    ) {
      // Allocation ignores the intermediate transfer response.
      delete (params.args as { include?: unknown }).include;
    }
    return next(params) as Promise<unknown>;
  });
  prisma.$on('query', (event) => {
    if (!active) return;
    active.statements++;
    active.queryDurationMs += event.duration;
    active.categories[categoryOf(event.query)]++;
    if (currentTransfer) {
      const table =
        event.query.match(
          /(?:FROM|UPDATE|INTO)\s+"public"\."(wallets|transactions|transfers)"/i,
        )?.[1] ?? 'other';
      const key = `${categoryOf(event.query)}_${table}`;
      const group = (currentTransfer.queries[key] ??= { count: 0, ms: 0 });
      group.count++;
      group.ms += event.duration;
    }
  });
  const prismaService = prisma as PrismaService;
  class ProfiledTransferService extends TransferService {
    override async createInTransaction(
      ...args: Parameters<TransferService['createInTransaction']>
    ) {
      const entry: Sample['transfers'][number] = { ms: 0, queries: {} };
      const started = performance.now();
      currentTransfer = entry;
      try {
        return await super.createInTransaction(...args);
      } finally {
        entry.ms = performance.now() - started;
        active?.transfers.push(entry);
        currentTransfer = undefined;
      }
    }
  }
  const service = new AllocationService(
    prismaService,
    new ProfiledTransferService(prismaService),
  );

  async function run(
    count: number,
    parented: boolean,
    explain: boolean,
  ): Promise<Sample> {
    let userId: string | undefined;
    try {
      const user = await prisma.users.create({
        data: {
          email: `allocation-benchmark-${randomUUID()}@example.invalid`,
          full_name: 'Benchmark',
          password_hash: 'test-only',
        },
      });
      userId = user.id;
      const parent = parented
        ? await prisma.wallets.create({
            data: { user_id: user.id, name: 'Parent', balance: 100 },
          })
        : undefined;
      const source = await prisma.wallets.create({
        data: {
          user_id: user.id,
          name: 'Source',
          balance: 100,
          parent_wallet_id: parent?.id,
        },
      });
      const destinations: string[] = [];
      for (let i = 0; i < count; i++) {
        const wallet = await prisma.wallets.create({
          data: {
            user_id: user.id,
            name: `Destination ${i}`,
            parent_wallet_id: parent?.id,
          },
        });
        destinations.push(wallet.id);
      }
      const sample: Sample = {
        totalMs: 0,
        queryDurationMs: 0,
        statements: 0,
        operations: 0,
        transfers: [],
        categories: {
          SELECT: 0,
          INSERT: 0,
          UPDATE: 0,
          TRANSACTION: 0,
          OTHER: 0,
        },
      };
      active = sample;
      const start = performance.now();
      let result: Awaited<ReturnType<AllocationService['create']>>;
      try {
        result = await service.create(user.id, {
          source_wallet_id: source.id,
          amount: count * 10,
          allocation_date: '2026-01-01',
          destinations: destinations.map((wallet_id) => ({
            wallet_id,
            amount: 10,
          })),
        });
      } finally {
        sample.totalMs = performance.now() - start;
        active = undefined;
      }
      const wallets = await prisma.wallets.findMany({
        where: { user_id: user.id },
      });
      const walletIds = [source.id, ...destinations];
      const allocationCount = await prisma.money_allocations.count({
        where: { user_id: user.id },
      });
      const transferCount = await prisma.transfers.count({
        where: { allocation_id: result.id, deleted_at: null },
      });
      const transactionCount = await prisma.transactions.count({
        where: { wallet_id: { in: walletIds }, deleted_at: null },
      });
      if (
        sample.transfers.length !== count ||
        (parent &&
          wallets
            .find((wallet) => wallet.id === parent.id)
            ?.balance.toString() !== '100') ||
        allocationCount !== 1 ||
        result.destinations.length !== count ||
        transferCount !== count ||
        transactionCount !== 2 * count ||
        wallets
          .find((wallet) => wallet.id === source.id)
          ?.balance.toString() !== String(100 - count * 10) ||
        destinations.some(
          (id) =>
            wallets.find((wallet) => wallet.id === id)?.balance.toString() !==
            '10',
        )
      ) {
        throw new Error('Benchmark integrity check failed');
      }
      if (explain) {
        type Explain = Array<{
          'QUERY PLAN': Array<{ 'Execution Time': number }>;
        }>;
        const eligibility = await prisma.$queryRaw<Explain>`
          EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
          SELECT id, name FROM wallets w WHERE w.id IN (${source.id}::uuid, ${destinations[0]}::uuid)
            AND w.user_id = ${user.id}::uuid AND w.deleted_at IS NULL AND w.is_active
            AND NOT EXISTS (SELECT 1 FROM wallets child WHERE child.parent_wallet_id = w.id
              AND child.deleted_at IS NULL AND child.is_active)
        `;
        const response = await prisma.$queryRaw<Explain>`
          EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
          SELECT id, to_wallet_id, amount FROM transfers
          WHERE allocation_id = ${result.id}::uuid AND deleted_at IS NULL ORDER BY created_at
        `;
        sample.plans = {
          representativeWalletLookupMs:
            eligibility[0]['QUERY PLAN'][0]['Execution Time'],
          representativeTransferReadMs:
            response[0]['QUERY PLAN'][0]['Execution Time'],
        };
      }
      return sample;
    } finally {
      active = undefined;
      if (userId) {
        const wallets = await prisma.wallets.findMany({
          where: { user_id: userId },
          select: { id: true },
        });
        const ids = wallets.map((wallet) => wallet.id);
        await prisma.transfers.deleteMany({
          where: { from_wallet_id: { in: ids } },
        });
        await prisma.transactions.deleteMany({
          where: { wallet_id: { in: ids } },
        });
        await prisma.money_allocations.deleteMany({
          where: { user_id: userId },
        });
        await prisma.wallets.deleteMany({ where: { user_id: userId } });
        await prisma.users.deleteMany({ where: { id: userId } });
      }
    }
  }

  try {
    await prisma.$connect();
    for (const parented of [false, true]) {
      for (const destinations of [1, 2, 4, 10]) {
        const samples: Sample[] = [];
        for (let iteration = 0; iteration < 12; iteration++) {
          const sample = await run(
            destinations,
            parented,
            delayMs === 0 && destinations === 4 && iteration >= 2,
          );
          if (iteration >= 2) samples.push(sample);
        }
        console.log(
          JSON.stringify({
            destinations,
            parented,
            artificialDelayPerOperationMs: delayMs,
            omitTransferIncludes,
            warmup: 2,
            measured: samples.length,
            statements: summary(samples.map((sample) => sample.statements)),
            prismaOperations: summary(
              samples.map((sample) => sample.operations),
            ),
            categories: samples[0].categories,
            transferMs: summary(
              samples.flatMap((sample) =>
                sample.transfers.map((transfer) => transfer.ms),
              ),
            ),
            transferQueries: samples[0].transfers[0].queries,
            postgresExecutionMs: Object.fromEntries(
              Object.keys(samples[0].plans ?? {}).map((key) => [
                key,
                summary(samples.map((sample) => sample.plans![key])),
              ]),
            ),
            totalMs: summary(samples.map((sample) => sample.totalMs)),
            queryDurationMs: summary(
              samples.map((sample) => sample.queryDurationMs),
            ),
          }),
        );
      }
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch(() => {
  console.error(
    'Allocation benchmark failed; no partial results should be treated as a complete baseline.',
  );
  process.exitCode = 1;
});
