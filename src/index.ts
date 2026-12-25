import express from 'express';
import path from 'path';
import cors from 'cors';
import {
    BENCHMARK_OVERALL_LIMIT_MS,
    GENERATOR_MAX_OUTPUT_BYTES,
    LANGUAGE_MAP,
    PORT,
} from './config';
import {
    authMiddleware,
    configureTrustProxy,
    heavyRateLimitMiddleware,
    rateLimitMiddleware,
} from './middleware';
import {
    BenchmarkCellResult,
    checkDockerReady,
    checkRedisReady,
    cleanupStaleTempDirs,
    executeCode,
    normalizeOutput,
    runBenchmarkCell,
    runExclusiveTimedJob,
} from './sandbox';

const app = express();
configureTrustProxy(app);
app.use(cors());
app.use(express.json({ limit: '1mb' }));

// Health & readiness probes (intentionally excluded from execution rate limiting)
app.get('/health', (_req, res) => {
    return res.status(200).json({
        status: 'ok',
        service: 'polyglot-api',
        uptimeSeconds: Math.floor(process.uptime()),
    });
});

app.get('/ready', async (_req, res) => {
    const [dockerUp, redisUp] = await Promise.all([checkDockerReady(), checkRedisReady()]);
    if (!dockerUp) {
        return res.status(503).json({
            status: 'not_ready',
            dependencies: {
                docker: 'down',
                redis: redisUp ? 'up' : 'degraded',
            },
        });
    }
    return res.status(200).json({
        status: redisUp ? 'ready' : 'degraded',
        dependencies: {
            docker: 'up',
            redis: redisUp ? 'up' : 'degraded',
        },
    });
});

// Serve static frontend files
app.use(express.static(path.join(__dirname, '../public')));

app.post('/execute', authMiddleware, rateLimitMiddleware, async (req, res) => {
    const { language, code, input } = req.body;
    if (!language || !code) {
        return res.status(400).json({ error: 'Language and code are required' });
    }

    const stdinInput = typeof input === 'string' ? input : '';
    try {
        const outcome = await executeCode(language, code, stdinInput, true);
        return res.status(outcome.status).json({
            source: outcome.source,
            classification: outcome.classification,
            stdout: outcome.stdout,
            stderr: outcome.stderr,
            error: outcome.error,
        });
    } catch (error: any) {
        console.error('CRITICAL: Server execution error', error);
        return res.status(500).json({ error: 'Server execution failed' });
    }
});

app.post('/grade', authMiddleware, rateLimitMiddleware, async (req, res) => {
    const { language, code, testCases } = req.body;
    if (!language || !code) {
        return res.status(400).json({ error: 'Language and code are required' });
    }
    if (!LANGUAGE_MAP[String(language).toLowerCase()]) {
        return res.status(400).json({ error: 'Unsupported language' });
    }
    if (!Array.isArray(testCases) || testCases.length === 0) {
        return res.status(400).json({ error: 'At least one test case is required' });
    }
    if (testCases.length > 20) {
        return res.status(400).json({ error: 'Maximum 20 test cases allowed per request' });
    }

    try {
        const results = [];
        let passedCount = 0;
        let totalRuntimeMs = 0;

        for (let i = 0; i < testCases.length; i++) {
            const tc = testCases[i] || {};
            const tcInput = typeof tc.input === 'string' ? tc.input : '';
            const expectedOutput = typeof tc.expectedOutput === 'string' ? tc.expectedOutput : '';

            const outcome = await executeCode(language, code, tcInput, false);
            const passed =
                outcome.ok &&
                normalizeOutput(outcome.stdout) === normalizeOutput(expectedOutput);

            if (passed) passedCount++;
            totalRuntimeMs += outcome.runtimeMs;

            results.push({
                index: i,
                passed,
                classification: outcome.classification,
                input: tcInput,
                expectedOutput,
                actualOutput: outcome.stdout,
                stderr: outcome.stderr,
                error: outcome.error,
                runtimeMs: outcome.runtimeMs,
                source: outcome.source,
            });
        }

        return res.json({
            summary: {
                passed: passedCount,
                total: testCases.length,
                totalRuntimeMs,
            },
            results,
        });
    } catch (error: any) {
        console.error('CRITICAL: Server grading error', error);
        return res.status(500).json({ error: 'Server grading failed' });
    }
});

