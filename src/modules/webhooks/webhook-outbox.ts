import type { Prisma } from '../../generated/prisma/client.js';

export type WebhookEventType = 'file.ready' | 'upload.failed';

export async function recordWebhookEvent(
  tx: Prisma.TransactionClient,
  input: {
    projectId: string;
    fileId: string;
    uploadSessionId?: string;
    type: WebhookEventType;
  },
) {
  const endpoint = await tx.webhookEndpoint.findFirst({
    where: {
      projectId: input.projectId,
      revokedAt: null,
      events: { has: input.type },
    },
    select: { id: true, generation: true },
  });
  if (!endpoint) return null;
  return tx.webhookDelivery.create({
    data: {
      endpointId: endpoint.id,
      endpointGeneration: endpoint.generation,
      projectId: input.projectId,
      fileId: input.fileId,
      uploadSessionId: input.uploadSessionId ?? null,
      type: input.type,
    },
  });
}
