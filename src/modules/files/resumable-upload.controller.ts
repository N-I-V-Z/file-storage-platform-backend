import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { ApiExtension, ApiResponse, ApiSecurity } from '@nestjs/swagger';
import { Public } from '../auth/public.decorator.js';
import {
  FileUploadGuard,
  type UploadAuditRequest,
} from './file-upload.guard.js';
import { CreateUploadSessionDto } from './dto/create-upload-session.dto.js';
import { ResumableUploadService } from './resumable-upload.service.js';

@Controller('projects/:projectId/upload-sessions')
export class ResumableUploadController {
  constructor(private readonly uploads: ResumableUploadService) {}

  @Post()
  @Public()
  @ApiSecurity('ProjectApiKey')
  @ApiExtension('x-required-scope', 'files:write')
  @ApiResponse({ status: 201, description: 'Reserved upload session' })
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @UseGuards(ThrottlerGuard, FileUploadGuard)
  create(
    @Param('projectId', new ParseUUIDPipe()) projectId: string,
    @Req() request: UploadAuditRequest,
    @Body() input: CreateUploadSessionDto,
  ) {
    return this.uploads.create(projectId, request.auditActor!, input);
  }

  @Get(':sessionId')
  @Public()
  @ApiSecurity('ProjectApiKey')
  @ApiExtension('x-required-scope', 'files:write')
  @ApiResponse({
    status: 200,
    description: 'Session offset and acknowledged parts',
  })
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @UseGuards(ThrottlerGuard, FileUploadGuard)
  get(
    @Param('projectId', new ParseUUIDPipe()) projectId: string,
    @Param('sessionId', new ParseUUIDPipe()) sessionId: string,
    @Req() request: UploadAuditRequest,
  ) {
    return this.uploads.get(projectId, sessionId, request.auditActor!);
  }
}
