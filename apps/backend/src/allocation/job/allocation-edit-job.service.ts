import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, transfers } from '@prisma/client';
import { createHash } from 'node:crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { TransferService } from '../../transfer/transfer.service';
import { lockWalletsForBalanceWrite } from '../../wallet/wallet-write-lock';
import { AllocationService } from '../allocation.service';
import { UpdateAllocationDto } from '../dto/update-allocation.dto';
import {
  AllocationEditCommand,
  activeEditStates,
  canRequestEditCommand,
} from './allocation-edit-job-state';
import { claimAllocationJob } from './allocation-job-lease';

type Tx = Prisma.TransactionClient;
type Metadata = {
  source_wallet_id: string;
  allocation_date: string;
  note: string | null;
};
type Snapshot = Metadata & { transferIds: string[]; amount: string };
type Leg = {
  from_wallet_id: string;
  to_wallet_id: string;
  amount: Prisma.Decimal;
};
const include = {
  steps: {
    orderBy: { position: 'asc' },
  },
} satisfies Prisma.allocation_edit_jobsInclude;
type Job = Prisma.allocation_edit_jobsGetPayload<{ include: typeof include }>;

@Injectable()
export class AllocationEditJobService {
  private readonly logger = new Logger(AllocationEditJobService.name);
  constructor(
    private readonly db: PrismaService,
    private readonly allocations: AllocationService,
    private readonly transfers: TransferService,
  ) {}

