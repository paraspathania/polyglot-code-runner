import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { configureTrustProxy, createRateLimiter, RedisRateLimitClient } from '../middleware';
import { redisClient } from '../sandbox';

after(async () => {
    try {
        await redisClient.disconnect();
    } catch {
        // Ignore if not connected
    }
});

function createMockReq(ip: string, headers: Record<string, string> = {}) {
    return {
        ip,
        headers,
        socket: { remoteAddress: ip },
    } as any;
}

function createMockRes() {
    const headers: Record<string, string> = {};
    let statusCode = 200;
    let body: any = null;
    return {
        setHeader(k: string, v: string) { headers[k.toLowerCase()] = v; },
        status(code: number) { statusCode = code; return this; },
        json(payload: any) { body = payload; return this; },
        get statusCode() { return statusCode; },
        get body() { return body; },
        get headers() { return headers; },
    } as any;
}

test('in-memory fallback enforces limits, Retry-After, independent IPs, and pruning', async () => {
    const limiter = createRateLimiter({
        category: 'test-mem',
        maxRequests: 2,
        windowMs: 2000,
        maxInMemoryKeys: 3,
        redis: null,
    });

    // IP A: 2 allowed, 3rd gets 429 with Retry-After
    for (let i = 0; i < 2; i++) {
        let called = false;
        await limiter.middleware(createMockReq('1.1.1.1'), createMockRes(), () => { called = true; });
        assert.equal(called, true);
    }

    const res429 = createMockRes();
    let blockedCalled = false;
    await limiter.middleware(createMockReq('1.1.1.1'), res429, () => { blockedCalled = true; });
    assert.equal(blockedCalled, false);
    assert.equal(res429.statusCode, 429);
    assert.ok(Number(res429.headers['retry-after']) >= 1);
    assert.equal(res429.body.scope, 'per-process-fallback');

    // IP B is independent
    let ipBCalled = false;
    await limiter.middleware(createMockReq('2.2.2.2'), createMockRes(), () => { ipBCalled = true; });
    assert.equal(ipBCalled, true);

    // Bounded size check
    await limiter.middleware(createMockReq('3.3.3.3'), createMockRes(), () => {});
    await limiter.middleware(createMockReq('4.4.4.4'), createMockRes(), () => {});
    assert.ok(limiter._getInMemorySize() <= 3);

    // Expired entry pruning
    limiter._pruneExpired(Date.now() + 5000);
    assert.equal(limiter._getInMemorySize(), 0);
});

test('Redis-backed rate limiter handles concurrent requests, expiry, disconnect fallback, and reconnect', async () => {
    const store = new Map<string, { count: number; expiresAt: number }>();
    const mockRedis: RedisRateLimitClient = {
        isReady: true,
        async eval(_script, { keys, arguments: args }) {
            const key = keys[0];
            const windowMs = Number(args[0]);
            const now = Date.now();
            let entry = store.get(key);
            if (!entry || entry.expiresAt <= now) {
                entry = { count: 0, expiresAt: now + windowMs };
            }
            entry.count += 1;
            store.set(key, entry);
            return [entry.count, Math.max(1, entry.expiresAt - now)];
        },
    };

    const limiter = createRateLimiter({
        category: 'test-redis',
        maxRequests: 3,
        windowMs: 1000,
        redis: mockRedis,
    });

    // 5 concurrent requests: exactly 3 pass, 2 get 429
    const outcomes = await Promise.all(
        Array.from({ length: 5 }, async () => {
            const res = createMockRes();
            let nextCalled = false;
            await limiter.middleware(createMockReq('9.9.9.9'), res, () => { nextCalled = true; });
            return { nextCalled, statusCode: res.statusCode, scope: res.body?.scope };
        })
    );
    assert.equal(outcomes.filter((o) => o.nextCalled).length, 3);
    assert.equal(outcomes.filter((o) => o.statusCode === 429).length, 2);
    assert.equal(outcomes.find((o) => o.statusCode === 429)?.scope, 'distributed');

    // Simulate Redis disconnection -> falls back to per-process limiter (still enforces!)
    mockRedis.isReady = false;
    for (let i = 0; i < 3; i++) {
        await limiter.middleware(createMockReq('8.8.8.8'), createMockRes(), () => {});
    }
    const fallback429 = createMockRes();
    await limiter.middleware(createMockReq('8.8.8.8'), fallback429, () => {});
    assert.equal(fallback429.statusCode, 429);
    assert.equal(fallback429.body.scope, 'per-process-fallback');

    // Simulate Redis reconnection + window expiry -> distributed mode restored
    mockRedis.isReady = true;
    store.clear();
    let reconnectedOk = false;
    await limiter.middleware(createMockReq('9.9.9.9'), createMockRes(), () => { reconnectedOk = true; });
    assert.equal(reconnectedOk, true);
});

test('configureTrustProxy ignores spoofed X-Forwarded-For unless proxy is trusted', async () => {
    const startServer = async (trustProxyVal: string) => {
        const app = express();
        configureTrustProxy(app, trustProxyVal);
        app.get('/whoami', (req, res) => res.json({ ip: req.ip }));
        const server = await new Promise<any>((resolve) => {
            const s = app.listen(0, '127.0.0.1', () => resolve(s));
        });
        const port = server.address().port;
        return {
            port,
            close: () => new Promise<void>((r) => server.close(() => r())),
        };
    };

    // Local dev (trust proxy = false): ignores X-Forwarded-For
    const untrusted = await startServer('false');
    try {
        const res = await fetch(`http://127.0.0.1:${untrusted.port}/whoami`, {
            headers: { 'X-Forwarded-For': '203.0.113.50' },
        });
        const data = await res.json();
        assert.equal(data.ip, '127.0.0.1');
    } finally {
        await untrusted.close();
    }

    // Trusted loopback proxy: resolves X-Forwarded-For
    const trusted = await startServer('loopback');
    try {
        const res = await fetch(`http://127.0.0.1:${trusted.port}/whoami`, {
            headers: { 'X-Forwarded-For': '203.0.113.50' },
        });
        const data = await res.json();
        assert.equal(data.ip, '203.0.113.50');
    } finally {
        await trusted.close();
    }
});
