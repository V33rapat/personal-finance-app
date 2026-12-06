import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

type PrismaTransaction = Parameters<
  Parameters<PrismaService['$transaction']>[0]
>[0];

type BalanceValue = Prisma.Decimal | number | string;

export async function applyWalletBalanceDelta(
  tx: PrismaTransaction,
  walletId: string,
  delta: BalanceValue,
) {
  const balanceDelta = new Prisma.Decimal(delta);

  if (balanceDelta.isZero()) {
    return;
  }

  const wallet = await tx.wallets.update({
    where: { id: walletId },
    data: {
      balance: { increment: balanceDelta },
      updated_at: new Date(),
    },
    select: { parent_wallet_id: true },
  });

  if (!wallet.parent_wallet_id) {
    return;
  }

  await tx.wallets.update({
    where: { id: wallet.parent_wallet_id },
    data: {
      balance: { increment: balanceDelta },
      updated_at: new Date(),
    },
  });
}

export async function applyParentWalletBalanceDelta(
  tx: PrismaTransaction,
  walletId: string,
  delta: BalanceValue,
) {
  const balanceDelta = new Prisma.Decimal(delta);

  if (balanceDelta.isZero()) {
    return;
  }

  const wallet = await tx.wallets.findUnique({
    where: { id: walletId },
    select: { parent_wallet_id: true },
  });

  if (!wallet?.parent_wallet_id) {
    return;
  }

  await tx.wallets.update({
    where: { id: wallet.parent_wallet_id },
    data: {
      balance: { increment: balanceDelta },
      updated_at: new Date(),
    },
  });
}
