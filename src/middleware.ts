import crypto from 'crypto';
import net from 'net';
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

const TRUST_PROXY_PRESETS = new Set(['loopback', 'linklocal', 'uniquelocal']);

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

function isValidIpOrCidr(token: string): boolean {
    if (TRUST_PROXY_PRESETS.has(token.toLowerCase())) {
        return true;
    }
    const slashIdx = token.indexOf('/');
    if (slashIdx === -1) {
        return net.isIP(token) !== 0;
    }
    const ipPart = token.slice(0, slashIdx);
    const prefixStr = token.slice(slashIdx + 1);
    const ipVersion = net.isIP(ipPart);
    if (ipVersion === 0 || !/^\d+$/.test(prefixStr)) {
        return false;
    }
    const prefix = Number(prefixStr);
    return ipVersion === 4 ? prefix >= 0 && prefix <= 32 : prefix >= 0 && prefix <= 128;
}

/**
 * Configures Express `trust proxy` explicitly based on deployment topology.
 * Defaults to `false` so arbitrary client-supplied X-Forwarded-For headers are ignored.
 * Throws a startup error for invalid or unsafe values (such as `"true"` or negative hop counts).
 */
export function configureTrustProxy(app: Express, rawValue = TRUST_PROXY): void {
    const trimmed = String(rawValue ?? '').trim();
    if (!trimmed || trimmed === 'false' || trimmed === '0') {
        app.set('trust proxy', false);
        return;
    }
    if (trimmed.toLowerCase() === 'true') {
        throw new Error(
            'Invalid TRUST_PROXY configuration "true": trusting all proxies allows X-Forwarded-For spoofing. Use a hop count (e.g. "1") or explicit IP/CIDR list.'
        );
    }
    if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
        const hops = Number(trimmed);
        if (!Number.isInteger(hops) || hops < 1) {
            throw new Error(
                `Invalid TRUST_PROXY hop count "${rawValue}": must be a positive integer (e.g. "1") or "false".`
            );
        }
        app.set('trust proxy', hops);
        return;
    }

    const tokens = trimmed.split(',').map((s) => s.trim()).filter(Boolean);
    if (tokens.length === 0 || tokens.some((t) => !isValidIpOrCidr(t))) {
        throw new Error(
            `Invalid TRUST_PROXY configuration "${rawValue}": expected "false", a positive integer hop count, or a comma-separated list of valid IPs/CIDRs/presets (loopback, linklocal, uniquelocal).`
        );
    }

    app.set('trust proxy', tokens.length === 1 ? tokens[0] : tokens);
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
 * Creates a rate-limiting middleware:
 * - Primary (when Redis is ready): atomic **fixed-window** counter (`INCR` + `PEXPIRE`).
 * - Fallback (when Redis is unavailable or errors): bounded per-process **sliding-window** `Map`.
 *
 * Note on Redis errors: if a Redis `EVAL` fails after sending, the `INCR` may have succeeded on
 * the Redis server even though the response was lost. Falling back to the per-process limiter
 * ensures rate limiting is never silently disabled, though that request may be counted in both.
 */
export function createRateLimiter(options: RateLimiterOptions) {
    const {
        category,
        maxRequests,
        windowMs,
        maxInMemoryKeys = RATE_LIMIT_MAX_KEYS,
        redis = redisClient as unknown as RedisRateLimitClient,
    } = options;

    if (!Number.isInteger(maxRequests) || maxRequests <= 0) {
        throw new Error(`Invalid rate-limit maxRequests (${maxRequests}): must be a positive integer.`);
    }
    if (!Number.isInteger(windowMs) || windowMs <= 0) {
        throw new Error(`Invalid rate-limit windowMs (${windowMs}): must be a positive integer.`);
    }
    if (!Number.isInteger(maxInMemoryKeys) || maxInMemoryKeys <= 0) {
        throw new Error(`Invalid rate-limit maxInMemoryKeys (${maxInMemoryKeys}): must be a positive integer.`);
    }

    // Per-process sliding-window fallback store (bounded by maxInMemoryKeys)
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
            // Do not silently evict active entries; fail closed for new keys until slots expire
            if (ipHits.size >= maxInMemoryKeys) {
                const retryAfterSec = Math.max(1, Math.ceil(windowMs / 1000));
                return { allowed: false, retryAfterSec };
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
                // Atomic fixed-window counter in Redis
                const result = await redis.eval(ATOMIC_INCR_SCRIPT, {
                    keys: [redisKey],
                    arguments: [String(windowMs)],
                });

                if (!Array.isArray(result) || result.length !== 2) {
                    throw new Error('Malformed Redis eval response: expected a 2-element array');
                }

                const rawCount = result[0];
                const rawTtl = result[1];
                const isNumericInput = (v: unknown) =>
                    typeof v === 'number' || (typeof v === 'string' && v.trim() !== '');

                const count = isNumericInput(rawCount) ? Number(rawCount) : NaN;
                const ttlMs = isNumericInput(rawTtl) ? Number(rawTtl) : NaN;

                if (!Number.isFinite(count) || !Number.isInteger(count) || count <= 0) {
                    throw new Error(`Malformed Redis eval response: invalid count (${String(rawCount)})`);
                }
                if (!Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > windowMs) {
                    throw new Error(`Malformed Redis eval response: invalid TTL (${String(rawTtl)})`);
                }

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
                // Increment may have succeeded before the response was lost; fall back per-process
                console.warn(`Redis rate-limit fallback (${category}):`, err?.message || err);
            }
        }

        // Bounded per-process sliding-window fallback when Redis is unavailable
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
