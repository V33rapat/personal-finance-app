import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { lockWalletsForBalanceWrite } from '../wallet/wallet-write-lock';
import { PrismaService } from '../prisma/prisma.service';
import {
  PrismaTransaction,
  TransferService,
  TransferValues,
} from '../transfer/transfer.service';
import { AllocationDestinationDto } from './dto/allocation-destination.dto';
import { CreateAllocationDto } from './dto/create-allocation.dto';
import { UpdateAllocationDto } from './dto/update-allocation.dto';
import { activeEditStates } from './job/allocation-edit-job-state';

const allocationInclude = {
  edit_jobs: {
    where: {
      state: { in: [...activeEditStates] },
    },
    select: { id: true, state: true },
    take: 1,
  },
  job: { select: { id: true, state: true, amount: true } },
  wallets_money_allocations_source_wallet_idTowallets: {
    select: { id: true, name: true },
  },
  transfers: {
    where: { deleted_at: null },
    orderBy: { created_at: 'asc' },
    include: {
      wallets_transfers_from_wallet_idTowallets: { select: { name: true } },
      wallets_transfers_to_wallet_idTowallets: {
        select: { id: true, name: true },
      },
    },
  },
} satisfies Prisma.money_allocationsInclude;

type AllocationRecord = Prisma.money_allocationsGetPayload<{
  include: typeof allocationInclude;
}>;

interface AllocationDestinationValues {
  wallet_id: string;
  source_wallet_id?: string;
  amount: Prisma.Decimal;
}

interface AllocationValues {
  source_wallet_id: string;
  amount: Prisma.Decimal;
  allocation_date: string;
  note: string | null;
  destinations: AllocationDestinationValues[];
}

type AllocationDestinationInput = Omit<AllocationDestinationDto, 'amount'> & {
  amount: Prisma.Decimal.Value;
};
type AllocationInput = Omit<CreateAllocationDto, 'amount' | 'destinations'> & {
  amount: Prisma.Decimal.Value;
  destinations: AllocationDestinationInput[];
};

interface CreateTiming {
  stages: Array<{ name: string; ms: number }>;
  failedStage?: string;
}

async function measure<T>(
  timing: CreateTiming,
  name: string,
  work: () => Promise<T>,
): Promise<T> {
  const start = performance.now();
  try {
    return await work();
  } catch (error) {
    timing.failedStage = name;
    throw error;
  } finally {
    timing.stages.push({ name, ms: Math.round(performance.now() - start) });
  }
}

@Injectable()
export class AllocationService {
  private readonly logger = new Logger(AllocationService.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly transferService: TransferService,
  ) {}

  async create(userId: string, dto: CreateAllocationDto) {
    const values = this.toCreateValues(dto);
    const timing: CreateTiming = { stages: [] };

    return this.runTransaction(
      'create',
      values.destinations.length,
      async (tx) => {
        const walletIds = [
          values.source_wallet_id,
          ...values.destinations.map((destination) => destination.wallet_id),
          ...values.destinations.flatMap((d) =>
            d.source_wallet_id ? [d.source_wallet_id] : [],
          ),
        ];
        await measure(timing, 'wallet_lock', () =>
          lockWalletsForBalanceWrite(tx, userId, walletIds),
        );
        await measure(timing, 'wallet_eligibility', () =>
          this.assertEligibleWallets(tx, userId, walletIds),
        );

        const allocation = await measure(timing, 'allocation_insert', () =>
          tx.money_allocations.create({
            data: {
              user_id: userId,
              source_wallet_id: values.source_wallet_id,
              amount: values.amount,
              allocation_date: this.toAllocationDate(values.allocation_date),
              note: values.note,
            },
          }),
        );

        await this.createTransfers(tx, userId, allocation.id, values, timing);

        return this.toResponse(
          await measure(timing, 'response_read', () =>
            this.findAllocationRecord(tx, userId, allocation.id),
          ),
        );
      },
      timing,
    );
  }

  async findAll(userId: string) {
    const allocations = await this.prisma.money_allocations.findMany({
      where: {
        user_id: userId,
        deleted_at: null,
        NOT: {
          job: { is: { state: 'cancelled_remaining' } },
          transfers: { none: { deleted_at: null } },
          edit_jobs: { none: {} },
        },
      },
      include: allocationInclude,
      orderBy: { allocation_date: 'desc' },
    });

    return allocations.map((allocation) => this.toResponse(allocation));
  }

