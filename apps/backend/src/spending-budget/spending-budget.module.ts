import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { PrismaModule } from '../prisma/prisma.module';
import { SpendingBudgetController } from './spending-budget.controller';
import { SpendingBudgetService } from './spending-budget.service';

@Module({
  imports: [AuthModule, PrismaModule],
  controllers: [SpendingBudgetController],
  providers: [SpendingBudgetService],
  exports: [SpendingBudgetService],
})
export class SpendingBudgetModule {}
