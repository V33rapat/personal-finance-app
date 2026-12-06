import { ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { lockWalletsForBalanceWrite } from './wallet-write-lock';

describe('lockWalletsForBalanceWrite', () => {
  const child = { id: 'child', parent_wallet_id: 'parent' };
  const parent = { id: 'parent', parent_wallet_id: null };

  function mocks(before: unknown[], locked: unknown[]) {
    const findMany = jest.fn().mockResolvedValue(before);
    const queryRaw = jest.fn().mockResolvedValue(locked);
    const tx = {
      wallets: { findMany },
      $queryRaw: queryRaw,
    } as unknown as Prisma.TransactionClient;
    return { tx, findMany, queryRaw };
  }

  it('binds unique IDs including parents and orders row locks in PostgreSQL', async () => {
    const { tx, findMany, queryRaw } = mocks([child, parent], [child, parent]);
    await lockWalletsForBalanceWrite(tx, 'user', ['child', 'parent', 'child']);
    expect(findMany).toHaveBeenCalledWith({
      where: {
        id: { in: ['child', 'parent'] },
        user_id: 'user',
        deleted_at: null,
      },
      select: { id: true, parent_wallet_id: true },
    });
    expect(queryRaw).toHaveBeenCalledTimes(1);
    const [strings, userId, ids] = queryRaw.mock.calls[0] as [
      TemplateStringsArray,
      string,
      Prisma.Sql,
    ];
    expect(strings.join('')).toContain('ORDER BY id');
    expect(strings.join('')).toContain('FOR NO KEY UPDATE');
    expect(userId).toBe('user');
    expect(ids.values).toEqual(['child', 'parent']);
  });

  it('rejects a wallet not owned by the user before locking', async () => {
    const { tx, queryRaw } = mocks([], []);
    await expect(
      lockWalletsForBalanceWrite(tx, 'user', ['other']),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it('rejects a changed parent rather than locking the new parent out of order', async () => {
    const { tx, queryRaw } = mocks(
      [child],
      [{ ...child, parent_wallet_id: 'new-parent' }, parent],
    );
    await expect(
      lockWalletsForBalanceWrite(tx, 'user', ['child']),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(queryRaw).toHaveBeenCalledTimes(1);
  });
});
