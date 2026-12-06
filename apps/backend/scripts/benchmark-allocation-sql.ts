import { randomUUID } from 'node:crypto';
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
  prisma.$on('query', (event) => {
    if (!active) return;
    active.statements++;
    active.queryDurationMs += event.duration;
    active.categories[categoryOf(event.query)]++;
  });
  const service = new AllocationService(
    prisma as PrismaService,
    new TransferService(prisma as PrismaService),
  );

  async function run(count: number): Promise<Sample> {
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
      const source = await prisma.wallets.create({
        data: { user_id: user.id, name: 'Source', balance: 100 },
      });
      const destinations: string[] = [];
      for (let i = 0; i < count; i++) {
        const wallet = await prisma.wallets.create({
          data: { user_id: user.id, name: `Destination ${i}` },
        });
        destinations.push(wallet.id);
      }
      const sample: Sample = {
        totalMs: 0,
        queryDurationMs: 0,
        statements: 0,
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
        allocationCount !== 1 ||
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
    for (const destinations of [1, 4, 10]) {
      const samples: Sample[] = [];
      for (let iteration = 0; iteration < 12; iteration++) {
        const sample = await run(destinations);
        if (iteration >= 2) samples.push(sample);
      }
      console.log(
        JSON.stringify({
          destinations,
          warmup: 2,
          measured: samples.length,
          statementCounts: samples.map((sample) => sample.statements),
          categories: samples.map((sample) => sample.categories),
          totalMs: summary(samples.map((sample) => sample.totalMs)),
          queryDurationMs: summary(
            samples.map((sample) => sample.queryDurationMs),
          ),
        }),
      );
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