app.post('/compare', authMiddleware, heavyRateLimitMiddleware, async (req, res) => {
    const { solutions, testCases } = req.body;
    if (!Array.isArray(solutions) || solutions.length === 0) {
        return res.status(400).json({ error: 'At least one language solution is required' });
    }
    if (solutions.length > 5) {
        return res.status(400).json({ error: 'Maximum 5 solutions allowed per comparison' });
    }
    if (!Array.isArray(testCases) || testCases.length === 0) {
        return res.status(400).json({ error: 'At least one test case is required' });
    }
    if (testCases.length > 20) {
        return res.status(400).json({ error: 'Maximum 20 test cases allowed per request' });
    }

    for (const sol of solutions) {
        if (!sol?.language || typeof sol?.code !== 'string' || !sol.code.trim()) {
            return res.status(400).json({ error: 'Each solution must include a language and non-empty code' });
        }
        if (!LANGUAGE_MAP[String(sol.language).toLowerCase()]) {
            return res.status(400).json({ error: `Unsupported language: ${sol.language}` });
        }
    }

    try {
        const results = await runExclusiveTimedJob(async () => {
            const collected = [];
            for (let sIdx = 0; sIdx < solutions.length; sIdx++) {
                const sol = solutions[sIdx] as { language: string; code: string; label?: string };
                const label = typeof sol.label === 'string' && sol.label.trim()
                    ? sol.label.trim()
                    : sol.language;
                let passedCount = 0;
                let totalCompileMs = 0;
                let totalRunMs = 0;
                let overallStatus = 'Success';
                const cases = [];

                for (let i = 0; i < testCases.length; i++) {
                    const tc = testCases[i] || {};
                    const tcInput = typeof tc.input === 'string' ? tc.input : '';
                    const expectedOutput = typeof tc.expectedOutput === 'string' ? tc.expectedOutput : '';
                    const hasExpected = expectedOutput.trim().length > 0;

                    const outcome = await executeCode(sol.language, sol.code, tcInput, false, true);
                    const passed = hasExpected
                        ? outcome.ok && normalizeOutput(outcome.stdout) === normalizeOutput(expectedOutput)
                        : outcome.ok;

                    if (passed) passedCount++;
                    if (!outcome.ok && overallStatus === 'Success') {
                        overallStatus = outcome.classification;
                    }
                    totalCompileMs += outcome.compileMs;
                    totalRunMs += outcome.runMs;

                    cases.push({
                        index: i,
                        passed,
                        classification: outcome.classification,
                        actualOutput: outcome.stdout,
                        expectedOutput,
                        stderr: outcome.stderr,
                        error: outcome.error,
                        compileMs: outcome.compileMs,
                        runMs: outcome.runMs,
                    });
                }

                if (overallStatus === 'Success' && passedCount < testCases.length) {
                    overallStatus = 'Wrong Answer';
                }

                collected.push({
                    label,
                    language: sol.language,
                    status: overallStatus,
                    passed: passedCount,
                    total: testCases.length,
                    compileMs: Math.round(totalCompileMs * 10) / 10,
                    runMs: Math.round(totalRunMs * 10) / 10,
                    cases,
                });
            }
            return collected;
        });

        return res.json({ results });
    } catch (error: any) {
        console.error('CRITICAL: Server comparison error', error);
        return res.status(500).json({ error: 'Server comparison failed' });
    }
});

