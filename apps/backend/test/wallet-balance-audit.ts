import { PrismaClient } from '@prisma/client';

export async function auditWalletBalances(
  prisma: PrismaClient,
  userId: string,
) {
  const [counts] = await prisma.$queryRaw<
    Array<{ checked: number; mismatched: number }>
  >`
    WITH own AS (
      SELECT w.id, w.parent_wallet_id, w.balance,
        COALESCE(SUM(CASE t.type WHEN 'income' THEN t.amount
                                WHEN 'expense' THEN -t.amount END), 0) AS net
      FROM wallets w
      LEFT JOIN transactions t ON t.wallet_id = w.id AND t.deleted_at IS NULL
      WHERE w.user_id = ${userId}::uuid AND w.deleted_at IS NULL
      GROUP BY w.id
    ), children AS (
      SELECT parent_wallet_id, SUM(net) AS net FROM own GROUP BY parent_wallet_id
    )
    SELECT COUNT(*)::int AS checked,
      COUNT(*) FILTER (WHERE own.balance <> own.net + COALESCE(children.net, 0))::int AS mismatched
    FROM own LEFT JOIN children ON children.parent_wallet_id = own.id
  `;
  return counts;
}
