import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { TransferController } from './transfer.controller';
import { TransferService } from './transfer.service';
import { AuthModule } from '../auth/auth.module';

@Module({
  imports: [AuthModule, PrismaModule],
  controllers: [TransferController],
  providers: [TransferService],
  exports: [TransferService],
})
export class TransferModule {}