  async findOne(userId: string, id: string) {
    return this.toResponse(
      await this.findAllocationRecord(this.prisma, userId, id),
    );
  }

  async update(userId: string, id: string, dto: UpdateAllocationDto) {
    return this.runTransaction('update', undefined, async (tx) => {
      await this.lockHistoryJob(tx, userId, id);
      await this.lockAllocation(tx, userId, id);
      const existing = await this.findAllocationRecord(tx, userId, id);
      if (existing.edit_jobs?.length)
        throw new ConflictException('Allocation edit is still running');
      if (
        existing.job &&
        (!['completed', 'cancelled_remaining'].includes(existing.job.state) ||
          !existing.transfers.length ||
          dto.expected_updated_at !== existing.updated_at.toISOString())
      )
        throw new ConflictException('Allocation changed or cannot be edited');
      const values = this.toUpdateValues(existing, dto);
      const affectsBalance = this.hasBalanceAffectingChanges(existing, values);
      const updatedAt = new Date();

      if (affectsBalance) {
        const walletIds = [
          values.source_wallet_id,
          ...values.destinations.map((destination) => destination.wallet_id),
        ];
        await lockWalletsForBalanceWrite(tx, userId, [
          ...walletIds,
          ...existing.transfers.flatMap((transfer) => [
            transfer.from_wallet_id,
            transfer.to_wallet_id,
          ]),
        ]);
        await this.assertEligibleWallets(tx, userId, walletIds);

        if (existing.job) {
          await this.replaceJobTransfers(
            tx,
            userId,
            existing,
            values,
            updatedAt,
          );
        } else {
          for (const transfer of existing.transfers) {
            await this.transferService.reverseAndSoftDeleteInTransaction(
              tx,
              userId,
              transfer,
              updatedAt,
            );
          }

          await this.createTransfers(tx, userId, id, values);
        }
      } else {
        for (const transfer of existing.transfers) {
          await this.transferService.updateMetadataInTransaction(
            tx,
            transfer,
            values.allocation_date,
            values.note,
            updatedAt,
          );
        }
      }

      await tx.money_allocations.update({
        where: { id },
        data: {
          source_wallet_id: values.source_wallet_id,
          amount: values.amount,
          allocation_date: this.toAllocationDate(values.allocation_date),
          note: values.note,
          updated_at: updatedAt,
        },
      });
      if (existing.job) {
        await tx.allocation_jobs.update({
          where: { id: existing.job.id },
          data: { state: 'completed' },
        });
      }

      return this.toResponse(await this.findAllocationRecord(tx, userId, id));
    });
  }

  async delete(userId: string, id: string) {
    return this.runTransaction('delete', undefined, async (tx) => {
      await this.lockHistoryJob(tx, userId, id);
      await this.lockAllocation(tx, userId, id);
      const existing = await this.findAllocationRecord(tx, userId, id);
      if (existing.edit_jobs?.length)
        throw new ConflictException('Allocation edit is still running');
      if (existing.job)
        throw new ConflictException('Reverse this allocation through its job');
      await lockWalletsForBalanceWrite(
        tx,
        userId,
        existing.transfers.flatMap((transfer) => [
          transfer.from_wallet_id,
          transfer.to_wallet_id,
        ]),
      );
      const deletedAt = new Date();

      for (const transfer of existing.transfers) {
        await this.transferService.reverseAndSoftDeleteInTransaction(
          tx,
          userId,
          transfer,
          deletedAt,
        );
      }

      await tx.money_allocations.update({
        where: { id },
        data: { deleted_at: deletedAt, updated_at: deletedAt },
      });

      return { id };
    });
  }

  private async lockHistoryJob(
    tx: PrismaTransaction,
    userId: string,
    id: string,
  ) {
    const job = await tx.allocation_jobs.findUnique({
      where: { allocation_id: id },
      select: { user_id: true },
    });
    if (job?.user_id !== userId) return;
    await tx.$queryRaw`SELECT id FROM allocation_jobs WHERE allocation_id = ${id}::uuid AND user_id = ${userId}::uuid FOR UPDATE`;
  }

