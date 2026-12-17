import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../infrastructure/database/prisma.service.js';

const endpointFields = {
  id: true,
  projectId: true,
  url: true,
  events: true,
  createdAt: true,
  updatedAt: true,
} as const;

@Injectable()
export class WebhooksRepository {
  constructor(private readonly prisma: PrismaService) {}

  async findOwned(ownerId: string, projectId: string) {
    const project = await this.prisma.project.findFirst({
      where: { id: projectId, ownerId },
      select: { id: true },
    });
    if (!project) return undefined;
    return this.prisma.webhookEndpoint.findFirst({
      where: { projectId, revokedAt: null },
      select: endpointFields,
    });
  }

  async configure(
    ownerId: string,
    projectId: string,
    url: string,
    events: string[],
    secretCiphertext: string,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const project = await tx.project.findFirst({
        where: { id: projectId, ownerId },
        select: { id: true },
      });
      if (!project) return null;
      const existing = await tx.webhookEndpoint.findUnique({
        where: { projectId },
      });
      if (existing) {
        await tx.webhookDelivery.updateMany({
          where: {
            endpointId: existing.id,
            status: { in: ['PENDING', 'LEASED'] },
          },
          data: { status: 'CANCELLED', leaseUntil: null, leaseToken: null },
        });
      }
      return tx.webhookEndpoint.upsert({
        where: { projectId },
        create: { projectId, url, events, secretCiphertext },
        update: {
          url,
          events,
          secretCiphertext,
          revokedAt: null,
          generation: { increment: 1 },
        },
        select: endpointFields,
      });
    });
  }

  async revoke(ownerId: string, projectId: string): Promise<boolean | null> {
    return this.prisma.$transaction(async (tx) => {
      const project = await tx.project.findFirst({
        where: { id: projectId, ownerId },
        select: { id: true },
      });
      if (!project) return null;
      const endpoint = await tx.webhookEndpoint.findFirst({
        where: { projectId, revokedAt: null },
        select: { id: true },
      });
      if (!endpoint) return false;
      await tx.webhookEndpoint.update({
        where: { id: endpoint.id },
        data: { revokedAt: new Date() },
      });
      await tx.webhookDelivery.updateMany({
        where: {
          endpointId: endpoint.id,
          status: { in: ['PENDING', 'LEASED'] },
        },
        data: { status: 'CANCELLED', leaseUntil: null, leaseToken: null },
      });
      return true;
    });
  }

  async listDeliveries(ownerId: string, projectId: string) {
    const project = await this.prisma.project.findFirst({
      where: { id: projectId, ownerId },
      select: { id: true },
    });
    if (!project) return null;
    return this.prisma.webhookDelivery.findMany({
      where: { projectId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 20,
      select: {
        id: true,
        type: true,
        fileId: true,
        uploadSessionId: true,
        occurredAt: true,
        status: true,
        attempts: true,
        lastHttpStatus: true,
        deliveredAt: true,
      },
    });
  }
}
