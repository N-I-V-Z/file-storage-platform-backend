import {
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { ApiExtension, ApiResponse, ApiSecurity } from '@nestjs/swagger';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { Public } from '../auth/public.decorator.js';
import type { AuthPrincipal } from '../auth/auth.guard.js';
import { FileListQueryDto } from './dto/file-list-query.dto.js';
import {
  FileDeleteGuard,
  type FileDeleteRequest,
} from './file-delete.guard.js';
import { FileTrashService } from './file-trash.service.js';

@Controller('projects/:projectId')
export class FileTrashController {
  constructor(private readonly trash: FileTrashService) {}

  @Get('trash')
  @Header('Cache-Control', 'private, no-store')
  list(
    @CurrentUser() user: AuthPrincipal,
    @Param('projectId', new ParseUUIDPipe()) projectId: string,
    @Query() query: FileListQueryDto,
  ) {
    return this.trash.list(user.userId, projectId, query);
  }

  @Delete('files/:fileId')
  @ApiSecurity('ProjectApiKey')
  @ApiExtension('x-required-scope', 'files:delete')
  @ApiResponse({ status: 204, description: 'Moved to trash; no body.' })
  @ApiResponse({ status: 401, description: 'Missing or invalid API key.' })
  @ApiResponse({ status: 403, description: 'Wrong project or missing scope.' })
  @Public()
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @UseGuards(ThrottlerGuard, FileDeleteGuard)
  @HttpCode(HttpStatus.NO_CONTENT)
  trashFile(
    @Req() request: FileDeleteRequest,
    @Param('projectId', new ParseUUIDPipe()) projectId: string,
    @Param('fileId', new ParseUUIDPipe()) fileId: string,
  ) {
    if (!request.auditActor) throw new UnauthorizedException();
    return this.trash.trash(request.auditActor, projectId, fileId);
  }

  @Post('trash/:fileId/restore')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'private, no-store')
  restore(
    @CurrentUser() user: AuthPrincipal,
    @Param('projectId', new ParseUUIDPipe()) projectId: string,
    @Param('fileId', new ParseUUIDPipe()) fileId: string,
  ) {
    return this.trash.restore(user.userId, projectId, fileId);
  }

  @Delete('trash/:fileId')
  @ApiSecurity('ProjectApiKey')
  @ApiExtension('x-required-scope', 'files:delete')
  @ApiResponse({ status: 204, description: 'Permanently deleted; no body.' })
  @ApiResponse({ status: 401, description: 'Missing or invalid API key.' })
  @ApiResponse({ status: 403, description: 'Wrong project or missing scope.' })
  @Public()
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @UseGuards(ThrottlerGuard, FileDeleteGuard)
  @HttpCode(HttpStatus.NO_CONTENT)
  purge(
    @Req() request: FileDeleteRequest,
    @Param('projectId', new ParseUUIDPipe()) projectId: string,
    @Param('fileId', new ParseUUIDPipe()) fileId: string,
  ) {
    if (!request.auditActor) throw new UnauthorizedException();
    return this.trash.purge(request.auditActor, projectId, fileId);
  }
}
