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
import {
  ApiBody,
  ApiConsumes,
  ApiExtension,
  ApiHeader,
  ApiResponse,
  ApiSecurity,
} from '@nestjs/swagger';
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
@ApiResponse({
  status: 401,
  description: 'Missing or invalid API key or access token.',
})
@ApiResponse({
  status: 403,
  description: 'Project or files:write scope denied.',
})
export class ResumableUploadController {
  constructor(private readonly uploads: ResumableUploadService) {}

  @Post()
  @Public()
  @ApiSecurity('ProjectApiKey')
  @ApiExtension('x-required-scope', 'files:write')
  @ApiResponse({ status: 201, description: 'Reserved upload session' })
  @ApiBody({
    type: CreateUploadSessionDto,
    description:
      'File identity, total byte length, and optional existing folder name.',
  })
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
    headers: {
      'Upload-Offset': {
        description: 'Next byte offset',
        schema: { type: 'integer', minimum: 0 },
      },
    },
  })
  @ApiConsumes('application/octet-stream')
  @ApiBody({
    required: true,
    schema: { type: 'string', format: 'binary' },
    description: 'Exactly the next 4 MiB part, or the shorter final part.',
  })
  @ApiHeader({
    name: 'X-Content-SHA256',
    required: true,
    description: 'SHA-256 digest of this part as 64 lowercase hex characters.',
  })
  @ApiHeader({
    name: 'Content-Length',
    required: true,
    description: 'Exact part length in bytes.',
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
    headers: {
      'Retry-After': {
        description: 'Seconds before polling session state',
        schema: { type: 'integer' },
      },
    },
  })
  @ApiResponse({ status: 200, description: 'Already ready file metadata.' })
  @ApiBody({
    type: CompleteUploadSessionDto,
    description:
      'Optional whole-file SHA-256 digest. An empty JSON object is valid.',
  })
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
