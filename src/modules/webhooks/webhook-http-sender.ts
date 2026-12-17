import { lookup } from 'node:dns';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { Injectable } from '@nestjs/common';

const blocked = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const)
  blocked.addSubnet(network, prefix, 'ipv4');

export function isPublicWebhookAddress(address: string): boolean {
  return isIP(address) === 4 && !blocked.check(address, 'ipv4');
}

export function createSafeWebhookLookup(resolver: typeof lookup = lookup) {
  return (
    hostname: string,
    _options: object,
    callback: (
      error: NodeJS.ErrnoException | null,
      address: string,
      family: number,
    ) => void,
  ): void => {
    // Resolve inside the socket's lookup callback: there is no second unchecked DNS lookup.
    resolver(hostname, { family: 4 }, (error, address) => {
      if (error) return callback(error, '', 4);
      if (!isPublicWebhookAddress(address))
        return callback(new Error('Webhook destination is not public'), '', 4);
      callback(null, address, 4);
    });
  };
}

export const safeWebhookLookup = createSafeWebhookLookup();

@Injectable()
export class WebhookHttpSender {
  send(
    url: string,
    body: string,
    signature: string,
    eventId: string,
  ): Promise<number> {
    return new Promise((resolve, reject) => {
      const requestHandle = request(
        url,
        {
          method: 'POST',
          agent: false,
          lookup: safeWebhookLookup,
          signal: AbortSignal.timeout(5000),
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
            'User-Agent': 'File-Storage-Platform-Webhook/1',
            'X-FSP-Event-Id': eventId,
            'X-FSP-Signature': signature,
          },
        },
        (response) => {
          const status = response.statusCode ?? 0;
          response.destroy(); // Never download an untrusted response body or follow redirects.
          resolve(status);
        },
      );
      requestHandle.on('error', reject);
      requestHandle.end(body);
    });
  }
}