  async start(
    userId: string,
    id: string,
    key: string | undefined,
    dto: UpdateAllocationDto,
  ) {
    const validKey = !!key && /^[a-zA-Z0-9_-]{1,128}$/.test(key);
    const hash = createHash('sha256')
      .update(JSON.stringify({ id, dto }))
      .digest('hex');
    const unique = {
      user_id_idempotency_key: { user_id: userId, idempotency_key: key ?? '' },
    };
    const result = await this.db
      .$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM allocation_jobs WHERE allocation_id = ${id}::uuid AND user_id = ${userId}::uuid FOR UPDATE`;
        const previous = validKey
          ? await tx.allocation_edit_jobs.findUnique({ where: unique })
          : null;
        if (previous) {
          if (previous.request_hash !== hash)
            throw new ConflictException('Idempotency key already used');
          if (
            previous.state === 'completed' &&
            !(await tx.allocation_edit_job_steps.count({
              where: { job_id: previous.id },
            }))
          )
            return null;
          return { editJobId: previous.id };
        }
        const history = await tx.money_allocations.findFirst({
          where: { id, user_id: userId, deleted_at: null },
          include: {
            job: true,
            transfers: {
              where: { deleted_at: null },
              orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
            },
          },
        });
        if (!history) throw new NotFoundException('Allocation not found');
        if (!validKey) throw new BadRequestException('Invalid idempotency key');
        const before: Snapshot = {
          source_wallet_id: history.source_wallet_id,
          allocation_date: history.allocation_date.toISOString().slice(0, 10),
          note: history.note,
          amount: history.amount.toString(),
          transferIds: history.transfers.map((t) => t.id),
        };
        const source = dto.source_wallet_id ?? history.source_wallet_id;
        const destinations =
          dto.destinations ??
          history.transfers.map((t) => ({
            wallet_id: t.to_wallet_id,
            amount: t.amount,
            source_wallet_id: dto.source_wallet_id ? source : t.from_wallet_id,
          }));
        const target = this.allocations.toCreateValues({
          source_wallet_id: source,
          amount:
            dto.amount ??
            destinations.reduce(
              (sum, d) => sum.plus(d.amount),
              new Prisma.Decimal(0),
            ),
          allocation_date: dto.allocation_date ?? before.allocation_date,
          note:
            dto.note === undefined
              ? (before.note ?? undefined)
              : (dto.note ?? undefined),
          destinations,
        });
        const old = new Map(history.transfers.map((t) => [t.to_wallet_id, t]));
        if (old.size !== history.transfers.length)
          throw new ConflictException('Duplicate allocation destinations');
        const desired = new Map(
          target.destinations.map((d) => [
            d.wallet_id,
            { source: d.source_wallet_id ?? source, amount: d.amount },
          ]),
        );
        const steps = [...new Set([...desired.keys(), ...old.keys()])]
          .flatMap((wallet_id) => {
            const a = old.get(wallet_id),
              b = desired.get(wallet_id);
            if (
              a &&
              b &&
              a.from_wallet_id === b.source &&
              a.amount.equals(b.amount)
            )
              return [];
            return [
              {
                wallet_id,
                before_transfer_id: a?.id,
                target_source_id: b?.source,
                target_amount: b?.amount,
                release:
                  !b ||
                  (!!a &&
                    a.from_wallet_id === b.source &&
                    a.amount.greaterThan(b.amount)),
              },
            ];
          })
          .sort((a, b) => Number(b.release) - Number(a.release));
        const metadata: Metadata = {
          source_wallet_id: source,
          allocation_date: target.allocation_date,
          note: target.note,
        };
        const lockHistory = async () => {
          await tx.$queryRaw`SELECT id FROM money_allocations WHERE id = ${id}::uuid AND user_id = ${userId}::uuid FOR UPDATE`;
          const duplicate = await tx.allocation_edit_jobs.findUnique({
            where: unique,
          });
          if (duplicate) {
            if (duplicate.request_hash !== hash)
              throw new ConflictException('Idempotency key already used');
            return duplicate;
          }
          const current = await tx.money_allocations.findFirst({
            where: { id, user_id: userId, deleted_at: null },
            select: { updated_at: true, job: { select: { state: true } } },
          });
          if (
            !current ||
            current.updated_at.toISOString() !== dto.expected_updated_at ||
            current.updated_at.getTime() !== history.updated_at.getTime() ||
            (current.job &&
              !['completed', 'cancelled_remaining'].includes(
                current.job.state,
              )) ||
            (await tx.allocation_edit_jobs.findFirst({
              where: {
                allocation_id: id,
                state: { in: [...activeEditStates] },
              },
            }))
          )
            throw new ConflictException(
              'Allocation changed or is still running',
            );
          return null;
        };
        if (!steps.length) {
          const duplicate = await lockHistory();
          if (duplicate)
            return duplicate.state === 'completed'
              ? null
              : { editJobId: duplicate.id };
          await this.updateMetadata(tx, id, metadata);
          await tx.allocation_edit_jobs.create({
            data: {
              allocation_id: id,
              user_id: userId,
              idempotency_key: key,
              request_hash: hash,
              state: 'completed',
              before_snapshot: before,
              target_snapshot: metadata,
              wallet_ids: [],
            },
          });
          return null;
        }
        const ids = [
          ...new Set([
            before.source_wallet_id,
            source,
            ...history.transfers.flatMap((t) => [
              t.from_wallet_id,
              t.to_wallet_id,
            ]),
            ...target.destinations.flatMap((d) => [
              d.source_wallet_id ?? source,
              d.wallet_id,
            ]),
          ]),
        ];
        await lockWalletsForBalanceWrite(tx, userId, ids);
        const duplicate = await lockHistory();
        if (duplicate) return { editJobId: duplicate.id };
        await this.allocations.assertEligibleWallets(
          tx,
          userId,
          target.destinations.flatMap((d) => [
            d.source_wallet_id ?? source,
            d.wallet_id,
          ]),
        );
        const parents = await tx.wallets.findMany({
          where: { id: { in: ids } },
          select: { parent_wallet_id: true },
        });
        const job = await tx.allocation_edit_jobs.create({
          data: {
            allocation_id: id,
            user_id: userId,
            idempotency_key: key,
            request_hash: hash,
            before_snapshot: before,
            target_snapshot: metadata,
            wallet_ids: [
              ...new Set([
                ...ids,
                ...parents.flatMap((w) =>
                  w.parent_wallet_id ? [w.parent_wallet_id] : [],
                ),
              ]),
            ],
            steps: {
              create: steps.map(
                (
                  {
                    wallet_id,
                    before_transfer_id,
                    target_source_id,
                    target_amount,
                  },
                  position,
                ) => ({
                  wallet_id,
                  before_transfer_id,
                  target_source_id,
                  target_amount,
                  position: position + 1,
                }),
              ),
            },
          },
        });
        return { editJobId: job.id };
      })
      .catch(async (error: unknown) => {
        if (
          !(error instanceof Prisma.PrismaClientKnownRequestError) ||
          error.code !== 'P2002' ||
          !validKey
        )
          throw error;
        const existing = await this.db.allocation_edit_jobs.findUnique({
          where: unique,
        });
        if (!existing)
          throw new ConflictException('An edit is already running');
        if (existing.request_hash !== hash)
          throw new ConflictException('Idempotency key already used');
        if (
          existing.state === 'completed' &&
          !(await this.db.allocation_edit_job_steps.count({
            where: { job_id: existing.id },
          }))
        )
          return null;
        return { editJobId: existing.id };
      });
    return result ?? this.allocations.findOne(userId, id);
  }

  private async locked(tx: Tx, id: string, userId: string) {
    const rows = await tx.$queryRaw<
      Array<{ id: string }>
    >`SELECT id FROM allocation_edit_jobs WHERE id = ${id}::uuid AND user_id = ${userId}::uuid FOR UPDATE`;
    if (!rows.length) throw new NotFoundException('Edit job not found');
    return tx.allocation_edit_jobs.findUniqueOrThrow({
      where: { id },
      include,
    });
  }

  async get(userId: string, id: string) {
    const job = await this.db.allocation_edit_jobs.findFirst({
      where: { id, user_id: userId },
      include: {
        steps: {
          orderBy: { position: 'asc' },
          include: {
            wallet: { select: { name: true } },
            before_transfer: {
              select: {
                amount: true,
                wallets_transfers_from_wallet_idTowallets: {
                  select: { name: true },
                },
              },
            },
            target_source: { select: { name: true } },
          },
        },
      },
    });
    if (!job) throw new NotFoundException('Edit job not found');
    return {
      id: job.id,
      allocationId: job.allocation_id,
      state: job.state,
      failureCode: job.failure_code,
      destinations: job.steps.map((s) => ({
        position: s.position,
        name: s.wallet.name,
        amount: s.target_amount?.toString() ?? '0',
        beforeAmount: s.before_transfer?.amount.toString() ?? '0',
        beforeSource:
          s.before_transfer?.wallets_transfers_from_wallet_idTowallets.name,
        targetSource: s.target_source?.name,
        state: s.state,
      })),
    };
  }

  async command(userId: string, id: string, command: AllocationEditCommand) {
    await this.db.$transaction(async (tx) => {
      const job = await this.locked(tx, id, userId);
      if (!canRequestEditCommand(job.state, command)) return;
      if (command === 'cancel_remaining')
        await tx.allocation_edit_job_steps.updateMany({
          where: { job_id: id, state: 'pending' },
          data: { state: 'cancelled' },
        });
      if (
        command === 'cancel_remaining' &&
        job.steps.some((s) => s.state === 'completed')
      )
        await tx.allocation_jobs.updateMany({
          where: {
            allocation_id: job.allocation_id,
            state: 'cancelled_remaining',
          },
          data: { state: 'completed' },
        });
      await tx.allocation_edit_jobs.update({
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
        },
      });
    });
    return this.get(userId, id);
  }

  async processNext() {
    const lease = await claimAllocationJob(this.db, true);
    if (!lease) return false;
    const start = performance.now();
    try {
      await this.db.$transaction(async (tx) => {
        const job = await this.locked(tx, lease.id, lease.user_id);
        if (job.lease_token !== lease.lease_token || job.state !== lease.state)
          return;
        if (job.state === 'reversing') {
          await this.reverse(tx, job);
          await this.finish(tx, job.id, 'reversed');
          return;
        }
        const step = job.steps.find((s) => s.state === 'pending');
        if (!step) {
          await this.updateMetadata(
            tx,
            job.allocation_id,
            job.target_snapshot as unknown as Metadata,
          );
          await tx.allocation_jobs.updateMany({
            where: {
              allocation_id: job.allocation_id,
              state: 'cancelled_remaining',
            },
            data: { state: 'completed' },
          });
          await this.finish(tx, job.id, 'completed');
          return;
        }
        const old = step.before_transfer_id
          ? await tx.transfers.findUniqueOrThrow({
              where: { id: step.before_transfer_id },
            })
          : null;
        if (old && (old.deleted_at || old.allocation_id !== job.allocation_id))
          throw new ConflictException('Original transfer unavailable');
        const next =
          step.target_source_id && step.target_amount
            ? {
                from_wallet_id: step.target_source_id,
                to_wallet_id: step.wallet_id,
                amount: step.target_amount,
              }
            : null;
        await this.applyDeltas(
          tx,
          job.user_id,
          old ? [old] : [],
          next ? [next] : [],
          next?.from_wallet_id,
        );
        if (old) await this.setDeleted(tx, [old], true);
        const metadata = job.before_snapshot as unknown as Snapshot;
        const created = next
          ? await this.transfers.createInTransaction(
              tx,
              job.user_id,
              {
                ...next,
                transfer_date: metadata.allocation_date,
                note: metadata.note,
              },
              job.allocation_id,
              'already_applied',
            )
          : null;
        await tx.allocation_edit_job_steps.update({
          where: { id: step.id },
          data: { state: 'completed', after_transfer_id: created?.id },
        });
        await this.refreshHistory(tx, job.allocation_id);
        await this.finish(tx, job.id, 'queued');
      });
    } catch (error) {
      const code =
        error instanceof BadRequestException
          ? 'insufficient_balance'
          : error instanceof ConflictException ||
              error instanceof NotFoundException
            ? 'wallet_unavailable'
            : 'processing_failed';
      this.logger.warn({
        event: 'allocation_edit_failed',
        jobId: lease.id,
        code,
        prismaCode:
          error instanceof Prisma.PrismaClientKnownRequestError
            ? error.code
            : undefined,
      });
      await this.db.allocation_edit_jobs.updateMany({
        where: { id: lease.id, lease_token: lease.lease_token },
        data: {
          state: lease.state === 'reversing' ? 'reversal_failed' : 'failed',
          failure_code: code,
          lease_token: null,
          lease_expires_at: null,
        },
      });
    } finally {
      this.logger.log({
        event: 'allocation_edit_step',
        jobId: lease.id,
        ms: Math.round(performance.now() - start),
      });
    }
    return true;
  }

  private async finish(
    tx: Tx,
    id: string,
    state: 'queued' | 'completed' | 'reversed',
  ) {
    await tx.allocation_edit_jobs.update({
      where: { id },
      data: {
        state,
        lease_token: null,
        lease_expires_at: null,
        failure_code: null,
      },
    });
  }

  private async applyDeltas(
    tx: Tx,
    userId: string,
    old: Leg[],
    next: Leg[],
    debitSource?: string,
  ) {
    const ids = [
      ...new Set(
        [...old, ...next].flatMap((t) => [t.from_wallet_id, t.to_wallet_id]),
      ),
    ];
    if (!ids.length) return;
    await lockWalletsForBalanceWrite(tx, userId, ids);
    if (debitSource)
      await this.allocations.assertEligibleWallets(tx, userId, ids);
    const wallets = await tx.wallets.findMany({
      where: { id: { in: ids } },
      select: { id: true, balance: true, parent_wallet_id: true },
    });
    const map = new Map(wallets.map((w) => [w.id, w]));
    const deltas = new Map<string, Prisma.Decimal>();
    const add = (id: string, amount: Prisma.Decimal) => {
      for (const target of [id, map.get(id)?.parent_wallet_id])
        if (target)
          deltas.set(
            target,
            (deltas.get(target) ?? new Prisma.Decimal(0)).plus(amount),
          );
    };
    for (const t of old) {
      add(t.from_wallet_id, t.amount);
      add(t.to_wallet_id, t.amount.negated());
    }
    for (const t of next) {
      add(t.from_wallet_id, t.amount.negated());
      add(t.to_wallet_id, t.amount);
    }
    if (debitSource) {
      const delta = deltas.get(debitSource) ?? new Prisma.Decimal(0);
      if (
        delta.isNegative() &&
        map.get(debitSource)!.balance.plus(delta).isNegative()
      )
        throw new BadRequestException('Insufficient source balance');
    }
    const changes = [...deltas].filter(([, amount]) => !amount.isZero());
    if (changes.length) {
      const count =
        await tx.$executeRaw`UPDATE wallets w SET balance = w.balance + d.amount, updated_at = now() FROM (VALUES ${Prisma.join(changes.map(([id, amount]) => Prisma.sql`(${id}::uuid, ${amount}::numeric)`))}) AS d(id, amount) WHERE w.id = d.id AND w.user_id = ${userId}::uuid AND w.deleted_at IS NULL`;
      if (count !== changes.length)
        throw new ConflictException('Wallet unavailable');
    }
  }

  private async setDeleted(tx: Tx, rows: transfers[], deleted: boolean) {
    if (!rows.length) return;
    const ids = rows
      .flatMap((t) => [t.from_transaction_id, t.to_transaction_id])
      .filter((id): id is string => !!id);
    const now = new Date(),
      filter = deleted ? null : { not: null },
      value = deleted ? now : null;
    const ledger = await tx.transactions.updateMany({
      where: { id: { in: ids }, deleted_at: filter },
      data: { deleted_at: value, updated_at: now },
    });
    const result = await tx.transfers.updateMany({
      where: { id: { in: rows.map((t) => t.id) }, deleted_at: filter },
      data: { deleted_at: value, updated_at: now },
    });
    if (ledger.count !== rows.length * 2 || result.count !== rows.length)
      throw new ConflictException('Allocation ledger unavailable');
  }

  private async refreshHistory(tx: Tx, id: string) {
    const rows = await tx.transfers.findMany({
      where: { allocation_id: id, deleted_at: null },
      orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
    });
    await tx.money_allocations.update({
      where: { id },
      data: {
        amount: rows.reduce(
          (sum, t) => sum.plus(t.amount),
          new Prisma.Decimal(0),
        ),
        source_wallet_id: rows[0]?.from_wallet_id,
        updated_at: new Date(),
      },
    });
    return rows;
  }

  private async updateMetadata(tx: Tx, id: string, metadata: Metadata) {
    const rows = await this.refreshHistory(tx, id);
    const ids = rows
      .flatMap((t) => [t.from_transaction_id, t.to_transaction_id])
      .filter((id): id is string => !!id);
    const date = new Date(metadata.allocation_date),
      now = new Date();
    const ledger = await tx.transactions.updateMany({
      where: { id: { in: ids }, deleted_at: null },
      data: { transaction_date: date, note: metadata.note, updated_at: now },
    });
    if (ledger.count !== rows.length * 2)
      throw new ConflictException('Allocation ledger unavailable');
    await tx.transfers.updateMany({
      where: { id: { in: rows.map((t) => t.id) }, deleted_at: null },
      data: { transfer_date: date, note: metadata.note, updated_at: now },
    });
    await tx.money_allocations.update({
      where: { id },
      data: { allocation_date: date, note: metadata.note, updated_at: now },
    });
  }

  private async reverse(tx: Tx, job: Job) {
    const snapshot = job.before_snapshot as unknown as Snapshot;
    const completed = job.steps.filter((s) => s.state === 'completed');
    const beforeIds = completed.flatMap((s) =>
      s.before_transfer_id ? [s.before_transfer_id] : [],
    );
    const afterIds = completed.flatMap((s) =>
      s.after_transfer_id ? [s.after_transfer_id] : [],
    );
    const rows = await tx.transfers.findMany({
      where: {
        allocation_id: job.allocation_id,
        OR: [{ id: { in: beforeIds } }, { deleted_at: null }],
      },
    });
    const before = rows.filter((t) => beforeIds.includes(t.id) && t.deleted_at);
    const after = rows.filter((t) => afterIds.includes(t.id) && !t.deleted_at);
    const expected = [
      ...snapshot.transferIds.filter((id) => !beforeIds.includes(id)),
      ...afterIds,
    ].sort();
    if (
      before.length !== beforeIds.length ||
      after.length !== afterIds.length ||
      JSON.stringify(
        rows
          .filter((t) => !t.deleted_at)
          .map((t) => t.id)
          .sort(),
      ) !== JSON.stringify(expected)
    )
      throw new ConflictException('Allocation changed during edit');
    await this.applyDeltas(tx, job.user_id, after, before);
    await this.setDeleted(tx, after, true);
    await this.setDeleted(tx, before, false);
    await this.refreshHistory(tx, job.allocation_id);
    await tx.money_allocations.update({
      where: { id: job.allocation_id },
      data: {
        source_wallet_id: snapshot.source_wallet_id,
        amount: new Prisma.Decimal(snapshot.amount),
        updated_at: new Date(),
      },
    });
    await tx.allocation_edit_job_steps.updateMany({
      where: { job_id: job.id, state: 'completed' },
      data: { state: 'reversed' },
    });
    await tx.allocation_edit_job_steps.updateMany({
      where: { job_id: job.id, state: 'pending' },
      data: { state: 'cancelled' },
    });
  }
}
