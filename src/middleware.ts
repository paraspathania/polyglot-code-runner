import { Request, Response, NextFunction } from 'express';

const WINDOW_MS = 60_000;
const MAX_REQUESTS_PER_WINDOW = Number(process.env.RATE_LIMIT_MAX) || 60;
const ipHits = new Map<string, number[]>();

/**
 * In-memory sliding-window rate limiter per client IP for execution endpoints.
 */
export function rateLimitMiddleware(req: Request, res: Response, next: NextFunction) {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const recent = (ipHits.get(ip) || []).filter((ts) => now - ts < WINDOW_MS);

    if (recent.length >= MAX_REQUESTS_PER_WINDOW) {
        return res.status(429).json({
            error: `Rate limit exceeded (max ${MAX_REQUESTS_PER_WINDOW} requests per minute)`,
        });
    }

    recent.push(now);
    ipHits.set(ip, recent);
    return next();
}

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
