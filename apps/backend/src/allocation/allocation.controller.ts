import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Headers,
  Param,
  Patch,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import type { AuthenticatedRequest } from '../auth/types/authenticated-request';
import { CreateAllocationDto } from './dto/create-allocation.dto';
import { UpdateAllocationDto } from './dto/update-allocation.dto';
import { AllocationService } from './allocation.service';
import { AllocationJobService } from './job/allocation-job.service';
import { AllocationEditJobService } from './job/allocation-edit-job.service';
import type { Response } from 'express';

@Controller('allocation')
@UseGuards(JwtAuthGuard)
export class AllocationController {
  constructor(
    private readonly allocationService: AllocationService,
    private readonly jobs: AllocationJobService,
    private readonly edits: AllocationEditJobService,
  ) {}

  @Post()
  create(@Req() req: AuthenticatedRequest, @Body() dto: CreateAllocationDto) {
    return this.allocationService.create(req.user.sub, dto);
  }

  @Get()
  findAll(@Req() req: AuthenticatedRequest) {
    return this.allocationService.findAll(req.user.sub);
  }

  @Get(':id')
  findOne(@Req() req: AuthenticatedRequest, @Param('id') id: string) {
    return this.allocationService.findOne(req.user.sub, id);
  }

  @Patch(':id')
  async update(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
    @Body() dto: UpdateAllocationDto,
    @Headers('idempotency-key') key: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.edits.start(req.user.sub, id, key, dto);
    if ('editJobId' in result) res.status(202);
    return result;
  }

  @Delete(':id')
  @HttpCode(202)
  delete(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
    @Headers('if-unmodified-since') version?: string,
  ) {
    return this.jobs.deleteHistory(req.user.sub, id, version);
  }
}
