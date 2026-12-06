import { WalletService } from './wallet.service';
import { PrismaService } from '../prisma/prisma.service';

describe('wallet reads', () => {
  it('returns the stored balances without performing any writes', async () => {
    const wallets = [{ id: 'wallet', balance: 42 }];
    const prisma = {
      wallets: { findMany: jest.fn().mockResolvedValue(wallets) },
    };
    const service = new WalletService(prisma as unknown as PrismaService);
    await expect(service.findAll('user')).resolves.toEqual(wallets);
    expect(prisma.wallets.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.wallets.findMany).toHaveBeenCalledWith({
      where: { user_id: 'user', deleted_at: null },
      orderBy: { created_at: 'asc' },
    });
  });
});
