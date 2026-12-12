import { HttpException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { ValidatedEnvironment } from '../../config/env.validation.js';

@Injectable()
export class UploadCapacityService {
  private active = 0;

  constructor(
    private readonly config: ConfigService<ValidatedEnvironment, true>,
  ) {}

  get activeUploads(): number {
    return this.active;
  }

  acquire(): () => void {
    if (this.active >= this.config.getOrThrow('maxConcurrentUploads')) {
      throw new HttpException('Upload capacity reached', 429);
    }
    this.active++;
    let released = false;
    return () => {
      if (!released) {
        this.active--;
        released = true;
      }
    };
  }
}
