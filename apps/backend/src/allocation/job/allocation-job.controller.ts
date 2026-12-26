import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import type { AuthenticatedRequest } from '../../auth/types/authenticated-request';
import { CreateAllocationDto } from '../dto/create-allocation.dto';
import { AllocationJobService } from './allocation-job.service';
import { AllocationEditJobService } from './allocation-edit-job.service';

@Controller('allocation-jobs')
@UseGuards(JwtAuthGuard)
export class AllocationJobController {
  constructor(private readonly jobs: AllocationJobService) {}

  @Post()
  @HttpCode(202)
  start(
    @Req() req: AuthenticatedRequest,
    @Headers('idempotency-key') key: string | undefined,
    @Body() dto: CreateAllocationDto,
  ) {
    return this.jobs.start(req.user.sub, key, dto);
  }

  @Get()
  list(@Req() req: AuthenticatedRequest) {
    return this.jobs.list(req.user.sub);
  }

  @Get(':id')
  get(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.jobs.get(req.user.sub, id);
  }

  @Post(':id/resume')
  resume(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.jobs.command(req.user.sub, id, 'resume');
  }

  @Post(':id/cancel-remaining')
  cancel(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.jobs.command(req.user.sub, id, 'cancel_remaining');
  }

  @Post(':id/reverse-all')
  reverse(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.jobs.command(req.user.sub, id, 'reverse_all');
  }
}

@Controller('allocation-edit-jobs')
@UseGuards(JwtAuthGuard)
export class AllocationEditJobController {
  constructor(private readonly edits: AllocationEditJobService) {}
  @Get(':id')
  get(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.edits.get(req.user.sub, id);
  }
  @Post(':id/resume')
  resume(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.edits.command(req.user.sub, id, 'resume');
  }
  @Post(':id/cancel-remaining')
  cancel(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.edits.command(req.user.sub, id, 'cancel_remaining');
  }
  @Post(':id/reverse-all')
  reverse(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.edits.command(req.user.sub, id, 'reverse_all');
  }
}
