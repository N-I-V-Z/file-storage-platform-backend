import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../infrastructure/database/prisma.service.js';
import { WebhooksRepository } from './webhooks.repository.js';

describe('WebhooksRepository cancellation', () => {
  it.each(['configure', 'revoke'] as const)(
    '%s invalidates a leased delivery token',
    async (action) => {
      const updateMany = vi.fn().mockResolvedValue({ count: 1 });
      const tx = {
        project: { findFirst: vi.fn().mockResolvedValue({ id: 'project' }) },
        webhookEndpoint: {
          findUnique: vi.fn().mockResolvedValue({ id: 'endpoint' }),
          findFirst: vi.fn().mockResolvedValue({ id: 'endpoint' }),
          update: vi.fn().mockResolvedValue({}),
          upsert: vi.fn().mockResolvedValue({ id: 'endpoint' }),
        },
        webhookDelivery: { updateMany },
      };
      const prisma = {
        $transaction: (callback: (client: typeof tx) => Promise<unknown>) =>
          callback(tx),
      } as unknown as PrismaService;
      const repository = new WebhooksRepository(prisma);
      if (action === 'configure')
        await repository.configure(
          'owner',
          'project',
          'https://example.com/hook',
          ['file.ready'],
          'ciphertext',
        );
      else await repository.revoke('owner', 'project');
      expect(updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            status: { in: ['PENDING', 'LEASED'] },
          }),
          data: expect.objectContaining({
            status: 'CANCELLED',
            leaseToken: null,
          }),
        }),
      );
    },
  );
});
