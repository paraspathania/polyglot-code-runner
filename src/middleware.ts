import crypto from 'crypto';
import { Express, NextFunction, Request, Response } from 'express';
import {
    RATE_LIMIT_HEAVY_MAX,
    RATE_LIMIT_MAX,
    RATE_LIMIT_MAX_KEYS,
    RATE_LIMIT_WINDOW_MS,
    TRUST_PROXY,
} from './config';
import { redisClient } from './sandbox';

export interface RedisRateLimitClient {
    isReady: boolean;
    eval: (script: string, options: { keys: string[]; arguments: string[] }) => Promise<unknown>;
}

export interface RateLimiterOptions {
    category: string;
    maxRequests: number;
    windowMs: number;
    maxInMemoryKeys?: number;
    redis?: RedisRateLimitClient | null;
}

const ATOMIC_INCR_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return { count, ttl }
`;

/**
 * Configures Express `trust proxy` explicitly based on deployment topology.
 * Defaults to `false` so arbitrary client-supplied X-Forwarded-For headers are ignored.
 */
export function configureTrustProxy(app: Express, rawValue = TRUST_PROXY): void {
    const trimmed = String(rawValue || '').trim();
    if (!trimmed || trimmed === 'false' || trimmed === '0') {
        app.set('trust proxy', false);
        return;
    }
    if (/^\d+$/.test(trimmed)) {
        app.set('trust proxy', Number(trimmed));
        return;
    }
    const list = trimmed.split(',').map((s) => s.trim()).filter(Boolean);
    app.set('trust proxy', list.length === 1 ? list[0] : list);
}

export function resolveClientIp(req: Request): string {
    const raw = req.ip || req.socket?.remoteAddress || '';
    const trimmed = String(raw).trim();
    return trimmed || 'unknown';
}

function hashClientKey(clientIp: string): string {
    return crypto.createHash('sha256').update(clientIp).digest('hex').slice(0, 24);
}

/**
 * Creates a rate-limiting middleware backed by atomic Redis counters with
 * a bounded per-process in-memory sliding-window fallback when Redis is unavailable.
 */
export function createRateLimiter(options: RateLimiterOptions) {
    const {
        category,
        maxRequests,
        windowMs,
        maxInMemoryKeys = RATE_LIMIT_MAX_KEYS,
        redis = redisClient as unknown as RedisRateLimitClient,
    } = options;

    const ipHits = new Map<string, number[]>();

    const pruneExpired = (now: number) => {
        for (const [k, timestamps] of ipHits.entries()) {
            const valid = timestamps.filter((ts) => now - ts < windowMs);
            if (valid.length === 0) {
                ipHits.delete(k);
            } else if (valid.length !== timestamps.length) {
                ipHits.set(k, valid);
            }
        }
    };

    const checkInMemory = (key: string, now: number): { allowed: boolean; retryAfterSec: number } => {
        const existing = ipHits.get(key) || [];
        const recent = existing.filter((ts) => now - ts < windowMs);

        if (recent.length >= maxRequests) {
            ipHits.set(key, recent);
            const oldestTs = recent[0] ?? now;
            const retryAfterSec = Math.max(1, Math.ceil((windowMs - (now - oldestTs)) / 1000));
            return { allowed: false, retryAfterSec };
        }

        if (!ipHits.has(key) && ipHits.size >= maxInMemoryKeys) {
            pruneExpired(now);
            if (ipHits.size >= maxInMemoryKeys) {
                const oldestKey = ipHits.keys().next().value;
                if (oldestKey !== undefined) ipHits.delete(oldestKey);
            }
        }

        recent.push(now);
        ipHits.set(key, recent);
        return { allowed: true, retryAfterSec: 0 };
    };

    const middleware = async (req: Request, res: Response, next: NextFunction) => {
        const clientIp = resolveClientIp(req);
        const clientHash = hashClientKey(clientIp);
        const redisKey = `rl:${category}:${clientHash}`;
        const now = Date.now();

        if (redis && redis.isReady) {
            try {
                const result = (await redis.eval(ATOMIC_INCR_SCRIPT, {
                    keys: [redisKey],
                    arguments: [String(windowMs)],
                })) as [number | string, number | string];

                const count = Number(result?.[0] ?? 0);
                const ttlMs = Number(result?.[1] ?? windowMs);

                if (count > maxRequests) {
                    const retryAfterSec = Math.max(1, Math.ceil(ttlMs / 1000));
                    res.setHeader('Retry-After', String(retryAfterSec));
                    return res.status(429).json({
                        error: `Rate limit exceeded (max ${maxRequests} requests per ${Math.round(windowMs / 1000)}s)`,
                        retryAfterSeconds: retryAfterSec,
                        scope: 'distributed',
                    });
                }
                return next();
            } catch (err: any) {
                console.warn(`Redis rate-limit fallback (${category}):`, err?.message || err);
            }
        }

        // Per-process bounded fallback when Redis is unavailable
        const memResult = checkInMemory(`${category}:${clientHash}`, now);
        if (!memResult.allowed) {
            res.setHeader('Retry-After', String(memResult.retryAfterSec));
            return res.status(429).json({
                error: `Rate limit exceeded (max ${maxRequests} requests per ${Math.round(windowMs / 1000)}s)`,
                retryAfterSeconds: memResult.retryAfterSec,
                scope: 'per-process-fallback',
            });
        }

        return next();
    };

    return {
        middleware,
        _getInMemorySize: () => ipHits.size,
        _pruneExpired: pruneExpired,
    };
}

export const rateLimitMiddleware = createRateLimiter({
    category: 'exec',
    maxRequests: RATE_LIMIT_MAX,
    windowMs: RATE_LIMIT_WINDOW_MS,
}).middleware;

export const heavyRateLimitMiddleware = createRateLimiter({
    category: 'heavy',
    maxRequests: RATE_LIMIT_HEAVY_MAX,
    windowMs: RATE_LIMIT_WINDOW_MS,
}).middleware;

/**
 * Optional API key guard. Enforced only when OMNICODE_API_KEY is set in the environment.
 */
export function authMiddleware(req: Request, res: Response, next: NextFunction) {
    const expectedKey = process.env.OMNICODE_API_KEY;
    if (!expectedKey) return next();

    const authHeader = req.headers.authorization || '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const headerKey = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'].trim() : '';

    if (bearer !== expectedKey && headerKey !== expectedKey) {
        return res.status(401).json({ error: 'Unauthorized: invalid or missing API key' });
    }
    return next();
}
