import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { PrismaModule } from '../prisma/prisma.module';
import { ReleaseAnnouncementCatalog } from './release-announcement-catalog';
import { ReleaseAnnouncementController } from './release-announcement.controller';
import { ReleaseAnnouncementStateService } from './release-announcement-state.service';

@Module({
  imports: [AuthModule, PrismaModule],
  controllers: [ReleaseAnnouncementController],
  providers: [ReleaseAnnouncementCatalog, ReleaseAnnouncementStateService],
})
export class ReleaseAnnouncementModule {}
