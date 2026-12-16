import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { PrismaModule } from '../prisma/prisma.module';
import { TransferModule } from '../transfer/transfer.module';
import { AllocationController } from './allocation.controller';
import { AllocationService } from './allocation.service';
import { AllocationJobController } from './job/allocation-job.controller';
import { AllocationJobService } from './job/allocation-job.service';
import { AllocationJobProcessor } from './job/allocation-job-processor';

@Module({
  imports: [AuthModule, TransferModule, PrismaModule],
  controllers: [AllocationController, AllocationJobController],
  providers: [AllocationService, AllocationJobService, AllocationJobProcessor],
})
export class AllocationModule {}
