import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { PrismaModule } from '../prisma/prisma.module';
import { TransferModule } from '../transfer/transfer.module';
import { AllocationController } from './allocation.controller';
import { AllocationService } from './allocation.service';

@Module({
  imports: [AuthModule, TransferModule, PrismaModule],
  controllers: [AllocationController],
  providers: [AllocationService],
})
export class AllocationModule {}