app.post('/benchmark', authMiddleware, heavyRateLimitMiddleware, async (req, res) => {
    const { solutions, mode, generator, cases } = req.body;
    if (!Array.isArray(solutions) || solutions.length === 0 || solutions.length > 5) {
        return res.status(400).json({ error: 'Provide 1 to 5 language solutions' });
    }
    for (const sol of solutions) {
        if (!sol?.language || typeof sol?.code !== 'string' || !sol.code.trim()) {
            return res.status(400).json({ error: 'Each solution needs a language and non-empty code' });
        }
        if (!LANGUAGE_MAP[String(sol.language).toLowerCase()]) {
            return res.status(400).json({ error: `Unsupported language: ${sol.language}` });
        }
    }

    try {
        const payload = await runExclusiveTimedJob(async () => {
            const overallStart = performance.now();
            const resolvedCases: Array<{ n: number; input: string; expectedOutput?: string }> = [];

            if (mode === 'generator') {
                const genLang = generator?.language === 'nodejs' ? 'nodejs' : 'python';
                const genCode = typeof generator?.code === 'string' ? generator.code : '';
                const sizes: number[] = Array.isArray(generator?.sizes)
                    ? generator.sizes.map(Number).filter((x: number) => Number.isFinite(x) && x > 0)
                    : [100, 1000, 10000];

                if (!genCode.trim()) {
                    return { status: 400, body: { error: 'Generator script is required' } };
                }
                if (sizes.length === 0 || sizes.length > 5) {
                    return { status: 400, body: { error: 'Provide 1 to 5 n values' } };
                }

                for (const n of sizes) {
                    const genOutcome = await executeCode(
                        genLang,
                        genCode,
                        String(n),
                        false,
                        false,
                        GENERATOR_MAX_OUTPUT_BYTES
                    );
                    if (!genOutcome.ok) {
                        return {
                            status: 400,
                            body: { error: `Generator failed for n=${n}: ${genOutcome.error || genOutcome.stderr}` },
                        };
                    }
                    resolvedCases.push({ n, input: genOutcome.stdout });
                }
            } else {
                if (!Array.isArray(cases) || cases.length === 0 || cases.length > 5) {
                    return { status: 400, body: { error: 'Provide 1 to 5 manual benchmark cases' } };
                }
                for (let i = 0; i < cases.length; i++) {
                    const c = cases[i] || {};
                    const n = Number(c.n) || i + 1;
                    resolvedCases.push({
                        n,
                        input: typeof c.input === 'string' ? c.input : '',
                        expectedOutput: typeof c.expectedOutput === 'string' && c.expectedOutput.length > 0
                            ? c.expectedOutput
                            : undefined,
                    });
                }
            }

            const results: BenchmarkCellResult[] = [];
            let overallTimedOut = false;

            for (const rc of resolvedCases) {
                const caseCells: BenchmarkCellResult[] = [];
                for (const sol of solutions) {
                    if (performance.now() - overallStart > BENCHMARK_OVERALL_LIMIT_MS) {
                        overallTimedOut = true;
                        break;
                    }
                    const cell = await runBenchmarkCell(sol.language, sol.code, rc.n, rc.input);
                    caseCells.push(cell);
                }

                const okCells = caseCells.filter((c) => c.status === 'ok');
                if (rc.expectedOutput !== undefined) {
                    const expectedNorm = normalizeOutput(rc.expectedOutput);
                    for (const c of okCells) {
                        if (normalizeOutput(c.stdout) !== expectedNorm) {
                            c.status = 'wrong_answer';
                            c.error = 'Output did not match expected output';
                        }
                    }
                } else if (okCells.length > 1) {
                    const counts = new Map<string, number>();
                    for (const c of okCells) {
                        const norm = normalizeOutput(c.stdout);
                        counts.set(norm, (counts.get(norm) || 0) + 1);
                    }
                    let consensusOut = '';
                    let maxCount = 0;
                    for (const [out, cnt] of counts.entries()) {
                        if (cnt > maxCount) {
                            maxCount = cnt;
                            consensusOut = out;
                        }
                    }
                    for (const c of okCells) {
                        const norm = normalizeOutput(c.stdout);
                        if (maxCount === 1 || norm !== consensusOut) {
                            c.status = 'wrong_answer';
                            c.error = maxCount === 1
                                ? 'Outputs differed across all languages'
                                : 'Output disagreed with majority of languages';
                        }
                    }
                }

                results.push(...caseCells);
                if (overallTimedOut) break;
            }

            return {
                status: 200,
                body: {
                    overallTimedOut,
                    sizes: resolvedCases.map((c) => c.n),
                    results,
                },
            };
        });

        return res.status(payload.status).json(payload.body);
    } catch (error: any) {
        console.error('CRITICAL: Server benchmark error', error);
        return res.status(500).json({ error: 'Server benchmark failed' });
    }
});

app.listen(PORT, () => {
    console.log(`Polyglot API listening on port ${PORT}`);
    cleanupStaleTempDirs()
        .then(({ removed, errors }) => {
            if (removed.length > 0 || errors > 0) {
                console.log(`Startup temp cleanup: removed ${removed.length} stale dir(s), ${errors} error(s)`);
            }
        })
        .catch((err) => console.error('Startup temp cleanup failed:', err));
});
