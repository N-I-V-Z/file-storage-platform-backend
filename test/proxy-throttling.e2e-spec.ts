import { Controller, Get, INestApplication, UseGuards } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import request from 'supertest';

@Controller('limited')
class LimitedController {
  @Get()
  @UseGuards(ThrottlerGuard)
  get() {
    return { ok: true };
  }
}

describe('gateway throttling identity (e2e)', () => {
  // The API intentionally trusts the socket address until the external
  // InstaBox-to-Caddy proxy chain can be verified. Forwarded client values
  // may therefore share a quota, but cannot be used to evade it.
  let app: INestApplication;

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: 2 }])],
      controllers: [LimitedController],
    }).compile();
    app = module.createNestApplication();
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it('does not let callers bypass a quota by forging forwarded addresses', async () => {
    const server = app.getHttpServer();
    await request(server)
      .get('/limited')
      .set('X-Forwarded-For', '192.0.2.10')
      .expect(200);
    await request(server)
      .get('/limited')
      .set('X-Forwarded-For', '192.0.2.11')
      .expect(200);
    await request(server)
      .get('/limited')
      .set('X-Forwarded-For', '192.0.2.12')
      .expect(429);
  });
});
