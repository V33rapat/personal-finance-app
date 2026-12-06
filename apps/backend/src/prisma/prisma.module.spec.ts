import { Injectable, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AllocationModule } from '../allocation/allocation.module';
import { AllocationService } from '../allocation/allocation.service';
import { TransferModule } from '../transfer/transfer.module';
import { TransferService } from '../transfer/transfer.service';
import { PrismaModule } from './prisma.module';
import { PrismaService } from './prisma.service';

@Injectable()
class FirstConsumer {
  constructor(readonly prisma: PrismaService) {}
}

@Injectable()
class SecondConsumer {
  constructor(readonly prisma: PrismaService) {}
}

@Module({
  imports: [PrismaModule],
  providers: [FirstConsumer],
  exports: [FirstConsumer],
})
class FirstModule {}

@Module({
  imports: [PrismaModule],
  providers: [SecondConsumer],
  exports: [SecondConsumer],
})
class SecondModule {}

class FakePrismaService {}

describe('PrismaModule', () => {
  it('shares one provider across importing modules', async () => {
    const module = await Test.createTestingModule({
      imports: [FirstModule, SecondModule],
    })
      .overrideProvider(PrismaService)
      .useClass(FakePrismaService)
      .compile();

    expect(module.get(FirstConsumer).prisma).toBe(
      module.get(SecondConsumer).prisma,
    );
    await module.close();
  });

  it('injects the same client into the real allocation and transfer modules', async () => {
    const module = await Test.createTestingModule({
      imports: [AllocationModule, TransferModule],
    })
      .overrideProvider(PrismaService)
      .useClass(FakePrismaService)
      .compile();

    const allocation = module.get(AllocationService);
    const transfer = module.get(TransferService);
    expect(Reflect.get(allocation, 'prisma')).toBe(
      Reflect.get(transfer, 'prisma'),
    );
    await module.close();
  });
});
