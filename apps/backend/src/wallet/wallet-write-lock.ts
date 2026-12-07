import { ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

type WalletLink = { id: string; parent_wallet_id: string | null };

export async function lockWalletsForBalanceWrite(
  tx: Prisma.TransactionClient,
  userId: string,
  walletIds: readonly string[],
): Promise<void> {
  const directIds = [...new Set(walletIds)];
  if (!directIds.length) return;

  const before = await tx.wallets.findMany({
    where: { id: { in: directIds }, user_id: userId, deleted_at: null },
    select: { id: true, parent_wallet_id: true },
  });
  if (before.length !== directIds.length) {
    throw new NotFoundException('Wallet not found');
  }

  const ids = new Set(directIds);
  for (const wallet of before) {
    if (wallet.parent_wallet_id) ids.add(wallet.parent_wallet_id);
  }
  const locked = await tx.$queryRaw<WalletLink[]>`
    SELECT id, parent_wallet_id FROM wallets
    WHERE user_id = ${userId}::uuid AND deleted_at IS NULL
      AND id IN (${Prisma.join([...ids].map((id) => Prisma.sql`${id}::uuid`))})
    ORDER BY id
    FOR NO KEY UPDATE
  `;
  const byId = new Map(locked.map((wallet) => [wallet.id, wallet]));
  if (
    before.some((wallet) => {
      const current = byId.get(wallet.id);
      return current && current.parent_wallet_id !== wallet.parent_wallet_id;
    })
  ) {
    throw new ConflictException(
      'Wallet hierarchy changed during the operation',
    );
  }
  if (byId.size !== ids.size) throw new NotFoundException('Wallet not found');
}
