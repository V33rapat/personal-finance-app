import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { AllocationService } from '../src/allocation/allocation.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { TransferService } from '../src/transfer/transfer.service';
import { WalletService } from '../src/wallet/wallet.service';
import { auditWalletBalances } from './wallet-balance-audit';

const databaseUrl = process.env.ALLOCATION_TEST_DATABASE_URL;
const integration = databaseUrl ? describe : describe.skip;
type MiddlewareParams = Parameters<Parameters<PrismaClient['$use']>[0]>[0];

function validateTestDatabase(value: string): void {
  const url = new URL(value);
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    url.pathname !== '/walpaca_allocation_test' ||
    url.searchParams.has('host') ||
    url.searchParams.has('hostaddr')
  ) {
    throw new Error(
      'Integration tests require localhost database walpaca_allocation_test',
    );
  }
}

integration('allocation integration (dedicated local database)', () => {
  let prisma: PrismaClient;
  let allocation: AllocationService;
  let transfer: TransferService;
  let userId: string;
  let sourceId: string;
  let destinations: string[];
  let operationCount = 0;
  let observer: PrismaClient;
  let reader: PrismaClient;
  const readerActions: string[] = [];
  const sessionName = `allocation-test-${randomUUID()}`;
  let pauseAfter: ((params: MiddlewareParams) => Promise<void>) | undefined;

  beforeAll(async () => {
    validateTestDatabase(databaseUrl!);
    const url = new URL(databaseUrl!);
    url.searchParams.set('application_name', sessionName);
    url.searchParams.set('connection_limit', '2');
    prisma = new PrismaClient({ datasources: { db: { url: url.toString() } } });
    observer = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    reader = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    reader.$use((params, next) => {
      readerActions.push(params.action);
      return next(params) as Promise<unknown>;
    });
    prisma.$use(async (params, next) => {
      operationCount++;
      const result: unknown = await next(params);
      await pauseAfter?.(params);
      return result;
    });
    await prisma.$connect();
    transfer = new TransferService(prisma as PrismaService);
    allocation = new AllocationService(prisma as PrismaService, transfer);
  });

  beforeEach(async () => {
    const user = await prisma.users.create({
      data: {
        email: `allocation-test-${randomUUID()}@example.invalid`,
        password_hash: 'test',
        full_name: 'Integration test',
      },
    });
    userId = user.id;
    const source = await prisma.wallets.create({
      data: {
        user_id: userId,
        name: 'Source',
        balance: 100,
      },
    });
    sourceId = source.id;
    destinations = [];
    for (let i = 0; i < 10; i++) {
      const wallet = await prisma.wallets.create({
        data: {
          user_id: userId,
          name: `Destination ${i}`,
        },
      });
      destinations.push(wallet.id);
    }
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    if (!userId) return;
    const wallets = await prisma.wallets.findMany({
      where: { user_id: userId },
      select: { id: true },
    });
    const ids = wallets.map((wallet) => wallet.id);
    await prisma.transfers.deleteMany({
      where: { from_wallet_id: { in: ids } },
    });
    await prisma.transactions.deleteMany({ where: { wallet_id: { in: ids } } });
    await prisma.money_allocations.deleteMany({ where: { user_id: userId } });
    await prisma.wallets.deleteMany({ where: { user_id: userId } });
    await prisma.users.deleteMany({ where: { id: userId } });
    userId = '';
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    await observer?.$disconnect();
    await reader?.$disconnect();
  });

  async function awaitCondition(
    check: () => boolean | Promise<boolean>,
    message: string,
  ) {
    const deadline = performance.now() + 2000;
    do {
      if (await check()) return;
      await delay(10);
    } while (performance.now() < deadline);
    throw new Error(message);
  }

  async function withPausedWriter(
    matches: (params: MiddlewareParams) => boolean,
    write: () => Promise<unknown>,
    whilePaused: () => Promise<void>,
  ) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let paused = false;
    pauseAfter = async (params) => {
      if (!paused && matches(params)) {
        paused = true;
        await gate;
      }
    };
    const result = Promise.allSettled([write()]);
    try {
      await awaitCondition(() => paused, 'Writer did not reach pause point');
      await whilePaused();
    } finally {
      release();
      pauseAfter = undefined;
      await result;
    }
    return (await result)[0];
  }

  async function race(
    first: () => Promise<unknown>,
    second: () => Promise<unknown>,
  ) {
    let contender: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
      const winner = await withPausedWriter(
        (params) => params.action === 'queryRaw',
        first,
        async () => {
          contender = Promise.allSettled([second()]);
          await awaitCondition(async () => {
            const [row] = await observer.$queryRaw<Array<{ blocked: boolean }>>`
              SELECT EXISTS (
                SELECT 1 FROM pg_stat_activity waiter
                JOIN pg_stat_activity holder ON holder.pid = ANY(pg_blocking_pids(waiter.pid))
                WHERE waiter.application_name = ${sessionName}
                  AND holder.application_name = ${sessionName}
              ) AS blocked
            `;
            return row.blocked;
          }, 'PostgreSQL did not observe the contender waiting on the first transaction');
        },
      );
      return [winner, (await contender!)[0]] as const;
    } finally {
      await contender;
    }
  }

  function values(count: number, amount = 10) {
    return {
      source_wallet_id: sourceId,
      amount: count * amount,
      allocation_date: '2026-01-01',
      destinations: destinations
        .slice(0, count)
        .map((wallet_id) => ({ wallet_id, amount })),
    };
  }

  async function seedSourceLedger() {
    await prisma.transactions.create({
      data: {
        wallet_id: sourceId,
        name: 'Opening balance',
        type: 'income',
        amount: 100,
        transaction_date: new Date('2026-01-01'),
      },
    });
  }

  it('reports stale balances without repairing them on read', async () => {
    await seedSourceLedger();
    const stale = await prisma.wallets.update({
      where: { id: sourceId },
      data: { balance: 90 },
    });
    expect(await auditWalletBalances(observer, userId)).toEqual({
      checked: 11,
      mismatched: 1,
    });
    const wallets = await new WalletService(reader as PrismaService).findAll(
      userId,
    );
    expect(
      wallets.find((wallet) => wallet.id === sourceId)?.balance.toString(),
    ).toBe('90');
    expect(
      await prisma.wallets.findUniqueOrThrow({ where: { id: sourceId } }),
    ).toEqual(stale);
  });

  it('reads the committed snapshot without writing during an allocation', async () => {
    await seedSourceLedger();
    const parent = await prisma.wallets.create({
      data: { user_id: userId, name: 'Parent' },
    });
    await prisma.wallets.update({
      where: { id: destinations[0] },
      data: { parent_wallet_id: parent.id },
    });
    const walletService = new WalletService(reader as PrismaService);
    const result = await withPausedWriter(
      (params) =>
        params.model === 'money_allocations' && params.action === 'findFirst',
      () => allocation.create(userId, values(1)),
      async () => {
        readerActions.length = 0;
        const wallets = await walletService.findAll(userId);
        expect(readerActions).toEqual(['findMany']);
        expect(
          wallets.find((wallet) => wallet.id === sourceId)?.balance.toString(),
        ).toBe('100');
        expect(
          wallets.find((wallet) => wallet.id === parent.id)?.balance.toString(),
        ).toBe('0');
      },
    );
    expect(result.status).toBe('fulfilled');
    const balances = new Map(
      (await walletService.findAll(userId)).map((wallet) => [
        wallet.id,
        wallet.balance.toString(),
      ]),
    );
    expect([
      balances.get(sourceId),
      balances.get(destinations[0]),
      balances.get(parent.id),
    ]).toEqual(['90', '10', '10']);
    expect(await auditWalletBalances(observer, userId)).toEqual({
      checked: 12,
      mismatched: 0,
    });
  });

  async function expectNoActivePairedTransactions() {
    expect(
      await prisma.transactions.count({
        where: {
          wallet_id: { in: [sourceId, ...destinations] },
          deleted_at: null,
        },
      }),
    ).toBe(0);
  }

  it.each([1, 4, 10])(
    'creates %i transfers with matching records and balances',
    async (count) => {
      operationCount = 0;
      const result = await allocation.create(userId, values(count));
      console.log(
        `Allocation destinations=${count} prisma_operations=${operationCount}`,
      );
      expect(result.destinations).toHaveLength(count);
      expect(
        await prisma.transfers.count({ where: { allocation_id: result.id } }),
      ).toBe(count);
      expect(
        await prisma.transactions.count({
          where: { wallet_id: { in: [sourceId, ...destinations] } },
        }),
      ).toBe(count * 2);
      const wallets = await prisma.wallets.findMany({
        where: { user_id: userId },
      });
      expect(
        wallets.find((wallet) => wallet.id === sourceId)?.balance.toString(),
      ).toBe(String(100 - count * 10));
      for (const id of destinations.slice(0, count)) {
        expect(
          wallets.find((wallet) => wallet.id === id)?.balance.toString(),
        ).toBe('10');
      }
    },
  );

  it('rolls back all writes when a middle transfer fails', async () => {
    jest
      .spyOn(transfer, 'createInTransaction')
      .mockImplementationOnce((...args) =>
        new TransferService(prisma as PrismaService).createInTransaction(
          ...args,
        ),
      )
      .mockImplementationOnce(() =>
        Promise.reject(new Error('injected failure')),
      );
    await expect(allocation.create(userId, values(4))).rejects.toThrow(
      'injected failure',
    );
    expect(
      await prisma.money_allocations.count({ where: { user_id: userId } }),
    ).toBe(0);
    expect(
      await prisma.transfers.count({ where: { from_wallet_id: sourceId } }),
    ).toBe(0);
    expect(
      await prisma.transactions.count({
        where: { wallet_id: { in: [sourceId, ...destinations] } },
      }),
    ).toBe(0);
    const wallets = await prisma.wallets.findMany({
      where: { user_id: userId },
    });
    expect(
      wallets.find((wallet) => wallet.id === sourceId)?.balance.toString(),
    ).toBe('100');
    expect(
      wallets
        .filter((wallet) => wallet.id !== sourceId)
        .every((wallet) => wallet.balance.isZero()),
    ).toBe(true);
  });

  it('does not overspend when allocations run concurrently', async () => {
    const results = await Promise.allSettled([
      allocation.create(userId, values(4, 20)),
      allocation.create(userId, values(4, 20)),
    ]);
    expect(
      results.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(1);
    const rejected = results.find((result) => result.status === 'rejected');
    expect(rejected?.status === 'rejected' && rejected.reason).toBeInstanceOf(
      BadRequestException,
    );
    expect(
      (
        await prisma.wallets.findUniqueOrThrow({ where: { id: sourceId } })
      ).balance.toString(),
    ).toBe('20');
    expect(
      await prisma.money_allocations.count({ where: { user_id: userId } }),
    ).toBe(1);
    expect(
      await prisma.transfers.count({ where: { from_wallet_id: sourceId } }),
    ).toBe(4);
    expect(
      await prisma.transactions.count({
        where: { wallet_id: { in: [sourceId, ...destinations] } },
      }),
    ).toBe(8);
  });

  it('reverses an allocation at most once when deleted concurrently', async () => {
    await prisma.wallets.update({
      where: { id: destinations[0] },
      data: { balance: 100 },
    });
    const created = await allocation.create(userId, values(1));
    const results = await race(
      () => allocation.delete(userId, created.id),
      () => allocation.delete(userId, created.id),
    );
    expect(results[0].status).toBe('fulfilled');
    await expectNoActivePairedTransactions();
    expect(
      await prisma.money_allocations.count({
        where: { id: created.id, deleted_at: null },
      }),
    ).toBe(0);
    expect(
      await prisma.transfers.count({
        where: { allocation_id: created.id, deleted_at: null },
      }),
    ).toBe(0);
    expect(
      results.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(1);
    const rejected = results.find((result) => result.status === 'rejected');
    expect(rejected?.status === 'rejected' && rejected.reason).toBeInstanceOf(
      NotFoundException,
    );
    const wallets = await prisma.wallets.findMany({
      where: { user_id: userId },
    });
    expect(
      wallets.find((wallet) => wallet.id === sourceId)?.balance.toString(),
    ).toBe('100');
    expect(
      wallets
        .find((wallet) => wallet.id === destinations[0])
        ?.balance.toString(),
    ).toBe('100');
  });

  it('reverses a standalone transfer at most once when deleted concurrently', async () => {
    await prisma.wallets.update({
      where: { id: destinations[0] },
      data: { balance: 100 },
    });
    const created = await transfer.create(userId, {
      from_wallet_id: sourceId,
      to_wallet_id: destinations[0],
      amount: 10,
      transfer_date: '2026-01-01',
    });
    const results = await race(
      () => transfer.delete(userId, created.id),
      () => transfer.delete(userId, created.id),
    );
    expect(results[0].status).toBe('fulfilled');
    await expectNoActivePairedTransactions();
    expect(
      await prisma.transfers.count({
        where: { id: created.id, deleted_at: null },
      }),
    ).toBe(0);
    expect(
      results.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(1);
    const rejected = results.find((result) => result.status === 'rejected');
    expect(rejected?.status === 'rejected' && rejected.reason).toBeInstanceOf(
      NotFoundException,
    );
    const wallets = await prisma.wallets.findMany({
      where: { user_id: userId },
    });
    expect(
      wallets.find((wallet) => wallet.id === sourceId)?.balance.toString(),
    ).toBe('100');
    expect(
      wallets
        .find((wallet) => wallet.id === destinations[0])
        ?.balance.toString(),
    ).toBe('100');
  });

  it('keeps standalone transfer balances consistent across concurrent updates', async () => {
    const created = await transfer.create(userId, {
      from_wallet_id: sourceId,
      to_wallet_id: destinations[0],
      amount: 10,
      transfer_date: '2026-01-01',
    });
    const results = await Promise.allSettled([
      transfer.update(userId, created.id, { amount: 20 }),
      transfer.update(userId, created.id, { amount: 30 }),
    ]);
    expect(results.every((result) => result.status === 'fulfilled')).toBe(true);
    const final = await transfer.findOne(userId, created.id);
    const wallets = await prisma.wallets.findMany({
      where: { user_id: userId },
    });
    expect(
      wallets.find((wallet) => wallet.id === sourceId)?.balance.toNumber(),
    ).toBe(100 - final.amount.toNumber());
    expect(
      wallets
        .find((wallet) => wallet.id === destinations[0])
        ?.balance.toNumber(),
    ).toBe(final.amount.toNumber());
  });

  it('keeps balances consistent when the same allocation is updated concurrently', async () => {
    const created = await allocation.create(userId, values(1));
    const results = await Promise.allSettled([
      allocation.update(userId, created.id, values(1, 20)),
      allocation.update(userId, created.id, values(1, 30)),
    ]);
    expect(results.every((result) => result.status === 'fulfilled')).toBe(true);
    const final = await allocation.findOne(userId, created.id);
    const amount = Number(final.amount);
    const wallets = await prisma.wallets.findMany({
      where: { user_id: userId },
    });
    expect(
      wallets.find((wallet) => wallet.id === sourceId)?.balance.toNumber(),
    ).toBe(100 - amount);
    expect(
      wallets
        .find((wallet) => wallet.id === destinations[0])
        ?.balance.toNumber(),
    ).toBe(amount);
    expect(
      await prisma.transfers.count({
        where: { allocation_id: created.id, deleted_at: null },
      }),
    ).toBe(1);
  });

  it.each([true, false])(
    'restores balances in an update/delete race (update first: %s)',
    async (updateFirst) => {
      const created = await allocation.create(userId, values(1));
      const update = () => allocation.update(userId, created.id, values(1, 20));
      const remove = () => allocation.delete(userId, created.id);
      const [first, second] = await (updateFirst
        ? race(update, remove)
        : race(remove, update));
      expect(first.status).toBe('fulfilled');
      if (updateFirst) {
        expect(second.status).toBe('fulfilled');
      } else {
        expect(second.status === 'rejected' && second.reason).toBeInstanceOf(
          NotFoundException,
        );
      }
      expect(
        await prisma.money_allocations.count({
          where: { id: created.id, deleted_at: null },
        }),
      ).toBe(0);
      const wallets = await prisma.wallets.findMany({
        where: { user_id: userId },
      });
      expect(
        wallets.find((wallet) => wallet.id === sourceId)?.balance.toString(),
      ).toBe('100');
      expect(
        wallets
          .find((wallet) => wallet.id === destinations[0])
          ?.balance.toString(),
      ).toBe('0');
      expect(
        await prisma.transfers.count({
          where: { allocation_id: created.id, deleted_at: null },
        }),
      ).toBe(0);
      expect(
        await prisma.transactions.count({
          where: {
            wallet_id: { in: [sourceId, ...destinations] },
            deleted_at: null,
          },
        }),
      ).toBe(0);
    },
  );
});
