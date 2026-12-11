import {
  ServiceUnavailableException,
  type ArgumentsHost,
} from '@nestjs/common';
import { vi } from 'vitest';
import { ApiExceptionFilter } from './api-exception.filter.js';
import { PublicServiceUnavailableException } from './public-service-unavailable.exception.js';

describe('ApiExceptionFilter', () => {
  it('exposes a deliberate public service error but masks ordinary 503 details', () => {
    const json = vi.fn();
    const status = vi.fn().mockReturnValue({ json });
    const host = {
      switchToHttp: () => ({
        getRequest: () => ({ originalUrl: '/api/v1/files/thumbnail' }),
        getResponse: () => ({ status, getHeader: () => 'request-123' }),
      }),
    } as unknown as ArgumentsHost;
    const filter = new ApiExceptionFilter();

    filter.catch(
      new PublicServiceUnavailableException(
        'THUMBNAIL_PROCESSING_DELAYED',
        'Thumbnail processing is delayed; retry later',
      ),
      host,
    );
    expect(status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenLastCalledWith(
      expect.objectContaining({
        requestId: 'request-123',
        error: expect.objectContaining({
          code: 'THUMBNAIL_PROCESSING_DELAYED',
          message: 'Thumbnail processing is delayed; retry later',
        }),
      }),
    );

    filter.catch(new ServiceUnavailableException('private details'), host);
    expect(json).toHaveBeenLastCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({
          code: 'SERVICE_UNAVAILABLE',
          message: 'Service unavailable',
        }),
      }),
    );
  });
});
