import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { TransferService } from '../../transfer/transfer.service';
import { lockWalletsForBalanceWrite } from '../../wallet/wallet-write-lock';
import { AllocationService } from '../allocation.service';
import { CreateAllocationDto } from '../dto/create-allocation.dto';
import { claimAllocationJob } from './allocation-job-lease';
import {
  AllocationJobCommand,
  canRequestJobCommand,
} from './allocation-job-state';

const details = {
  source_wallet: { select: { name: true } },
  destinations: {
    orderBy: { position: 'asc' },
    include: { wallet: { select: { name: true } } },
  },
} satisfies Prisma.allocation_jobsInclude;
type Job = Prisma.allocation_jobsGetPayload<{ include: typeof details }>;

@Injectable()
export class AllocationJobService {
  private readonly logger = new Logger(AllocationJobService.name);
  constructor(
    private readonly db: PrismaService,
    private readonly allocation: AllocationService,
    private readonly transfers: TransferService,
  ) {}

  async start(
    userId: string,
    key: string | undefined,
    dto: CreateAllocationDto,
  ) {
    if (!key || !/^[a-zA-Z0-9_-]{1,128}$/.test(key))
      throw new BadRequestException('Invalid idempotency key');
    const values = this.allocation.toCreateValues(dto);
    const hash = createHash('sha256')
      .update(JSON.stringify(values))
      .digest('hex');
    const unique = {
      user_id_idempotency_key: { user_id: userId, idempotency_key: key },
    };
    try {
      const job = await this.db.$transaction(async (tx) => {
        const existing = await tx.allocation_jobs.findUnique({ where: unique });
        if (existing) return existing;
        const ids = [
          values.source_wallet_id,
          ...values.destinations.map((item) => item.wallet_id),
        ];
        await lockWalletsForBalanceWrite(tx, userId, ids);
        await this.allocation.assertEligibleWallets(tx, userId, ids);
        return tx.allocation_jobs.create({
          data: {
            user_id: userId,
            idempotency_key: key,
            request_hash: hash,
            source_wallet_id: values.source_wallet_id,
            amount: values.amount,
            allocation_date: new Date(values.allocation_date),
            note: values.note,
            destinations: {
              create: values.destinations.map((item, index) => ({
                wallet_id: item.wallet_id,
                amount: item.amount,
                position: index + 1,
              })),
            },
          },
        });
      });
      if (job.request_hash !== hash)
        throw new ConflictException('Key already used for another allocation');
      return { jobId: job.id };
    } catch (error) {
      if (
        !(error instanceof Prisma.PrismaClientKnownRequestError) ||
        error.code !== 'P2002'
      )
        throw error;
      const job = await this.db.allocation_jobs.findUnique({ where: unique });
      if (!job) throw error;
      if (job.request_hash !== hash)
        throw new ConflictException('Key already used for another allocation');
      return { jobId: job.id };
    }
  }

  async list(userId: string) {
    const jobs = await this.db.allocation_jobs.findMany({
      where: { user_id: userId },
      include: details,
      orderBy: { created_at: 'desc' },
    });
    return jobs.map((job) => this.response(job));
  }

  async get(userId: string, id: string) {
    const job = await this.db.allocation_jobs.findFirst({
      where: { id, user_id: userId },
      include: details,
    });
    if (!job) throw new NotFoundException('Allocation job not found');
    return this.response(job);
  }

  private response(job: Job) {
    const total = (state: 'completed' | 'pending') =>
      job.destinations.reduce(
        (sum, item) => (item.state === state ? sum.plus(item.amount) : sum),
        new Prisma.Decimal(0),
      ).toFixed(2);
    return {
      id: job.id,
      state: job.state,
      amount: job.amount,
      completedAmount: total('completed'),
      pendingAmount: total('pending'),
      sourceName: job.source_wallet.name,
      createdAt: job.created_at,
      failureCode: job.failure_code,
      destinations: job.destinations.map((item) => ({
        position: item.position,
        name: item.wallet.name,
        amount: item.amount,
        state: item.state,
      })),
    };
  }

