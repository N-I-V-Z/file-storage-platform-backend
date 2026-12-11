import {
  Controller,
  Get,
  Header,
  Head,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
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
import type { Request, Response } from 'express';
import { Public } from '../auth/public.decorator.js';
import { FileDownloadGuard } from './file-download.guard.js';
import { FileDownloadService } from './file-download.service.js';
import { FileUploadGuard } from './file-upload.guard.js';
import { FilesService } from './files.service.js';
import { FileListQueryDto } from './dto/file-list-query.dto.js';
import { FileListService } from './file-list.service.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { ThumbnailService } from './thumbnail.service.js';
import type { AuthPrincipal } from '../auth/auth.guard.js';

@Controller('projects/:projectId/files')
export class FilesController {
  constructor(
    private readonly files: FilesService,
    private readonly downloads: FileDownloadService,
    private readonly fileList: FileListService,
    private readonly thumbnails: ThumbnailService,
  ) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  list(
    @CurrentUser() user: AuthPrincipal,
    @Param('projectId', new ParseUUIDPipe()) projectId: string,
    @Query() query: FileListQueryDto,
  ) {
    return this.fileList.list(user.userId, projectId, query);
  }

  @Post()
  @ApiSecurity('ProjectApiKey')
  @ApiExtension('x-required-scope', 'files:write')
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: { file: { type: 'string', format: 'binary' } },
      required: ['file'],
    },
  })
  @ApiHeader({ name: 'X-Folder-Name', required: false })
  @ApiHeader({ name: 'X-Content-SHA256', required: false })
  @ApiResponse({ status: 201, description: 'File metadata.' })
  @ApiResponse({ status: 401, description: 'Missing or invalid API key.' })
  @ApiResponse({ status: 403, description: 'Wrong project or missing scope.' })
  @Public()
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @UseGuards(ThrottlerGuard, FileUploadGuard)
  upload(
    @Req() request: Request,
    @Param('projectId', new ParseUUIDPipe()) projectId: string,
  ) {
    return this.files.upload(request, projectId);
  }

  @Head(':fileId/download')
  @ApiSecurity('ProjectApiKey')
  @ApiExtension('x-required-scope', 'files:read')
  @ApiHeader({ name: 'Range', required: false })
  @ApiHeader({ name: 'If-Range', required: false })
  @ApiHeader({ name: 'If-None-Match', required: false })
  @ApiResponse({ status: 200, description: 'File headers; no body.' })
  @ApiResponse({ status: 206, description: 'Partial file headers; no body.' })
  @ApiResponse({ status: 304, description: 'Not modified; no body.' })
  @ApiResponse({ status: 401, description: 'Missing or invalid API key.' })
  @ApiResponse({ status: 403, description: 'Wrong project or missing scope.' })
  @Public()
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  @UseGuards(ThrottlerGuard, FileDownloadGuard)
  downloadHead(
    @Req() request: Request,
    @Res() response: Response,
    @Param('projectId', new ParseUUIDPipe()) projectId: string,
    @Param('fileId', new ParseUUIDPipe()) fileId: string,
  ) {
    return this.downloads.send(request, response, projectId, fileId, true);
  }

  @Get(':fileId/download')
  @ApiSecurity('ProjectApiKey')
  @ApiExtension('x-required-scope', 'files:read')
  @ApiHeader({ name: 'Range', required: false })
  @ApiHeader({ name: 'If-Range', required: false })
  @ApiHeader({ name: 'If-None-Match', required: false })
  @ApiResponse({
    status: 200,
    description: 'Binary file stream.',
    content: {
      'application/octet-stream': {
        schema: { type: 'string', format: 'binary' },
      },
    },
  })
  @ApiResponse({
    status: 206,
    description: 'Binary partial file stream.',
    content: {
      'application/octet-stream': {
        schema: { type: 'string', format: 'binary' },
      },
    },
  })
  @ApiResponse({ status: 304, description: 'Not modified; no body.' })
  @ApiResponse({ status: 401, description: 'Missing or invalid API key.' })
  @ApiResponse({ status: 403, description: 'Wrong project or missing scope.' })
  @Public()
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  @UseGuards(ThrottlerGuard, FileDownloadGuard)
  download(
    @Req() request: Request,
    @Res() response: Response,
    @Param('projectId', new ParseUUIDPipe()) projectId: string,
    @Param('fileId', new ParseUUIDPipe()) fileId: string,
  ) {
    return this.downloads.send(request, response, projectId, fileId, false);
  }

  @Get(':fileId/thumbnail')
  @ApiSecurity('ProjectApiKey')
  @ApiExtension('x-required-scope', 'files:read')
  @ApiHeader({ name: 'If-None-Match', required: false })
  @ApiResponse({
    status: 200,
    description: 'Binary WebP thumbnail.',
    content: {
      'image/webp': { schema: { type: 'string', format: 'binary' } },
    },
  })
  @ApiResponse({ status: 202, description: 'Thumbnail is processing.' })
  @ApiResponse({ status: 304, description: 'Not modified; no body.' })
  @ApiResponse({ status: 401, description: 'Missing or invalid API key.' })
  @ApiResponse({ status: 403, description: 'Wrong project or missing scope.' })
  @Public()
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  @UseGuards(ThrottlerGuard, FileDownloadGuard)
  thumbnail(
    @Req() request: Request,
    @Res() response: Response,
    @Param('projectId', new ParseUUIDPipe()) projectId: string,
    @Param('fileId', new ParseUUIDPipe()) fileId: string,
  ) {
    return this.thumbnails.send(request, response, projectId, fileId);
  }
}