  private async replaceJobTransfers(
    tx: PrismaTransaction,
    userId: string,
    existing: AllocationRecord,
    values: ReturnType<AllocationService['toUpdateValues']>,
    now: Date,
  ) {
    const ids = [
      ...new Set([
        values.source_wallet_id,
        ...values.destinations.map((d) => d.wallet_id),
        ...existing.transfers.flatMap((t) => [
          t.from_wallet_id,
          t.to_wallet_id,
        ]),
      ]),
    ];
    const wallets = await tx.wallets.findMany({
      where: { id: { in: ids } },
      select: { id: true, parent_wallet_id: true },
    });
    const parents = new Map(
      wallets.map((wallet) => [wallet.id, wallet.parent_wallet_id]),
    );
    const deltas = new Map<string, Prisma.Decimal>();
    const add = (id: string, delta: Prisma.Decimal) => {
      for (const target of [id, parents.get(id)]) {
        if (target)
          deltas.set(
            target,
            (deltas.get(target) ?? new Prisma.Decimal(0)).plus(delta),
          );
      }
    };
    for (const transfer of existing.transfers) {
      add(transfer.from_wallet_id, transfer.amount);
      add(transfer.to_wallet_id, transfer.amount.negated());
    }
    for (const destination of values.destinations) {
      add(values.source_wallet_id, destination.amount.negated());
      add(destination.wallet_id, destination.amount);
    }
    const changes = [...deltas].filter(([, amount]) => !amount.isZero());
    if (changes.length) {
      const count = await tx.$executeRaw`
        UPDATE wallets w SET balance = w.balance + d.amount, updated_at = ${now}
        FROM (VALUES ${Prisma.join(changes.map(([id, amount]) => Prisma.sql`(${id}::uuid, ${amount}::numeric)`))}) AS d(id, amount)
        WHERE w.id = d.id AND w.user_id = ${userId}::uuid AND w.deleted_at IS NULL
          AND (d.amount > 0 OR w.balance + d.amount >= 0)
      `;
      if (count !== changes.length)
        throw new BadRequestException(
          'Wallet balance is insufficient for this edit',
        );
    }
    const ledgerIds = existing.transfers
      .flatMap((t) => [t.from_transaction_id, t.to_transaction_id])
      .filter((id): id is string => !!id);
    const ledger = await tx.transactions.updateMany({
      where: { id: { in: ledgerIds }, deleted_at: null },
      data: { deleted_at: now, updated_at: now },
    });
    if (ledger.count !== existing.transfers.length * 2)
      throw new ConflictException('Allocation ledger is unavailable');
    await tx.transfers.updateMany({
      where: { id: { in: existing.transfers.map((t) => t.id) } },
      data: { deleted_at: now, updated_at: now },
    });
    for (const d of values.destinations) {
      await this.transferService.createInTransaction(
        tx,
        userId,
        {
          from_wallet_id: values.source_wallet_id,
          to_wallet_id: d.wallet_id,
          amount: d.amount,
          transfer_date: values.allocation_date,
          note: values.note,
        },
        existing.id,
        'already_applied',
      );
    }
  }

  private async createTransfers(
    tx: PrismaTransaction,
    userId: string,
    allocationId: string,
    values: AllocationValues,
    timing?: CreateTiming,
  ) {
    for (const [index, destination] of values.destinations.entries()) {
      const transferValues: TransferValues = {
        from_wallet_id: destination.source_wallet_id ?? values.source_wallet_id,
        to_wallet_id: destination.wallet_id,
        amount: destination.amount,
        transfer_date: values.allocation_date,
        note: values.note,
      };

      const create = () =>
        this.transferService.createInTransaction(
          tx,
          userId,
          transferValues,
          allocationId,
        );
      if (timing) await measure(timing, `transfer_${index + 1}`, create);
      else await create();
    }
  }

