import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { TransactionTemplateController } from './transaction-template.controller';
import { TransactionTemplateService } from './transaction-template.service';
import { AuthModule } from '../auth/auth.module';

@Module({
  imports: [AuthModule, PrismaModule],
  controllers: [TransactionTemplateController],
  providers: [TransactionTemplateService],
  exports: [TransactionTemplateService],
})
export class TransactionTemplateModule {}
