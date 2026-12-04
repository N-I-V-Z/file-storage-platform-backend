import { ServiceUnavailableException } from '@nestjs/common';

/** Only use for intentionally public, stable service errors without sensitive details. */
export class PublicServiceUnavailableException extends ServiceUnavailableException {
  constructor(
    readonly publicCode: string,
    message: string,
  ) {
    super(message);
  }
}
