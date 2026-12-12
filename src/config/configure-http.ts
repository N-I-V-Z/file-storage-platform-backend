import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import {
  INestApplication,
  Logger,
  RequestMethod,
  VersioningType,
  ValidationPipe,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import { NextFunction, Request, Response } from 'express';
import { ValidatedEnvironment } from './env.validation.js';
import { ApiExceptionFilter } from './api-exception.filter.js';
import { ApiResponseInterceptor } from './api-response.interceptor.js';

export function configureHttp(
  app: INestApplication,
  config: ConfigService<ValidatedEnvironment, true>,
): void {
  const requestLogger = new Logger('HttpAccess');
  // Node's default request deadline can cut off a streamed 512 MiB body before
  // the application-level upload deadline and scanner have a chance to finish.
  const server = app.getHttpServer() as Server;
  server.requestTimeout = config.getOrThrow('uploadTimeoutMs') + 60_000;
  app.use(helmet());
  app.use(cookieParser());
  app.useGlobalFilters(new ApiExceptionFilter());
  app.useGlobalInterceptors(new ApiResponseInterceptor());
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  app.use((request: Request, response: Response, next: NextFunction) => {
    const requestId = randomUUID();
    const startedAt = performance.now();
    response.setHeader('x-request-id', requestId);
    let logged = false;
    const logCompletion = (outcome: 'finished' | 'closed') => {
      if (logged) return;
      logged = true;
      const gatewayId = request.get('x-gateway-request-id');
      const route = request.route as { path?: unknown } | undefined;
      requestLogger.log(
        JSON.stringify({
          event: 'http_request',
          requestId,
          gatewayRequestId:
            gatewayId && /^[0-9a-f-]{36}$/i.test(gatewayId)
              ? gatewayId
              : undefined,
          method: request.method,
          route: typeof route?.path === 'string' ? route.path : '[unmatched]',
          status: response.statusCode,
          durationMs: Math.round(performance.now() - startedAt),
          outcome,
        }),
      );
    };
    response.once('finish', () => logCompletion('finished'));
    response.once('close', () => logCompletion('closed'));
    next();
  });
  app.enableCors({
    origin: config.getOrThrow('corsOrigins'),
    credentials: true,
    exposedHeaders: [
      'Content-Disposition',
      'Content-Length',
      'Content-Type',
      'Accept-Ranges',
      'ETag',
      'X-Request-Id',
      'Upload-Offset',
    ],
  });
  app.setGlobalPrefix('api', {
    exclude: [
      { path: '/', method: RequestMethod.ALL },
      { path: 'health', method: RequestMethod.GET },
      { path: 'ready', method: RequestMethod.GET },
    ],
  });
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });

  const document = createOpenApiDocument(app);
  SwaggerModule.setup('api/docs', app, document);
}

export function createOpenApiDocument(app: INestApplication) {
  return SwaggerModule.createDocument(
    app,
    new DocumentBuilder()
      .setTitle('File Storage Platform API')
      .setVersion('1')
      .addApiKey(
        {
          type: 'apiKey',
          in: 'header',
          name: 'Authorization',
          description: 'Send Authorization: ApiKey <key>.',
        },
        'ProjectApiKey',
      )
      .build(),
  );
}
