import { createHash, timingSafeEqual } from 'node:crypto';
import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Request } from 'express';
import { privateOnlineMode, verifyAccessCode } from './private-access';

function timingSafeMatch(input: string, expected: string): boolean {
  if (!expected || typeof input !== 'string' || !input) return false;
  const submitted = createHash('sha256').update(input).digest();
  const target = createHash('sha256').update(expected).digest();
  return timingSafeEqual(submitted, target);
}

function extractRequestToken(req: Request): string {
  const header = req.headers.authorization;
  if (typeof header === 'string' && header.trim()) {
    const trimmed = header.trim();
    if (/^Bearer\s+/i.test(trimmed)) {
      return trimmed.replace(/^Bearer\s+/i, '').trim();
    }
    return trimmed;
  }
  const queryToken = req.query?.token;
  if (typeof queryToken === 'string' && queryToken.trim()) {
    return queryToken.trim();
  }
  return '';
}

/**
 * Enforces AUTH_CODE on sensitive HTTP endpoints (/download/feed/:id.zip, /proxy/image)
 * when AUTH_CODE is configured outside PRIVATE_ONLINE_MODE.
 * Local desktop usage without AUTH_CODE remains zero-friction.
 */
@Injectable()
export class HttpAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    if (privateOnlineMode()) return true;
    const configured = process.env.AUTH_CODE;
    if (!configured) return true;
    const req = context.switchToHttp().getRequest<Request>();
    const token = extractRequestToken(req);
    if (!verifyAccessCode(token)) {
      throw new UnauthorizedException('未授权访问，请提供有效登录码');
    }
    return true;
  }
}

/**
 * Optional RSS/Atom/JSON subscription guard for /feeds/*.
 * Preserves compatibility with RSS readers by default unless FEED_TOKEN or
 * FEED_AUTH_REQUIRED=1 is explicitly enabled (PRIVATE_ONLINE_MODE always blocks at middleware).
 */
@Injectable()
export class FeedAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    if (privateOnlineMode()) return true;
    const feedToken = process.env.FEED_TOKEN?.trim();
    if (feedToken) {
      const req = context.switchToHttp().getRequest<Request>();
      const token = extractRequestToken(req);
      if (!timingSafeMatch(token, feedToken)) {
        throw new UnauthorizedException('订阅 Token 无效');
      }
      return true;
    }
    if (process.env.FEED_AUTH_REQUIRED === '1' && process.env.AUTH_CODE) {
      const req = context.switchToHttp().getRequest<Request>();
      const token = extractRequestToken(req);
      if (!verifyAccessCode(token)) {
        throw new UnauthorizedException('未授权访问订阅接口');
      }
    }
    return true;
  }
}
