import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  ParseIntPipe,
  Post,
  Put,
  Req,
  Res,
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
import { CompleteUploadSessionDto } from './dto/complete-upload-session.dto.js';
import type { Response } from 'express';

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

  @Put(':sessionId/parts/:number')
  @Public()
  @HttpCode(204)
  @ApiSecurity('ProjectApiKey')
  @ApiExtension('x-required-scope', 'files:write')
  @ApiResponse({
    status: 204,
    description: 'Part durably acknowledged; Upload-Offset is the next byte.',
  })
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  @UseGuards(ThrottlerGuard, FileUploadGuard)
  async putPart(
    @Param('projectId', new ParseUUIDPipe()) projectId: string,
    @Param('sessionId', new ParseUUIDPipe()) sessionId: string,
    @Param('number', ParseIntPipe) number: number,
    @Req() request: UploadAuditRequest,
    @Res({ passthrough: true }) response: Response,
  ) {
    const offset = await this.uploads.putPart(
      projectId,
      sessionId,
      number,
      request.auditActor!,
      request,
    );
    response.setHeader('Upload-Offset', String(offset));
  }

  @Post(':sessionId/complete')
  @Public()
  @HttpCode(202)
  @ApiSecurity('ProjectApiKey')
  @ApiExtension('x-required-scope', 'files:write')
  @ApiResponse({
    status: 202,
    description: 'Completion accepted; poll the session after Retry-After.',
  })
  @ApiResponse({ status: 200, description: 'Already ready file metadata.' })
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @UseGuards(ThrottlerGuard, FileUploadGuard)
  async complete(
    @Param('projectId', new ParseUUIDPipe()) projectId: string,
    @Param('sessionId', new ParseUUIDPipe()) sessionId: string,
    @Req() request: UploadAuditRequest,
    @Body() input: CompleteUploadSessionDto,
    @Res({ passthrough: true }) response: Response,
  ) {
    const outcome = await this.uploads.complete(
      projectId,
      sessionId,
      request.auditActor!,
      input?.sha256,
    );
    if ('status' in outcome) response.status(200);
    else response.setHeader('Retry-After', '2');
    return outcome;
  }

  @Delete(':sessionId')
  @Public()
  @HttpCode(204)
  @ApiSecurity('ProjectApiKey')
  @ApiExtension('x-required-scope', 'files:write')
  @ApiResponse({
    status: 204,
    description: 'Active session cancelled, or already cancelled.',
  })
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @UseGuards(ThrottlerGuard, FileUploadGuard)
  cancel(
    @Param('projectId', new ParseUUIDPipe()) projectId: string,
    @Param('sessionId', new ParseUUIDPipe()) sessionId: string,
    @Req() request: UploadAuditRequest,
  ) {
    return this.uploads.cancel(projectId, sessionId, request.auditActor!);
  }
}
