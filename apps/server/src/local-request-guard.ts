import type { Request } from 'express';

const LOOPBACK_REMOTE_ADDRESSES = new Set([
  '127.0.0.1',
  '::1',
  '::ffff:127.0.0.1',
]);

const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);

const LOOPBACK_ORIGIN_PATTERN =
  /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/;

export function isLoopbackAddress(remoteAddress?: string | null): boolean {
  return LOOPBACK_REMOTE_ADDRESSES.has(remoteAddress || '');
}

export function isLocalOriginUrl(origin?: string | null): boolean {
  return typeof origin === 'string' && LOOPBACK_ORIGIN_PATTERN.test(origin);
}

export function isLoopbackHostname(hostname?: string | null): boolean {
  return LOOPBACK_HOSTNAMES.has(hostname || '');
}

export function isLocalSameOriginRequest(req: Request): boolean {
  if (!isLoopbackAddress(req.socket.remoteAddress)) return false;
  const hostOrigin = `${req.protocol}://${req.get('host')}`;
  return isLocalOriginUrl(hostOrigin) && req.headers.origin === hostOrigin;
}

export function isLocalRequest(req: Request): boolean {
  if (!isLoopbackAddress(req.socket.remoteAddress)) return false;
  return !req.headers.origin || isLocalOriginUrl(req.headers.origin);
}
