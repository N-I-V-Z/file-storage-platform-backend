import { isIP } from 'node:net';
import { BadRequestException } from '@nestjs/common';

export function parseWebhookUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new BadRequestException('Webhook URL must be a public HTTPS URL');
  }
  const hostname = url.hostname.toLowerCase();
  if (
    value.length > 2048 ||
    url.protocol !== 'https:' ||
    !hostname.includes('.') ||
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    isIP(hostname) !== 0 ||
    url.username ||
    url.password ||
    url.port ||
    url.hash
  ) {
    throw new BadRequestException('Webhook URL must be a public HTTPS URL');
  }
  return url.href;
}
