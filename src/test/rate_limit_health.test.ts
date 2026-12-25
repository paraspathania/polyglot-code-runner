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

    // Bounded size check: when full with active keys, new keys fail closed (429) without evicting active keys
    await limiter.middleware(createMockReq('3.3.3.3'), createMockRes(), () => {});
    assert.equal(limiter._getInMemorySize(), 3);

    const overflowRes = createMockRes();
    let overflowCalled = false;
    await limiter.middleware(createMockReq('4.4.4.4'), overflowRes, () => { overflowCalled = true; });
    assert.equal(overflowCalled, false);
    assert.equal(overflowRes.statusCode, 429);
    assert.ok(Number(overflowRes.headers['retry-after']) >= 1);
    assert.equal(overflowRes.body.scope, 'per-process-fallback');
    assert.equal(limiter._getInMemorySize(), 3);

    // Active key 1.1.1.1 was NOT evicted and is still rate-limited
    const stillLimitedRes = createMockRes();
    await limiter.middleware(createMockReq('1.1.1.1'), stillLimitedRes, () => {});
    assert.equal(stillLimitedRes.statusCode, 429);

    // Expired entry pruning
    limiter._pruneExpired(Date.now() + 5000);
    assert.equal(limiter._getInMemorySize(), 0);
});

test('createRateLimiter validates maxRequests, windowMs, and maxInMemoryKeys', () => {
    assert.throws(() => createRateLimiter({ category: 'bad', maxRequests: 0, windowMs: 1000 }), /maxRequests/);
    assert.throws(() => createRateLimiter({ category: 'bad', maxRequests: 1.5, windowMs: 1000 }), /maxRequests/);
    assert.throws(() => createRateLimiter({ category: 'bad', maxRequests: 5, windowMs: -100 }), /windowMs/);
    assert.throws(() => createRateLimiter({ category: 'bad', maxRequests: 5, windowMs: 1000, maxInMemoryKeys: 0 }), /maxInMemoryKeys/);
});

test('Redis error (e.g. lost response after INCR) falls back safely without disabling rate limiting', async () => {
    const mockRedis: RedisRateLimitClient = {
        isReady: true,
        async eval() {
            throw new Error('Socket closed unexpectedly after write');
        },
    };
    const limiter = createRateLimiter({
        category: 'test-lost-resp',
        maxRequests: 1,
        windowMs: 5000,
        redis: mockRedis,
    });

    let firstOk = false;
    await limiter.middleware(createMockReq('7.7.7.7'), createMockRes(), () => { firstOk = true; });
    assert.equal(firstOk, true);

    const secondRes = createMockRes();
    await limiter.middleware(createMockReq('7.7.7.7'), secondRes, () => {});
    assert.equal(secondRes.statusCode, 429);
    assert.equal(secondRes.body.scope, 'per-process-fallback');
});

test('malformed Redis eval responses trigger in-memory fallback', async () => {
    const malformedPayloads: unknown[] = [
        null,
        'not-an-array',
        [],
        [undefined, 1000],
        [1],
        [1, 1000, 999],
        [NaN, 1000],
        [1, NaN],
        [0, 1000],
        [-2, 1000],
        [1.5, 1000],
        [1, 0],
        [1, -500],
        [1, 6000], // TTL greater than configured windowMs (5000)
        ['', 1000],
        [1, ''],
    ];

    for (let i = 0; i < malformedPayloads.length; i++) {
        const payload = malformedPayloads[i];
        const mockRedis: RedisRateLimitClient = {
            isReady: true,
            async eval() {
                return payload;
            },
        };
        const limiter = createRateLimiter({
            category: `test-malformed-${i}`,
            maxRequests: 1,
            windowMs: 5000,
            redis: mockRedis,
        });

        let firstOk = false;
        await limiter.middleware(createMockReq('6.6.6.6'), createMockRes(), () => { firstOk = true; });
        assert.equal(firstOk, true, `Expected first request to pass via fallback for payload ${JSON.stringify(payload)}`);

        const secondRes = createMockRes();
        await limiter.middleware(createMockReq('6.6.6.6'), secondRes, () => {});
        assert.equal(secondRes.statusCode, 429);
        assert.equal(secondRes.body.scope, 'per-process-fallback');
    }
});

test('configureTrustProxy rejects invalid or unsafe TRUST_PROXY values and accepts valid ones', () => {
    const app = express();
    assert.throws(() => configureTrustProxy(app, 'true'), /Invalid TRUST_PROXY/);
    assert.throws(() => configureTrustProxy(app, '-1'), /Invalid TRUST_PROXY/);
    assert.throws(() => configureTrustProxy(app, '1.5'), /Invalid TRUST_PROXY/);
    assert.throws(() => configureTrustProxy(app, 'not-an-ip'), /Invalid TRUST_PROXY/);
    assert.throws(() => configureTrustProxy(app, '10.0.0.1/99'), /Invalid TRUST_PROXY/);

    // Valid hop count, IPs, CIDRs, and documented presets
    assert.doesNotThrow(() => configureTrustProxy(app, 'false'));
    assert.doesNotThrow(() => configureTrustProxy(app, '2'));
    assert.doesNotThrow(() => configureTrustProxy(app, 'loopback'));
    assert.doesNotThrow(() => configureTrustProxy(app, 'linklocal, uniquelocal'));
    assert.doesNotThrow(() => configureTrustProxy(app, '10.0.0.1, 172.16.0.0/12, ::1/128'));
});

test('health endpoints remain accessible even after execution rate limit is reached', async () => {
    const app = express();
    const limiter = createRateLimiter({
        category: 'test-health-bypass',
        maxRequests: 1,
        windowMs: 5000,
        redis: null,
    });
    app.get('/health', (_req, res) => res.status(200).json({ status: 'ok' }));
    app.get('/ready', (_req, res) => res.status(200).json({ status: 'ready' }));
    app.post('/execute', limiter.middleware, (_req, res) => res.status(200).json({ ok: true }));

    const server = await new Promise<any>((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = server.address().port;

    try {
        const firstExec = await fetch(`http://127.0.0.1:${port}/execute`, { method: 'POST' });
        assert.equal(firstExec.status, 200);

        const secondExec = await fetch(`http://127.0.0.1:${port}/execute`, { method: 'POST' });
        assert.equal(secondExec.status, 429);

        // /health and /ready remain accessible with 200
        const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
        assert.equal(healthRes.status, 200);
        const readyRes = await fetch(`http://127.0.0.1:${port}/ready`);
        assert.equal(readyRes.status, 200);
    } finally {
        await new Promise<void>((r) => server.close(() => r()));
    }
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
