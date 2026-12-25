import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { AllocationService } from '../src/allocation/allocation.service';
import { AllocationJobService } from '../src/allocation/job/allocation-job.service';
import { AllocationEditJobService } from '../src/allocation/job/allocation-edit-job.service';
import { claimAllocationJob } from '../src/allocation/job/allocation-job-lease';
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
    await prisma.allocation_edit_job_steps.deleteMany({
      where: { job: { user_id: userId } },
    });
    await prisma.allocation_edit_jobs.deleteMany({
      where: { user_id: userId },
    });
    await prisma.allocation_job_destinations.deleteMany({
      where: { job: { user_id: userId } },
    });
    await prisma.allocation_jobs.deleteMany({ where: { user_id: userId } });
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
    pauseAt: (params: MiddlewareParams) => boolean = (params) =>
      params.action === 'queryRaw',
  ) {
    let contender: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
      const winner = await withPausedWriter(pauseAt, first, async () => {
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
      });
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

  it('commits edit steps individually, fails on insufficient funds, resumes without duplicate transfers and finalizes metadata', async () => {
    const edits = new AllocationEditJobService(
      prisma as PrismaService,
      allocation,
      transfer,
    );
    const history = await allocation.create(userId, values(2, 20));
    const dto = {
      ...values(2, 60),
      expected_updated_at: history.updated_at.toISOString(),
      note: 'edited',
    };
    const key = randomUUID();
    const result = await edits.start(userId, history.id, key, dto);
    if (!('editJobId' in result)) throw new Error('Expected edit job');
    const id = result.editJobId;
    expect(await edits.start(userId, history.id, key, dto)).toEqual({
      editJobId: id,
    });
    await edits.processNext();
    await edits.processNext();
    expect((await edits.get(userId, id)).state).toBe('failed');
    const partial = await allocation.findOne(userId, history.id);
    expect(partial.amount).toBe('80');
    expect(partial.note).toBeNull();
    await prisma.wallets.update({
      where: { id: sourceId },
      data: { balance: { increment: 20 } },
    });
    await edits.command(userId, id, 'resume');
    await edits.processNext();
    await edits.processNext();
    expect((await edits.get(userId, id)).state).toBe('completed');
    expect(await allocation.findOne(userId, history.id)).toMatchObject({
      amount: '120',
      note: 'edited',
    });
    expect(
      await prisma.transfers.count({
        where: { allocation_id: history.id, deleted_at: null },
      }),
    ).toBe(2);
  });

  it('restores the original transfer identities and balances on edit rollback', async () => {
    const edits = new AllocationEditJobService(
      prisma as PrismaService,
      allocation,
      transfer,
    );
    const history = await allocation.create(userId, values(2, 20));
    const result = await edits.start(userId, history.id, randomUUID(), {
      ...values(2, 30),
      expected_updated_at: history.updated_at.toISOString(),
    });
    if (!('editJobId' in result)) throw new Error('Expected edit job');
    await edits.processNext();
    await edits.command(userId, result.editJobId, 'reverse_all');
    await edits.processNext();
    expect((await edits.get(userId, result.editJobId)).state).toBe('reversed');
    const restored = await allocation.findOne(userId, history.id);
    expect(restored.destinations.map((d) => d.transfer_id).sort()).toEqual(
      history.destinations.map((d) => d.transfer_id).sort(),
    );
    expect(restored.amount).toBe('40');
    expect(
      (
        await prisma.wallets.findUniqueOrThrow({ where: { id: sourceId } })
      ).balance.toString(),
    ).toBe('60');
  });

  it('releases money first, permits a negative destination and cancels only remaining edit steps', async () => {
    const edits = new AllocationEditJobService(
      prisma as PrismaService,
      allocation,
      transfer,
    );
    const history = await allocation.create(userId, values(2, 20));
    await prisma.wallets.update({
      where: { id: destinations[0] },
      data: { balance: 0 },
    });
    const result = await edits.start(userId, history.id, randomUUID(), {
      ...values(2),
      amount: 50,
      destinations: [
        { wallet_id: destinations[0], amount: 10 },
        { wallet_id: destinations[1], amount: 40 },
      ],
      expected_updated_at: history.updated_at.toISOString(),
    });
    if (!('editJobId' in result)) throw new Error('Expected edit job');
    await edits.processNext();
    await edits.command(userId, result.editJobId, 'cancel_remaining');
    expect((await edits.get(userId, result.editJobId)).state).toBe(
      'cancelled_remaining',
    );
    expect((await allocation.findOne(userId, history.id)).amount).toBe('30');
    expect(
      (
        await prisma.wallets.findUniqueOrThrow({
          where: { id: destinations[0] },
        })
      ).balance.toString(),
    ).toBe('-10');
  });

  it('keeps mixed sources after partial cancellation and duplicates from the actual sources', async () => {
    const edits = new AllocationEditJobService(
      prisma as PrismaService,
      allocation,
      transfer,
    );
    const jobs = new AllocationJobService(
      prisma as PrismaService,
      allocation,
      transfer,
    );
    const history = await allocation.create(userId, values(2, 10));
    const newSource = destinations[9];
    await prisma.wallets.update({
      where: { id: newSource },
      data: { balance: 100 },
    });
    const result = await edits.start(userId, history.id, randomUUID(), {
      ...values(2, 10),
      source_wallet_id: newSource,
      expected_updated_at: history.updated_at.toISOString(),
    });
    if (!('editJobId' in result)) throw new Error('Expected edit job');
    await edits.processNext();
    await edits.command(userId, result.editJobId, 'cancel_remaining');
    const partial = await allocation.findOne(userId, history.id);
    expect(
      new Set(partial.destinations.map((d) => d.source_wallet_id)),
    ).toEqual(new Set([sourceId, newSource]));
    const { jobId } = await jobs.start(userId, randomUUID(), {
      ...values(2, 10),
      destinations: partial.destinations.map((d) => ({
        wallet_id: d.wallet_id,
        source_wallet_id: d.source_wallet_id,
        amount: Number(d.amount),
      })),
    });
    await jobs.processNext();
    await jobs.processNext();
    expect((await jobs.get(userId, jobId)).state).toBe('completed');
    const duplicate = await prisma.allocation_jobs.findUniqueOrThrow({
      where: { id: jobId },
      include: { allocation: { include: { transfers: true } } },
    });
    expect(
      new Set(duplicate.allocation?.transfers.map((t) => t.from_wallet_id)),
    ).toEqual(new Set([sourceId, newSource]));
  });

  it('keeps zero history visible after removing the last original destination, then permits deletion', async () => {
    const edits = new AllocationEditJobService(
      prisma as PrismaService,
      allocation,
      transfer,
    );
    const jobs = new AllocationJobService(
      prisma as PrismaService,
      allocation,
      transfer,
    );
    const history = await allocation.create(userId, values(1));
    const result = await edits.start(userId, history.id, randomUUID(), {
      ...values(1),
      destinations: [{ wallet_id: destinations[1], amount: 10 }],
      expected_updated_at: history.updated_at.toISOString(),
    });
    if (!('editJobId' in result)) throw new Error('Expected edit job');
    await edits.processNext();
    await edits.command(userId, result.editJobId, 'cancel_remaining');
    expect((await allocation.findAll(userId))[0]).toMatchObject({
      id: history.id,
      amount: '0',
      destinations: [],
    });
    const deletion = await jobs.deleteHistory(userId, history.id);
    await jobs.processNext();
    expect((await jobs.get(userId, deletion.jobId)).state).toBe('reversed');
    expect(await allocation.findAll(userId)).toEqual([]);
  });

  it('protects active edit wallets and history, reclaims a lease, and verifies parent balances', async () => {
    const edits = new AllocationEditJobService(
      prisma as PrismaService,
      allocation,
      transfer,
    );
    const jobs = new AllocationJobService(
      prisma as PrismaService,
      allocation,
      transfer,
    );
    const walletService = new WalletService(prisma as PrismaService);
    const parent = await prisma.wallets.create({
      data: { user_id: userId, name: 'Parent', balance: 100 },
    });
    await prisma.wallets.updateMany({
      where: { id: { in: [sourceId, ...destinations.slice(0, 2)] } },
      data: { parent_wallet_id: parent.id },
    });
    await prisma.transactions.create({
      data: {
        wallet_id: sourceId,
        name: 'Initial funding',
        type: 'income',
        amount: 100,
        transaction_date: new Date('2026-01-01'),
      },
    });
    const history = await allocation.create(userId, values(2, 10));
    const dto = {
      ...values(2, 20),
      expected_updated_at: history.updated_at.toISOString(),
    };
    const key = randomUUID();
    const [first, second] = await Promise.all([
      edits.start(userId, history.id, key, dto),
      edits.start(userId, history.id, key, dto),
    ]);
    if (!('editJobId' in first)) throw new Error('Expected edit job');
    expect(second).toEqual(first);
    await expect(
      edits.get(randomUUID(), first.editJobId),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(jobs.deleteHistory(userId, history.id)).rejects.toBeInstanceOf(
      ConflictException,
    );
    await expect(
      walletService.delete(userId, parent.id),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      walletService.delete(userId, destinations[0]),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      edits.start(userId, history.id, randomUUID(), dto),
    ).rejects.toBeInstanceOf(ConflictException);
    const claimed = await claimAllocationJob(prisma, true);
    expect(claimed?.id).toBe(first.editJobId);
    await prisma.allocation_edit_jobs.update({
      where: { id: first.editJobId },
      data: { lease_expires_at: new Date(0) },
    });
    await edits.processNext();
    await edits.processNext();
    await edits.processNext();
    expect((await edits.get(userId, first.editJobId)).state).toBe('completed');
    expect((await auditWalletBalances(observer, userId)).mismatched).toBe(0);
    expect(
      (
        await prisma.wallets.findUniqueOrThrow({ where: { id: parent.id } })
      ).balance.toString(),
    ).toBe('100');
  });

  it('rolls back an entire reversal on missing ledger state and allows retry after repair', async () => {
    const edits = new AllocationEditJobService(
      prisma as PrismaService,
      allocation,
      transfer,
    );
    const history = await allocation.create(userId, values(2, 10));
    const result = await edits.start(userId, history.id, randomUUID(), {
      ...values(2, 20),
      expected_updated_at: history.updated_at.toISOString(),
    });
    if (!('editJobId' in result)) throw new Error('Expected edit job');
    await edits.processNext();
    const old = await prisma.transfers.findUniqueOrThrow({
      where: { id: history.destinations[0].transfer_id },
    });
    await prisma.transactions.update({
      where: { id: old.from_transaction_id! },
      data: { deleted_at: null },
    });
    const before = await prisma.wallets.findMany({
      where: { user_id: userId },
      orderBy: { id: 'asc' },
      select: { id: true, balance: true },
    });
    await edits.command(userId, result.editJobId, 'reverse_all');
    await edits.processNext();
    expect((await edits.get(userId, result.editJobId)).state).toBe(
      'reversal_failed',
    );
    expect(
      await prisma.wallets.findMany({
        where: { user_id: userId },
        orderBy: { id: 'asc' },
        select: { id: true, balance: true },
      }),
    ).toEqual(before);
    await prisma.transactions.update({
      where: { id: old.from_transaction_id! },
      data: { deleted_at: old.deleted_at },
    });
    await edits.command(userId, result.editJobId, 'reverse_all');
    await edits.processNext();
    expect((await edits.get(userId, result.editJobId)).state).toBe('reversed');
  });

  it('keeps metadata-only changes synchronous and idempotent', async () => {
    const edits = new AllocationEditJobService(
      prisma as PrismaService,
      allocation,
      transfer,
    );
    const history = await allocation.create(userId, values(1));
    const dto = {
      note: 'metadata only',
      expected_updated_at: history.updated_at.toISOString(),
    };
    const key = randomUUID();
    const result = await edits.start(userId, history.id, key, dto);
    expect(result).toMatchObject({
      note: 'metadata only',
      destinations: history.destinations,
    });
    expect(await edits.start(userId, history.id, key, dto)).toEqual(result);
    expect(await edits.processNext()).toBe(false);
  });

  it.each([1, 4, 10])(
    'processes %i edit destinations with separate transactions',
    async (count) => {
      const edits = new AllocationEditJobService(
        prisma as PrismaService,
        allocation,
        transfer,
      );
      const history = await allocation.create(userId, values(count, 2));
      const result = await edits.start(userId, history.id, randomUUID(), {
        ...values(count, 3),
        expected_updated_at: history.updated_at.toISOString(),
      });
      if (!('editJobId' in result)) throw new Error('Expected edit job');
      const times: number[] = [];
      for (let i = 0; i <= count; i++) {
        const start = performance.now();
        await edits.processNext();
        times.push(Math.round(performance.now() - start));
      }
      expect((await edits.get(userId, result.editJobId)).state).toBe(
        'completed',
      );
      expect((await allocation.findOne(userId, history.id)).amount).toBe(
        String(count * 3),
      );
      console.log(
        `Edit destinations=${count} totalMs=${times.reduce((a, b) => a + b, 0)} maxStepMs=${Math.max(...times)}`,
      );
    },
  );

  it('stops midway and resumes once without duplicating committed transfers', async () => {
    const jobs = new AllocationJobService(
      prisma as PrismaService,
      allocation,
      transfer,
    );
    const key = randomUUID();
    const dto = values(3, 40);
    const { jobId } = await jobs.start(userId, key, dto);
    expect(await jobs.start(userId, key, dto)).toEqual({ jobId });
    await expect(jobs.start(userId, key, values(2))).rejects.toBeInstanceOf(
      ConflictException,
    );
    await jobs.processNext();
    await jobs.processNext();
    await jobs.processNext();
    expect((await jobs.get(userId, jobId)).state).toBe('failed');
    expect(
      (await jobs.get(userId, jobId)).destinations.map((item) => item.state),
    ).toEqual(['completed', 'completed', 'pending']);
    await prisma.wallets.update({
      where: { id: sourceId },
      data: { balance: { increment: 20 } },
    });
    await Promise.all([
      jobs.command(userId, jobId, 'resume'),
      jobs.command(userId, jobId, 'resume'),
    ]);
    await jobs.processNext();
    expect((await jobs.get(userId, jobId)).state).toBe('completed');
    expect(
      await prisma.transfers.count({ where: { from_wallet_id: sourceId } }),
    ).toBe(3);
  });

  it('edits a partially cancelled history atomically and only reverses its current transfers', async () => {
    const jobs = new AllocationJobService(
      prisma as PrismaService,
      allocation,
      transfer,
    );
    const { jobId } = await jobs.start(userId, randomUUID(), values(2));
    await jobs.processNext();
    await jobs.command(userId, jobId, 'cancel_remaining');
    const [history] = await allocation.findAll(userId);
    expect(history).toMatchObject({
      job_id: jobId,
      job_state: 'cancelled_remaining',
    });
    expect(history.destinations).toHaveLength(1);
    const replacement = {
      ...values(1),
      destinations: [{ wallet_id: destinations[1], amount: values(1).amount }],
    };
    await expect(
      allocation.update(userId, history.id, {
        ...replacement,
        expected_updated_at: new Date(0).toISOString(),
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    await expect(
      allocation.update(userId, history.id, {
        ...replacement,
        amount: 500,
        destinations: [{ wallet_id: destinations[1], amount: 500 }],
        expected_updated_at: history.updated_at.toISOString(),
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect((await allocation.findOne(userId, history.id)).destinations).toEqual(
      history.destinations,
    );
    const edited = await allocation.update(userId, history.id, {
      ...replacement,
      expected_updated_at: history.updated_at.toISOString(),
    });
    expect(edited.destinations[0].wallet_id).toBe(destinations[1]);
    await jobs.command(userId, jobId, 'reverse_all');
    await jobs.processNext();
    expect(await allocation.findAll(userId)).toEqual([]);
    expect(
      await prisma.transfers.count({
        where: { allocation_id: history.id, deleted_at: null },
      }),
    ).toBe(0);
  });

  it('reverses the updated transfers when editing locks legacy history before deletion', async () => {
    const jobs = new AllocationJobService(
      prisma as PrismaService,
      allocation,
      transfer,
    );
    const history = await allocation.create(userId, values(1));
    const results = await race(
      () =>
        allocation.update(userId, history.id, {
          ...values(1),
          destinations: [{ wallet_id: destinations[1], amount: 10 }],
        }),
      () => jobs.deleteHistory(userId, history.id),
    );
    expect(results[0].status).toBe('fulfilled');
    expect(results[1].status).toBe('fulfilled');
    const job = await prisma.allocation_jobs.findUniqueOrThrow({
      where: { allocation_id: history.id },
    });
    await jobs.processNext();
    expect((await jobs.get(userId, job.id)).state).toBe('reversed');
    expect(
      await prisma.transfers.count({
        where: { allocation_id: history.id, deleted_at: null },
      }),
    ).toBe(0);
    expect(
      (
        await prisma.wallets.findUniqueOrThrow({ where: { id: sourceId } })
      ).balance.toString(),
    ).toBe('100');
  });

  it('serializes legacy deletion against concurrent editing', async () => {
    const jobs = new AllocationJobService(
      prisma as PrismaService,
      allocation,
      transfer,
    );
    const history = await allocation.create(userId, values(1));
    const results = await race(
      () => jobs.deleteHistory(userId, history.id),
      () => allocation.update(userId, history.id, { note: 'concurrent edit' }),
    );
    expect(results[0].status).toBe('fulfilled');
    expect(results[1].status).toBe('rejected');
    await jobs.processNext();
    expect(
      await prisma.transfers.count({
        where: { allocation_id: history.id, deleted_at: null },
      }),
    ).toBe(0);
    expect(
      (
        await prisma.wallets.findUniqueOrThrow({ where: { id: sourceId } })
      ).balance.toString(),
    ).toBe('100');
  });

  it('does not allow another user to queue deletion of legacy history', async () => {
    const jobs = new AllocationJobService(
      prisma as PrismaService,
      allocation,
      transfer,
    );
    const history = await allocation.create(userId, values(1));
    await expect(
      jobs.deleteHistory(randomUUID(), history.id),
    ).rejects.toThrow();
    expect(
      await prisma.allocation_jobs.count({
        where: { allocation_id: history.id },
      }),
    ).toBe(0);
  });

  it('does not hide a legacy allocation if its transfer disappears after queueing', async () => {
    const jobs = new AllocationJobService(
      prisma as PrismaService,
      allocation,
      transfer,
    );
    const history = await allocation.create(userId, values(1));
    const { jobId } = await jobs.deleteHistory(userId, history.id);
    await prisma.transfers.updateMany({
      where: { allocation_id: history.id },
      data: { deleted_at: new Date() },
    });
    const before = await prisma.wallets.findUniqueOrThrow({
      where: { id: sourceId },
    });
    await jobs.processNext();
    expect((await jobs.get(userId, jobId)).state).toBe('reversal_failed');
    expect(
      (
        await prisma.wallets.findUniqueOrThrow({ where: { id: sourceId } })
      ).balance.equals(before.balance),
    ).toBe(true);
    expect(
      (
        await prisma.money_allocations.findUniqueOrThrow({
          where: { id: history.id },
        })
      ).deleted_at,
    ).toBeNull();
  });

  it('queues one legacy deletion and reverses once even with concurrent requests', async () => {
    const jobs = new AllocationJobService(
      prisma as PrismaService,
      allocation,
      transfer,
    );
    const history = await allocation.create(userId, values(1));
    const results = await Promise.allSettled([
      jobs.deleteHistory(userId, history.id),
      jobs.deleteHistory(userId, history.id),
    ]);
    const accepted = results.filter(
      (r): r is PromiseFulfilledResult<{ jobId: string; state: string }> =>
        r.status === 'fulfilled',
    );
    expect(accepted.length).toBeGreaterThan(0);
    const retry = await jobs.deleteHistory(userId, history.id);
    expect(accepted.every((r) => r.value.jobId === retry.jobId)).toBe(true);
    await jobs.processNext();
    expect((await jobs.get(userId, retry.jobId)).state).toBe('reversed');
    expect(
      await prisma.transfers.count({
        where: { allocation_id: history.id, deleted_at: null },
      }),
    ).toBe(0);
    expect((await jobs.deleteHistory(userId, history.id)).state).toBe(
      'reversed',
    );
  });

  it('hides cancellation before the first transfer without deleting the job', async () => {
    const jobs = new AllocationJobService(
      prisma as PrismaService,
      allocation,
      transfer,
    );
    const { jobId } = await jobs.start(userId, randomUUID(), values(2));
    await jobs.command(userId, jobId, 'cancel_remaining');
    expect(await allocation.findAll(userId)).toEqual([]);
    expect((await jobs.get(userId, jobId)).state).toBe('cancelled_remaining');
  });

  it('recovers an expired lease and reverses completed items even when the destination is short', async () => {
    const jobs = new AllocationJobService(
      prisma as PrismaService,
      allocation,
      transfer,
    );
    const { jobId } = await jobs.start(userId, randomUUID(), values(2));
    expect((await claimAllocationJob(prisma))?.id).toBe(jobId);
    expect(await claimAllocationJob(prisma)).toBeNull();
    await prisma.allocation_jobs.update({
      where: { id: jobId },
      data: { lease_expires_at: new Date(0) },
    });
    await jobs.processNext();
    const item = await prisma.allocation_job_destinations.findFirstOrThrow({
      where: { job_id: jobId, position: 1 },
    });
    await expect(
      transfer.delete(userId, item.transfer_id!),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(
      (await jobs.command(userId, jobId, 'cancel_remaining')).destinations.map(
        (row) => row.state,
      ),
    ).toEqual(['completed', 'cancelled']);
    await prisma.wallets.update({
      where: { id: destinations[0] },
      data: { balance: 0 },
    });
    expect((await jobs.command(userId, jobId, 'reverse_all')).state).toBe(
      'reversing',
    );
    await jobs.processNext();
    expect((await jobs.command(userId, jobId, 'reverse_all')).state).toBe(
      'reversed',
    );
    expect(
      (
        await prisma.wallets.findUniqueOrThrow({ where: { id: sourceId } })
      ).balance.toString(),
    ).toBe('100');
    expect(
      (
        await prisma.wallets.findUniqueOrThrow({
          where: { id: destinations[0] },
        })
      ).balance.toString(),
    ).toBe('-10');
    await expectNoActivePairedTransactions();
  });

  it('blocks wallet deletion during work and stops after the in-flight destination commits', async () => {
    const jobs = new AllocationJobService(
      prisma as PrismaService,
      allocation,
      transfer,
    );
    const wallets = new WalletService(prisma as PrismaService);
    const { jobId } = await jobs.start(userId, randomUUID(), values(2));
    await expect(jobs.get(randomUUID(), jobId)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(
      wallets.delete(userId, destinations[1]),
    ).rejects.toBeInstanceOf(BadRequestException);
    const results = await race(
      () => jobs.processNext(),
      () => jobs.command(userId, jobId, 'cancel_remaining'),
      (params) => params.model === 'transfers' && params.action === 'create',
    );
    expect(results.map((result) => result.status)).toEqual([
      'fulfilled',
      'fulfilled',
    ]);
    const stopped = await jobs.get(userId, jobId);
    expect(stopped.state).toBe('cancelled_remaining');
    expect(stopped.destinations.map((item) => item.state)).toEqual([
      'completed',
      'cancelled',
    ]);
    expect(await jobs.processNext()).toBe(false);
    expect(
      await prisma.transfers.count({
        where: { from_wallet_id: sourceId, deleted_at: null },
      }),
    ).toBe(1);
  });

  it('reverses no wallets if a destination was deleted after the job completed', async () => {
    const jobs = new AllocationJobService(
      prisma as PrismaService,
      allocation,
      transfer,
    );
    const { jobId } = await jobs.start(userId, randomUUID(), values(2));
    await jobs.processNext();
    await jobs.processNext();
    expect((await jobs.get(userId, jobId)).state).toBe('completed');
    await new WalletService(prisma as PrismaService).delete(
      userId,
      destinations[1],
    );
    await jobs.command(userId, jobId, 'reverse_all');
    await jobs.processNext();
    expect(await jobs.get(userId, jobId)).toMatchObject({
      state: 'reversal_failed',
      failureCode: 'wallet_unavailable',
    });
    const balances = await prisma.wallets.findMany({
      where: { id: { in: [sourceId, destinations[0]] } },
    });
    expect(
      balances.find((wallet) => wallet.id === sourceId)?.balance.toString(),
    ).toBe('80');
    expect(
      balances
        .find((wallet) => wallet.id === destinations[0])
        ?.balance.toString(),
    ).toBe('10');
  });

  async function seedSourceLedger(walletId = sourceId) {
    await prisma.transactions.create({
      data: {
        wallet_id: walletId,
        name: 'Opening balance',
        type: 'income',
        amount: 100,
        transaction_date: new Date('2026-01-01'),
      },
    });
  }

  async function expectTransfersMatchLedger(expectedCount: number) {
    const transfers = await prisma.transfers.findMany({
      where: { wallets_transfers_from_wallet_idTowallets: { user_id: userId } },
      include: {
        transactions_transfers_from_transaction_idTotransactions: true,
        transactions_transfers_to_transaction_idTotransactions: true,
      },
    });
    expect(transfers).toHaveLength(expectedCount);
    const ids = new Set<string>();
    for (const row of transfers) {
      const debit =
        row.transactions_transfers_from_transaction_idTotransactions;
      const credit = row.transactions_transfers_to_transaction_idTotransactions;
      expect(debit).toMatchObject({
        type: 'expense',
        wallet_id: row.from_wallet_id,
        amount: row.amount,
        deleted_at: null,
      });
      expect(credit).toMatchObject({
        type: 'income',
        wallet_id: row.to_wallet_id,
        amount: row.amount,
        deleted_at: null,
      });
      ids.add(debit!.id);
      ids.add(credit!.id);
    }
    expect(ids.size).toBe(expectedCount * 2);
    expect(
      await prisma.transactions.count({
        where: { wallets: { user_id: userId } },
      }),
    ).toBe(expectedCount * 2 + 2);
    expect((await auditWalletBalances(observer, userId)).mismatched).toBe(0);
    return transfers;
  }

  it.each([true, false])(
    'keeps a shared parent consistent (allocation first: %s)',
    async (allocationFirst) => {
      const parent = await prisma.wallets.create({
        data: { user_id: userId, name: 'Shared parent' },
      });
      const otherSource = destinations[2];
      await prisma.wallets.updateMany({
        where: { id: { in: destinations.slice(0, 2) } },
        data: { parent_wallet_id: parent.id },
      });
      await prisma.wallets.update({
        where: { id: otherSource },
        data: { balance: 100 },
      });
      await seedSourceLedger();
      await seedSourceLedger(otherSource);
      const allocate = () => allocation.create(userId, values(1));
      const move = () =>
        transfer.create(userId, {
          from_wallet_id: otherSource,
          to_wallet_id: destinations[1],
          amount: 20,
          transfer_date: '2026-01-01',
        });
      const [first, second] = allocationFirst
        ? [allocate, move]
        : [move, allocate];
      const results = await race(
        first,
        second,
        (params) =>
          params.model === 'wallets' &&
          params.action === 'update' &&
          (params.args as { where: { id: string } }).where.id === parent.id,
      );
      expect(results.map((result) => result.status)).toEqual([
        'fulfilled',
        'fulfilled',
      ]);
      const wallets = await prisma.wallets.findMany({
        where: { user_id: userId },
      });
      const balances = new Map(
        wallets.map((wallet) => [wallet.id, wallet.balance.toString()]),
      );
      expect(
        [sourceId, otherSource, ...destinations.slice(0, 2), parent.id].map(
          (id) => balances.get(id),
        ),
      ).toEqual(['90', '80', '10', '20', '30']);
      const transfers = await expectTransfersMatchLedger(2);
      expect(
        transfers.filter((row) => row.allocation_id !== null),
      ).toHaveLength(1);
      expect(
        await prisma.money_allocations.count({ where: { user_id: userId } }),
      ).toBe(1);
    },
  );

  it('commits opposing transfers after the second waits for wallet locks', async () => {
    const other = destinations[0];
    await prisma.wallets.update({
      where: { id: other },
      data: { balance: 100 },
    });
    await seedSourceLedger();
    await seedSourceLedger(other);
    const move = (from: string, to: string) =>
      transfer.create(userId, {
        from_wallet_id: from,
        to_wallet_id: to,
        amount: 10,
        transfer_date: '2026-01-01',
      });
    const results = await race(
      () => move(sourceId, other),
      () => move(other, sourceId),
    );
    for (const result of results) {
      if (result.status === 'rejected')
        throw new Error('Opposing transfer failed', { cause: result.reason });
    }
    await expectTransfersMatchLedger(2);
    const wallets = await prisma.wallets.findMany({
      where: { id: { in: [sourceId, other] } },
    });
    expect(wallets.map((wallet) => wallet.balance.toString())).toEqual([
      '100',
      '100',
    ]);
  });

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

  it('locks all destinations before either allocation writes', async () => {
    const [other, shared] = destinations;
    await prisma.wallets.update({
      where: { id: other },
      data: { balance: 100 },
    });
    await seedSourceLedger();
    await seedSourceLedger(other);
    const first = values(2);
    const second = {
      ...first,
      source_wallet_id: other,
      destinations: [
        { wallet_id: shared, amount: 10 },
        { wallet_id: sourceId, amount: 10 },
      ],
    };
    const results = await race(
      () => allocation.create(userId, first),
      () => allocation.create(userId, second),
    );
    expect(results.map((result) => result.status)).toEqual([
      'fulfilled',
      'fulfilled',
    ]);
    await expectTransfersMatchLedger(4);
  });

  it('reverses the old destination and credits the new destination', async () => {
    await seedSourceLedger();
    const created = await allocation.create(userId, values(1));
    await allocation.update(userId, created.id, {
      destinations: [{ wallet_id: destinations[1], amount: 10 }],
    });
    const wallets = await prisma.wallets.findMany({
      where: { user_id: userId },
    });
    const balances = new Map(
      wallets.map((wallet) => [wallet.id, wallet.balance.toString()]),
    );
    expect(
      [sourceId, ...destinations.slice(0, 2)].map((id) => balances.get(id)),
    ).toEqual(['90', '0', '10']);
    expect((await auditWalletBalances(observer, userId)).mismatched).toBe(0);
  });

  it('rejects a concurrent hierarchy change before writing any balances', async () => {
    const parent = await prisma.wallets.create({
      data: { user_id: userId, name: 'New parent' },
    });
    const result = await withPausedWriter(
      (params) => params.model === 'wallets' && params.action === 'findMany',
      () => allocation.create(userId, values(1)),
      async () => {
        await observer.wallets.update({
          where: { id: destinations[0] },
          data: { parent_wallet_id: parent.id },
        });
      },
    );
    expect(result.status === 'rejected' && result.reason).toBeInstanceOf(
      ConflictException,
    );
    expect(
      await prisma.money_allocations.count({ where: { user_id: userId } }),
    ).toBe(0);
    await expectNoActivePairedTransactions();
    expect(
      (
        await prisma.wallets.findUniqueOrThrow({ where: { id: sourceId } })
      ).balance.toString(),
    ).toBe('100');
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
