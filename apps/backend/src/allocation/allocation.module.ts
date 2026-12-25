import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { PrismaModule } from '../prisma/prisma.module';
import { TransferModule } from '../transfer/transfer.module';
import { AllocationController } from './allocation.controller';
import { AllocationService } from './allocation.service';
import {
  AllocationJobController,
  AllocationEditJobController,
} from './job/allocation-job.controller';
import { AllocationEditJobService } from './job/allocation-edit-job.service';
import { AllocationJobService } from './job/allocation-job.service';
import { AllocationJobProcessor } from './job/allocation-job-processor';

@Module({
  imports: [AuthModule, TransferModule, PrismaModule],
  controllers: [
    AllocationController,
    AllocationJobController,
    AllocationEditJobController,
  ],
  providers: [
    AllocationService,
    AllocationJobService,
    AllocationJobProcessor,
    AllocationEditJobService,
  ],
})
export class AllocationModule {}