  private async lockAllocation(
    tx: PrismaTransaction,
    userId: string,
    id: string,
  ) {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM money_allocations
      WHERE id = ${id}::uuid AND user_id = ${userId}::uuid AND deleted_at IS NULL
      FOR UPDATE
    `;
    if (rows.length === 0) {
      throw new NotFoundException('Money allocation not found');
    }
  }

  private async runTransaction<T>(
    operation: 'create' | 'update' | 'delete',
    destinationCount: number | undefined,
    callback: (tx: PrismaTransaction) => Promise<T>,
    timing?: CreateTiming,
  ): Promise<T> {
    const start = performance.now();
    let callbackStart: number | undefined;
    let callbackEnd: number | undefined;
    let errorCode: string | undefined;
    let outcome = 'success';
    let callbackSucceeded = false;

    try {
      return await this.prisma.$transaction(async (tx) => {
        callbackStart = performance.now();
        try {
          const result = await callback(tx);
          callbackSucceeded = true;
          return result;
        } finally {
          callbackEnd = performance.now();
        }
      });
    } catch (error: unknown) {
      outcome = 'error';
      if (timing && !timing.failedStage) {
        timing.failedStage =
          callbackStart === undefined
            ? 'before_callback'
            : callbackSucceeded
              ? 'after_callback'
              : 'callback_other';
      }
      if (error instanceof Prisma.PrismaClientKnownRequestError) {
        errorCode = error.code;
      }
      throw error;
    } finally {
      const end = performance.now();
      this.logger.log(
        JSON.stringify({
          event: 'allocation_transaction',
          operation,
          outcome,
          destinationCount,
          totalMs: Math.round(end - start),
          waitMs:
            callbackStart === undefined
              ? undefined
              : Math.round(callbackStart - start),
          callbackMs:
            callbackStart === undefined || callbackEnd === undefined
              ? undefined
              : Math.round(callbackEnd - callbackStart),
          errorCode,
          ...(timing
            ? { stages: timing.stages, failedStage: timing.failedStage }
            : {}),
        }),
      );
    }
  }

  private async findAllocationRecord(
    client: PrismaService | PrismaTransaction,
    userId: string,
    id: string,
  ) {
    const allocation = await client.money_allocations.findFirst({
      where: { id, user_id: userId, deleted_at: null },
      include: allocationInclude,
    });

    if (!allocation) {
      throw new NotFoundException('Money allocation not found');
    }

    return allocation;
  }

  async assertEligibleWallets(
    tx: PrismaTransaction,
    userId: string,
    walletIds: string[],
  ) {
    const uniqueWalletIds = [...new Set(walletIds)];
    const wallets = await tx.wallets.findMany({
      where: {
        id: { in: uniqueWalletIds },
        user_id: userId,
        deleted_at: null,
        is_active: true,
      },
      select: { id: true },
    });

    if (wallets.length !== uniqueWalletIds.length) {
      throw new NotFoundException('Eligible wallet not found');
    }

    const activeSubWallet = await tx.wallets.findFirst({
      where: {
        parent_wallet_id: { in: uniqueWalletIds },
        deleted_at: null,
        is_active: true,
      },
      select: { id: true },
    });

    if (activeSubWallet) {
      throw new BadRequestException(
        'Please allocate money through an active sub-wallet.',
      );
    }
  }

  toCreateValues(dto: AllocationInput): AllocationValues {
    return this.validateValues({
      source_wallet_id: dto.source_wallet_id,
      amount: new Prisma.Decimal(dto.amount),
      allocation_date: dto.allocation_date,
      note: dto.note?.trim() || null,
      destinations: this.toDestinationValues(dto.destinations),
    });
  }

  private toUpdateValues(
    existing: AllocationRecord,
    dto: UpdateAllocationDto,
  ): AllocationValues {
    return this.validateValues({
      source_wallet_id: dto.source_wallet_id ?? existing.source_wallet_id,
      amount:
        dto.amount !== undefined
          ? new Prisma.Decimal(dto.amount)
          : new Prisma.Decimal(existing.amount),
      allocation_date:
        dto.allocation_date ??
        existing.allocation_date.toISOString().split('T')[0],
      note: dto.note !== undefined ? dto.note?.trim() || null : existing.note,
      destinations:
        dto.destinations !== undefined
          ? this.toDestinationValues(dto.destinations)
          : existing.transfers.map((transfer) => ({
              wallet_id: transfer.to_wallet_id,
              amount: new Prisma.Decimal(transfer.amount),
            })),
    });
  }

  private toDestinationValues(destinations: AllocationDestinationInput[]) {
    return destinations.map((destination) => ({
      wallet_id: destination.wallet_id,
      ...(destination.source_wallet_id
        ? { source_wallet_id: destination.source_wallet_id }
        : {}),
      amount: new Prisma.Decimal(destination.amount),
    }));
  }

  private validateValues(values: AllocationValues): AllocationValues {
    if (values.destinations.length < 1 || values.destinations.length > 10) {
      throw new BadRequestException(
        'Money allocation must have between 1 and 10 destinations',
      );
    }

    this.assertValidAmount(values.amount);

    const destinationIds = new Set<string>();
    const destinationTotal = values.destinations.reduce(
      (total, destination) => {
        if (
          destination.wallet_id ===
          (destination.source_wallet_id ?? values.source_wallet_id)
        ) {
          throw new BadRequestException(
            'Source wallet cannot also be a destination wallet',
          );
        }

        if (destinationIds.has(destination.wallet_id)) {
          throw new BadRequestException('Destination wallets must be unique');
        }

        destinationIds.add(destination.wallet_id);
        this.assertValidAmount(destination.amount);
        return total.plus(destination.amount);
      },
      new Prisma.Decimal(0),
    );

    if (!destinationTotal.equals(values.amount)) {
      throw new BadRequestException(
        'Destination amounts must equal the allocation amount',
      );
    }

    this.assertNotFutureDate(values.allocation_date);

    return values;
  }

  private assertValidAmount(amount: Prisma.Decimal) {
    if (!amount.isFinite() || amount.lessThanOrEqualTo(0)) {
      throw new BadRequestException('Amount must be greater than 0');
    }

    if (amount.decimalPlaces() > 2) {
      throw new BadRequestException('Amount can have at most 2 decimal places');
    }
  }

  private hasBalanceAffectingChanges(
    existing: AllocationRecord,
    values: AllocationValues,
  ) {
    if (existing.source_wallet_id !== values.source_wallet_id) {
      return true;
    }

    if (existing.transfers.length !== values.destinations.length) {
      return true;
    }

    const existingAmounts = new Map(
      existing.transfers.map((transfer) => [
        transfer.to_wallet_id,
        new Prisma.Decimal(transfer.amount),
      ]),
    );

    return values.destinations.some((destination) => {
      const existingAmount = existingAmounts.get(destination.wallet_id);
      return !existingAmount || !existingAmount.equals(destination.amount);
    });
  }

  private assertNotFutureDate(dateString: string) {
    const allocationDate = dateString.split('T')[0];
    const today = new Date().toISOString().split('T')[0];

    if (allocationDate > today) {
      throw new BadRequestException('Allocation date cannot be in the future');
    }
  }

  private toAllocationDate(value: string) {
    const date = new Date(value);

    if (Number.isNaN(date.getTime())) {
      throw new BadRequestException('Invalid allocation date');
    }

    return date;
  }

  private toResponse(allocation: AllocationRecord) {
    return {
      id: allocation.id,
      source_wallet_id: allocation.source_wallet_id,
      source_wallet_name:
        allocation.wallets_money_allocations_source_wallet_idTowallets.name,
      amount: allocation.job
        ? allocation.transfers
            .reduce(
              (sum, transfer) => sum.plus(transfer.amount),
              new Prisma.Decimal(0),
            )
            .toString()
        : allocation.amount.toString(),
      job_id: allocation.job?.id,
      job_state: allocation.job?.state,
      edit_job_id: allocation.edit_jobs?.[0]?.id,
      edit_job_state: allocation.edit_jobs?.[0]?.state,
      planned_amount: allocation.job?.amount.toString(),
      allocation_date: allocation.allocation_date,
      note: allocation.note,
      created_at: allocation.created_at,
      updated_at: allocation.updated_at,
      destinations: allocation.transfers.map((transfer) => ({
        transfer_id: transfer.id,
        wallet_id: transfer.to_wallet_id,
        source_wallet_id: transfer.from_wallet_id,
        source_wallet_name:
          transfer.wallets_transfers_from_wallet_idTowallets?.name,
        wallet_name: transfer.wallets_transfers_to_wallet_idTowallets.name,
        amount: transfer.amount.toString(),
      })),
    };
  }
}
