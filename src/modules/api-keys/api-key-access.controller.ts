import { Controller, Get, Req, UseGuards } from '@nestjs/common';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { ApiExtension, ApiResponse, ApiSecurity } from '@nestjs/swagger';
import { Public } from '../auth/public.decorator.js';
import { ApiKeyGuard } from './api-key.guard.js';
import type { ApiKeyRequest } from './api-key.guard.js';
import { RequireApiKeyScope } from './api-key-scope.decorator.js';

@Controller('projects/:projectId')
export class ApiKeyAccessController {
  @Get('key-access')
  @ApiSecurity('ProjectApiKey')
  @ApiExtension('x-required-scope', 'projects:read')
  @ApiResponse({ status: 200, description: 'Project access summary.' })
  @ApiResponse({ status: 401, description: 'Missing or invalid API key.' })
  @ApiResponse({ status: 403, description: 'Wrong project or missing scope.' })
  @Public()
  @RequireApiKeyScope('projects:read')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @UseGuards(ThrottlerGuard, ApiKeyGuard)
  check(@Req() request: ApiKeyRequest) {
    return request.apiKeyProject;
  }
}
