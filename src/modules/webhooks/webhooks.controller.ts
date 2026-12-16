import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import { CurrentUser } from '../auth/current-user.decorator.js';
import type { AuthPrincipal } from '../auth/auth.guard.js';
import { CreateWebhookDto } from './dto/create-webhook.dto.js';
import { WebhooksService } from './webhooks.service.js';

@Controller('projects/:projectId/webhooks')
export class WebhooksController {
  constructor(private readonly webhooks: WebhooksService) {}

  @Post()
  @Header('Cache-Control', 'private, no-store')
  configure(
    @CurrentUser() user: AuthPrincipal,
    @Param('projectId', new ParseUUIDPipe()) projectId: string,
    @Body() body: CreateWebhookDto,
  ) {
    return this.webhooks.configure(user.userId, projectId, body);
  }

  @Get()
  @Header('Cache-Control', 'private, no-store')
  get(
    @CurrentUser() user: AuthPrincipal,
    @Param('projectId', new ParseUUIDPipe()) projectId: string,
  ) {
    return this.webhooks.get(user.userId, projectId);
  }

  @Get('deliveries')
  @Header('Cache-Control', 'private, no-store')
  deliveries(
    @CurrentUser() user: AuthPrincipal,
    @Param('projectId', new ParseUUIDPipe()) projectId: string,
  ) {
    return this.webhooks.deliveries(user.userId, projectId);
  }

  @Delete()
  @HttpCode(204)
  revoke(
    @CurrentUser() user: AuthPrincipal,
    @Param('projectId', new ParseUUIDPipe()) projectId: string,
  ) {
    return this.webhooks.revoke(user.userId, projectId);
  }
}