  private async locked(
    tx: Prisma.TransactionClient,
    id: string,
    userId?: string,
  ) {
    const owner = userId
      ? Prisma.sql`AND user_id = ${userId}::uuid`
      : Prisma.empty;
    const [row] = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM allocation_jobs WHERE id = ${id}::uuid ${owner} FOR UPDATE
    `;
    if (!row) throw new NotFoundException('Allocation job not found');
    return tx.allocation_jobs.findUniqueOrThrow({
      where: { id },
      include: details,
    });
  }

  async processNext() {
    const lease = await claimAllocationJob(this.db);
    if (!lease) return false;
    const { id, lease_token } = lease;
    if (lease.state === 'reversing') {
      await this.reverseAll(lease.user_id, id, lease_token);
      return true;
    }
    try {
      await this.db.$transaction(async (tx) => {
        const job = await this.locked(tx, id);
        if (job.state !== 'running' || job.lease_token !== lease_token) return;
        const pending = job.destinations.filter(
          (item) => item.state === 'pending',
        );
        const item = pending[0];
        if (item) {
          await lockWalletsForBalanceWrite(tx, job.user_id, [
            job.source_wallet_id,
            item.wallet_id,
          ]);
          const transfer = await this.transfers.createInTransaction(
            tx,
            job.user_id,
            {
              from_wallet_id: job.source_wallet_id,
              to_wallet_id: item.wallet_id,
              amount: item.amount,
              transfer_date: job.allocation_date.toISOString().slice(0, 10),
              note: job.note,
            },
          );
          await tx.allocation_job_destinations.update({
            where: { id: item.id },
            data: { state: 'completed', transfer_id: transfer.id },
          });
        }
        await tx.allocation_jobs.update({
          where: { id },
          data: {
            state: pending.length > 1 ? 'queued' : 'completed',
            lease_token: null,
            lease_expires_at: null,
          },
        });
      });
    } catch (error) {
      const code =
        error instanceof BadRequestException
          ? 'insufficient_balance'
          : error instanceof NotFoundException ||
              error instanceof ConflictException
            ? 'wallet_unavailable'
            : 'processing_failed';
      const prismaCode =
        error instanceof Prisma.PrismaClientKnownRequestError
          ? error.code
          : undefined;
      this.logger.warn({
        event: 'allocation_job_failed',
        jobId: id,
        code,
        prismaCode,
      });
      await this.db.allocation_jobs.updateMany({
        where: { id, state: 'running', lease_token },
        data: {
          state: 'failed',
          failure_code: code,
          lease_token: null,
          lease_expires_at: null,
        },
      });
    }
    return true;
  }

  async command(userId: string, id: string, command: AllocationJobCommand) {
    await this.db.$transaction(async (tx) => {
      const job = await this.locked(tx, id, userId);
      if (!canRequestJobCommand(job.state, command)) return;
      if (command !== 'resume') {
        await tx.allocation_job_destinations.updateMany({
          where: { job_id: id, state: 'pending' },
          data: { state: 'cancelled' },
        });
      }
      await tx.allocation_jobs.update({
        where: { id },
        data: {
          state:
            command === 'resume'
              ? 'queued'
              : command === 'reverse_all'
                ? 'reversing'
                : 'cancelled_remaining',
          lease_token: null,
          lease_expires_at: null,
          failure_code: null,
          remaining_cancelled_at:
            command === 'resume'
              ? undefined
              : (job.remaining_cancelled_at ?? new Date()),
        },
      });
    });
    return this.get(userId, id);
  }

  private async reverseAll(userId: string, id: string, token: string) {
    try {
      await this.db.$transaction(async (tx) => {
        const job = await this.locked(tx, id, userId);
        if (job.state !== 'reversing' || job.lease_token !== token) return;
        const items = job.destinations.filter(
          (item) => item.state === 'completed',
        );
        if (items.length) {
          const ids = [
            job.source_wallet_id,
            ...items.map((item) => item.wallet_id),
          ];
          await lockWalletsForBalanceWrite(tx, userId, ids);
          const transfers = await tx.transfers.findMany({
            where: {
              id: { in: items.map((item) => item.transfer_id!) },
              deleted_at: null,
            },
          });
          if (
            transfers.length !== items.length ||
            items.some((item) => {
              const transfer = transfers.find(
                (row) => row.id === item.transfer_id,
              );
              return (
                !transfer ||
                transfer.from_wallet_id !== job.source_wallet_id ||
                transfer.to_wallet_id !== item.wallet_id ||
                !transfer.amount.equals(item.amount) ||
                !transfer.from_transaction_id ||
                !transfer.to_transaction_id
              );
            })
          )
            throw new ConflictException('Allocation records are unavailable');
          const wallets = await tx.wallets.findMany({
            where: { id: { in: ids } },
            select: { id: true, parent_wallet_id: true },
          });
          const parents = new Map(
            wallets.map((wallet) => [wallet.id, wallet.parent_wallet_id]),
          );
          const changes = new Map<string, Prisma.Decimal>();
          const add = (wallet: string, amount: Prisma.Decimal) => {
            for (const target of [wallet, parents.get(wallet)]) {
              if (target)
                changes.set(
                  target,
                  (changes.get(target) ?? new Prisma.Decimal(0)).plus(amount),
                );
            }
          };
          for (const item of items) {
            add(job.source_wallet_id, item.amount);
            add(item.wallet_id, item.amount.negated());
          }
          const now = new Date();
          await tx.$executeRaw`
            UPDATE wallets w SET balance = w.balance + delta.amount, updated_at = ${now}
            FROM (VALUES ${Prisma.join([...changes].map(([wallet, amount]) => Prisma.sql`(${wallet}::uuid, ${amount}::numeric)`))}) AS delta(id, amount)
            WHERE w.id = delta.id AND delta.amount <> 0
          `;
          const ledger = await tx.transactions.updateMany({
            where: {
              id: {
                in: transfers.flatMap((row) => [
                  row.from_transaction_id!,
                  row.to_transaction_id!,
                ]),
              },
              deleted_at: null,
            },
            data: { deleted_at: now, updated_at: now },
          });
          if (ledger.count !== items.length * 2)
            throw new ConflictException('Allocation ledger is unavailable');
          await tx.transfers.updateMany({
            where: { id: { in: transfers.map((row) => row.id) } },
            data: { deleted_at: now, updated_at: now },
          });
          await tx.allocation_job_destinations.updateMany({
            where: { job_id: id, state: 'completed' },
            data: { state: 'reversed' },
          });
        }
        await tx.allocation_jobs.update({
          where: { id },
          data: {
            state: 'reversed',
            reversed_at: new Date(),
            failure_code: null,
            lease_token: null,
            lease_expires_at: null,
          },
        });
      });
    } catch (error) {
      const code =
        error instanceof NotFoundException || error instanceof ConflictException
          ? 'wallet_unavailable'
          : 'reversal_failed';
      this.logger.warn({
        event: 'allocation_job_reversal_failed',
        jobId: id,
        code,
      });
      await this.db.allocation_jobs.updateMany({
        where: { id, user_id: userId, state: 'reversing', lease_token: token },
        data: {
          state: 'reversal_failed',
          failure_code: code,
          lease_token: null,
          lease_expires_at: null,
        },
      });
    }
  }
}
