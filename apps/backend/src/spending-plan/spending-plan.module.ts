import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { PrismaModule } from '../prisma/prisma.module';
import { SpendingPlanController } from './spending-plan.controller';
import { SpendingPlanService } from './spending-plan.service';

@Module({
  imports: [AuthModule, PrismaModule],
  controllers: [SpendingPlanController],
  providers: [SpendingPlanService],
  exports: [SpendingPlanService],
})
export class SpendingPlanModule {}
