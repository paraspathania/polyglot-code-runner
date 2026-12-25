import express from 'express';
import { spawn } from 'child_process';
import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { createClient } from 'redis';
import cors from 'cors';

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));

// Serve static frontend files
app.use(express.static(path.join(__dirname, '../public')));

const redisClient = createClient({ url: process.env.REDIS_URL || 'redis://redis:6379' });
redisClient.on('error', (err) => console.error('Redis Client Error', err));
redisClient.connect().catch(console.error);

const PORT = process.env.PORT || 3000;
const TEMP_DIR = '/app/temp'; // inside the API container
const HOST_TEMP_DIR = process.env.HOST_TEMP_DIR || path.join(process.cwd(), 'temp_files'); // on the host

const EXEC_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_BYTES = 64 * 1024; // 64 KB per stream
const PIDS_LIMIT = '64';
const TMPFS_SPEC = '/tmp:rw,exec,nosuid,nodev,size=32m';
const MAX_CONCURRENT_CONTAINERS = 4;

// Global cap on concurrently running containers across all endpoints
let activeContainers = 0;
const containerWaiters: Array<() => void> = [];

async function withContainerSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (activeContainers >= MAX_CONCURRENT_CONTAINERS) {
        await new Promise<void>((resolve) => containerWaiters.push(resolve));
    }
    activeContainers++;
    try {
        return await fn();
    } finally {
        activeContainers--;
        const next = containerWaiters.shift();
        if (next) next();
    }
}

// Shared sequential queue for /compare and /benchmark so concurrent requests don't skew timings
let timedJobTail: Promise<void> = Promise.resolve();

function runExclusiveTimedJob<T>(fn: () => Promise<T>): Promise<T> {
    const run = timedJobTail.then(fn, fn);
    timedJobTail = run.then(() => undefined, () => undefined);
    return run;
}

interface LanguageConfig {
    fileName: string;
    image: string;
    timedShellCmd: string;
}

const LANGUAGE_MAP: Record<string, LanguageConfig> = {
    python: {
        fileName: 'main.py',
        image: 'polyglot-runner-python:latest',
        timedShellCmd: 'T0=$(date +%s%N); T1=$T0; python /code/main.py; RC=$?; T2=$(date +%s%N); echo "__OMNICODE_TIMING__:$T0:$T1:$T2" >&2; exit $RC',
    },
    nodejs: {
        fileName: 'main.js',
        image: 'polyglot-runner-nodejs:latest',
        timedShellCmd: 'T0=$(date +%s%N); T1=$T0; node /code/main.js; RC=$?; T2=$(date +%s%N); echo "__OMNICODE_TIMING__:$T0:$T1:$T2" >&2; exit $RC',
    },
    javascript: {
        fileName: 'main.js',
        image: 'polyglot-runner-nodejs:latest',
        timedShellCmd: 'T0=$(date +%s%N); T1=$T0; node /code/main.js; RC=$?; T2=$(date +%s%N); echo "__OMNICODE_TIMING__:$T0:$T1:$T2" >&2; exit $RC',
    },
    c: {
        fileName: 'main.c',
        image: 'polyglot-runner-c:latest',
        timedShellCmd: 'T0=$(date +%s%N); gcc -O2 /code/main.c -o /tmp/a.out; RC=$?; T1=$(date +%s%N); if [ $RC -eq 0 ]; then /tmp/a.out; RC=$?; fi; T2=$(date +%s%N); echo "__OMNICODE_TIMING__:$T0:$T1:$T2" >&2; exit $RC',
    },
    cpp: {
        fileName: 'main.cpp',
        image: 'polyglot-runner-cpp:latest',
        timedShellCmd: 'T0=$(date +%s%N); g++ -O2 /code/main.cpp -o /tmp/a.out; RC=$?; T1=$(date +%s%N); if [ $RC -eq 0 ]; then /tmp/a.out; RC=$?; fi; T2=$(date +%s%N); echo "__OMNICODE_TIMING__:$T0:$T1:$T2" >&2; exit $RC',
    },
    'c++': {
        fileName: 'main.cpp',
        image: 'polyglot-runner-cpp:latest',
        timedShellCmd: 'T0=$(date +%s%N); g++ -O2 /code/main.cpp -o /tmp/a.out; RC=$?; T1=$(date +%s%N); if [ $RC -eq 0 ]; then /tmp/a.out; RC=$?; fi; T2=$(date +%s%N); echo "__OMNICODE_TIMING__:$T0:$T1:$T2" >&2; exit $RC',
    },
    java: {
        fileName: 'Main.java',
        image: 'polyglot-runner-java:latest',
        timedShellCmd: 'T0=$(date +%s%N); javac -d /tmp /code/Main.java; RC=$?; T1=$(date +%s%N); if [ $RC -eq 0 ]; then java -cp /tmp Main; RC=$?; fi; T2=$(date +%s%N); echo "__OMNICODE_TIMING__:$T0:$T1:$T2" >&2; exit $RC',
    },
};

// Ensure base temp directory exists locally with traversable permissions
fs.mkdir(TEMP_DIR, { recursive: true, mode: 0o755 }).catch(console.error);

function forceRemoveContainer(containerName: string): Promise<void> {
    return new Promise((resolve) => {
        const rm = spawn('docker', ['rm', '-f', containerName], { stdio: 'ignore' });
        rm.on('close', () => resolve());
        rm.on('error', () => resolve());
    });
}

interface DockerRunResult {
    exitCode: number | null;
    stdout: string;
    stderr: string;
    timedOut: boolean;
    outputTruncated: boolean;
    spawnError: string | null;
    compileMs: number;
    runMs: number;
}

function nsDiffToMs(startNs: string, endNs: string): number {
    try {
        const diff = BigInt(endNs) - BigInt(startNs);
        if (diff <= 0n) return 0;
        return Math.round(Number(diff) / 1e5) / 10; // 0.1ms precision
    } catch {
        return 0;
    }
}

function runInDocker(
    containerName: string,
    hostRunDir: string,
    runnerImage: string,
    containerFilePath: string,
    input: string,
    timedShellCmd?: string,
    maxOutputBytes = MAX_OUTPUT_BYTES
): Promise<DockerRunResult> {
    return withContainerSlot(() => new Promise((resolve) => {
        const dockerArgs = [
            'run',
            '-i',
            '--rm',
            '--name', containerName,
            '--memory=256m',
            '--cpus=0.5',
            `--pids-limit=${PIDS_LIMIT}`,
            '--network', 'none',
            '--cap-drop=ALL',
            '--security-opt', 'no-new-privileges',
            '--read-only',
            '--tmpfs', TMPFS_SPEC,
            '-v', `${hostRunDir}:/code:ro`,
        ];

        if (timedShellCmd) {
            dockerArgs.push('--entrypoint', 'sh', runnerImage, '-c', timedShellCmd);
        } else {
            dockerArgs.push(runnerImage, containerFilePath);
        }

        const child = spawn('docker', dockerArgs, { stdio: ['pipe', 'pipe', 'pipe'] });

        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let timedOut = false;
        let outputTruncated = false;
        let settled = false;

        const appendChunk = (
            chunk: Buffer,
            chunks: Buffer[],
            currentBytes: number
        ): number => {
            if (currentBytes >= maxOutputBytes) {
                outputTruncated = true;
                return currentBytes;
            }
            const remaining = maxOutputBytes - currentBytes;
            if (chunk.length > remaining) {
                chunks.push(chunk.subarray(0, remaining));
                outputTruncated = true;
                return maxOutputBytes;
            }
            chunks.push(chunk);
            return currentBytes + chunk.length;
        };

        const killAndRemove = () => {
            child.kill('SIGKILL');
            forceRemoveContainer(containerName).catch(() => {});
        };

        const timer = setTimeout(() => {
            timedOut = true;
            killAndRemove();
        }, EXEC_TIMEOUT_MS);

        child.stdout.on('data', (chunk: Buffer) => {
            stdoutBytes = appendChunk(chunk, stdoutChunks, stdoutBytes);
            if (outputTruncated) {
                killAndRemove();
            }
        });

        child.stderr.on('data', (chunk: Buffer) => {
            stderrBytes = appendChunk(chunk, stderrChunks, stderrBytes);
            if (outputTruncated) {
                killAndRemove();
            }
        });

        // Ignore EPIPE if the container exits before reading all of stdin
        child.stdin.on('error', () => {});
        if (input) {
            child.stdin.write(input);
        }
        child.stdin.end();

        const finish = (exitCode: number | null, spawnError: string | null) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);

            let stdout = Buffer.concat(stdoutChunks).toString('utf8').trim();
            let stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
            let compileMs = 0;
            let runMs = 0;

            if (timedShellCmd) {
                const match = stderr.match(/__OMNICODE_TIMING__:(\d+):(\d+):(\d+)/);
                if (match) {
                    compileMs = nsDiffToMs(match[1], match[2]);
                    runMs = nsDiffToMs(match[2], match[3]);
                    stderr = stderr.replace(/\n?__OMNICODE_TIMING__:\d+:\d+:\d+\s*/g, '').trim();
                }
            }

            if (outputTruncated) {
                const notice = `\n[Output truncated at ${Math.round(maxOutputBytes / 1024)}KB limit]`;
                if (stdoutBytes >= maxOutputBytes) stdout += notice;
                if (stderrBytes >= maxOutputBytes) stderr += notice;
            }

            resolve({
                exitCode,
                stdout,
                stderr,
                timedOut,
                outputTruncated,
                spawnError,
                compileMs,
                runMs,
            });
        };

        child.on('error', (err) => {
            finish(null, err.message);
        });

        child.on('close', (code) => {
            finish(code, null);
        });
    }));
}

interface ExecuteOutcome {
    ok: boolean;
    status: number;
    source: 'cache' | 'execution';
    stdout: string;
    stderr: string;
    error: string | null;
    runtimeMs: number;
    compileMs: number;
    runMs: number;
}

async function executeCode(
    language: string,
    code: string,
    stdinInput: string,
    useCache = true,
    measureTiming = false,
    maxOutputBytes = MAX_OUTPUT_BYTES
): Promise<ExecuteOutcome> {
    const langConfig = LANGUAGE_MAP[String(language).toLowerCase()];
    if (!langConfig) {
        return {
            ok: false,
            status: 400,
            source: 'execution',
            stdout: '',
            stderr: '',
            error: 'Unsupported language',
            runtimeMs: 0,
            compileMs: 0,
            runMs: 0,
        };
    }

    const cacheKey = crypto
        .createHash('sha256')
        .update(`${language}:${code}:${stdinInput}`)
        .digest('hex');

    if (useCache) {
        try {
            const cachedResult = await redisClient.get(cacheKey);
            if (cachedResult) {
                const parsed = JSON.parse(cachedResult);
                return {
                    ok: true,
                    status: 200,
                    source: 'cache',
                    stdout: parsed.stdout ?? '',
                    stderr: parsed.stderr ?? '',
                    error: null,
                    runtimeMs: parsed.runtimeMs ?? 0,
                    compileMs: 0,
                    runMs: 0,
                };
            }
        } catch (e) {
            console.error('Redis cache error', e);
        }
    }

    const runId = crypto.randomUUID();
    const containerName = `omnicode-run-${runId}`;
    const localRunDir = path.join(TEMP_DIR, runId);
    const localFilePath = path.join(localRunDir, langConfig.fileName);

    // Join with forward slashes for Docker host bind mount compatibility (Windows & Linux)
    const normalizedHostTemp = HOST_TEMP_DIR.replace(/\\/g, '/').replace(/\/+$/, '');
    const hostRunDir = `${normalizedHostTemp}/${runId}`;
    const containerFilePath = `/code/${langConfig.fileName}`;

    const startTime = performance.now();

    try {
        // Create an isolated per-run directory readable by the non-root runner user
        await fs.mkdir(localRunDir, { recursive: true, mode: 0o755 });
        await fs.chmod(localRunDir, 0o755);
        await fs.writeFile(localFilePath, code, { mode: 0o644 });
        await fs.chmod(localFilePath, 0o644);

        const runResult = await runInDocker(
            containerName,
            hostRunDir,
            langConfig.image,
            containerFilePath,
            stdinInput,
            measureTiming ? langConfig.timedShellCmd : undefined,
            maxOutputBytes
        );
        const runtimeMs = Math.round(performance.now() - startTime);

        if (runResult.spawnError) {
            return {
                ok: false,
                status: 500,
                source: 'execution',
                stdout: runResult.stdout,
                stderr: runResult.stderr,
                error: `Failed to start container: ${runResult.spawnError}`,
                runtimeMs,
                compileMs: runResult.compileMs,
                runMs: runResult.runMs,
            };
        }

        if (runResult.timedOut) {
            return {
                ok: false,
                status: 400,
                source: 'execution',
                stdout: runResult.stdout,
                stderr: runResult.stderr,
                error: `Execution timed out after ${EXEC_TIMEOUT_MS / 1000}s`,
                runtimeMs,
                compileMs: runResult.compileMs,
                runMs: runResult.runMs,
            };
        }

        if (runResult.outputTruncated) {
            return {
                ok: false,
                status: 400,
                source: 'execution',
                stdout: runResult.stdout,
                stderr: runResult.stderr,
                error: `Output exceeded ${Math.round(maxOutputBytes / 1024)}KB limit`,
                runtimeMs,
                compileMs: runResult.compileMs,
                runMs: runResult.runMs,
            };
        }

        if (runResult.exitCode !== 0) {
            return {
                ok: false,
                status: 400,
                source: 'execution',
                stdout: runResult.stdout,
                stderr: runResult.stderr,
                error: `Process exited with code ${runResult.exitCode}`,
                runtimeMs,
                compileMs: runResult.compileMs,
                runMs: runResult.runMs,
            };
        }

        const toCache = {
            stdout: runResult.stdout,
            stderr: runResult.stderr,
            error: null,
            runtimeMs,
        };

        if (useCache) {
            try {
                await redisClient.setEx(cacheKey, 3600, JSON.stringify(toCache));
            } catch (e) {
                console.error('Redis save error', e);
            }
        }

        return {
            ok: true,
            status: 200,
            source: 'execution',
            stdout: runResult.stdout,
            stderr: runResult.stderr,
            error: null,
            runtimeMs,
            compileMs: runResult.compileMs,
            runMs: runResult.runMs,
        };
    } finally {
        await fs.rm(localRunDir, { recursive: true, force: true }).catch((err) => {
            console.error(`Failed to clean up run directory ${localRunDir}:`, err);
        });
    }
}

app.post('/execute', async (req, res) => {
    const { language, code, input } = req.body;
    if (!language || !code) {
        return res.status(400).json({ error: 'Language and code are required' });
    }

    const stdinInput = typeof input === 'string' ? input : '';
    try {
        const outcome = await executeCode(language, code, stdinInput, true);
        return res.status(outcome.status).json({
            source: outcome.source,
            stdout: outcome.stdout,
            stderr: outcome.stderr,
            error: outcome.error,
        });
    } catch (error: any) {
        console.error('CRITICAL: Server execution error', error);
        return res.status(500).json({ error: 'Server Execution failed', details: error.message });
    }
});

function normalizeOutput(text: string): string {
    return text.replace(/\r\n/g, '\n').trim();
}

app.post('/grade', async (req, res) => {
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
        return res.status(500).json({ error: 'Server grading failed', details: error.message });
    }
});

app.post('/compare', async (req, res) => {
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
            // Run sequentially so languages do not compete for CPU during timing comparison
            for (const sol of solutions as Array<{ language: string; code: string }>) {
                let passedCount = 0;
                let totalCompileMs = 0;
                let totalRunMs = 0;
                const cases = [];

                for (let i = 0; i < testCases.length; i++) {
                    const tc = testCases[i] || {};
                    const tcInput = typeof tc.input === 'string' ? tc.input : '';
                    const expectedOutput = typeof tc.expectedOutput === 'string' ? tc.expectedOutput : '';

                    // Never use cached results for comparison timings
                    const outcome = await executeCode(sol.language, sol.code, tcInput, false, true);
                    const passed =
                        outcome.ok &&
                        normalizeOutput(outcome.stdout) === normalizeOutput(expectedOutput);

                    if (passed) passedCount++;
                    totalCompileMs += outcome.compileMs;
                    totalRunMs += outcome.runMs;

                    cases.push({
                        index: i,
                        passed,
                        actualOutput: outcome.stdout,
                        expectedOutput,
                        stderr: outcome.stderr,
                        error: outcome.error,
                        compileMs: outcome.compileMs,
                        runMs: outcome.runMs,
                    });
                }

                collected.push({
                    language: sol.language,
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
        return res.status(500).json({ error: 'Server comparison failed', details: error.message });
    }
});

const BENCHMARK_TIMEOUT_MS = 30_000;
const BENCHMARK_OVERALL_LIMIT_MS = 120_000;
const GENERATOR_MAX_OUTPUT_BYTES = 1024 * 1024; // 1 MB for generated benchmark inputs

interface BenchmarkSpec {
    compileCmd: string;
    runCmd: string;
}

const BENCHMARK_COMMANDS: Record<string, BenchmarkSpec> = {
    python: { compileCmd: ':', runCmd: 'python /code/main.py' },
    nodejs: { compileCmd: ':', runCmd: 'node /code/main.js' },
    javascript: { compileCmd: ':', runCmd: 'node /code/main.js' },
    c: { compileCmd: 'gcc -O2 /code/main.c -o /tmp/a.out', runCmd: '/tmp/a.out' },
    cpp: { compileCmd: 'g++ -O2 /code/main.cpp -o /tmp/a.out', runCmd: '/tmp/a.out' },
    'c++': { compileCmd: 'g++ -O2 /code/main.cpp -o /tmp/a.out', runCmd: '/tmp/a.out' },
    java: { compileCmd: 'javac -d /tmp /code/Main.java', runCmd: 'java -cp /tmp Main' },
};

function buildBenchmarkShellCmd(spec: BenchmarkSpec): string {
    return [
        'cat > /tmp/in.txt',
        'T0=$(date +%s%N)',
        spec.compileCmd,
        'RC=$?',
        'T1=$(date +%s%N)',
        'if [ $RC -ne 0 ]; then echo "__OMNI_BENCH__:COMPILE_ERR:$T0:$T1:0:0" >&2; exit $RC; fi',
        `${spec.runCmd} < /tmp/in.txt > /dev/null 2>&1`,
        'RC=$?',
        `if [ $RC -ne 0 ]; then ${spec.runCmd} < /tmp/in.txt; exit $?; fi`,
        'RUN_TIMES=""',
        'MAX_RSS=0',
        'i=1',
        'while [ $i -le 5 ]; do',
        '  TS=$(date +%s%N)',
        '  if [ $i -eq 1 ]; then',
        `    /usr/bin/time -v ${spec.runCmd} < /tmp/in.txt 2> /tmp/time.err`,
        '    RC=$?',
        '  else',
        `    /usr/bin/time -v ${spec.runCmd} < /tmp/in.txt > /dev/null 2> /tmp/time.err`,
        '    RC=$?',
        '  fi',
        '  TE=$(date +%s%N)',
        '  if [ $RC -ne 0 ]; then grep -v "Command exited" /tmp/time.err >&2; exit $RC; fi',
        '  RSS=$(awk -F\': \' \'/Maximum resident set size/{print $2}\' /tmp/time.err)',
        '  [ -z "$RSS" ] && RSS=0',
        '  if [ "$RSS" -gt "$MAX_RSS" ] 2>/dev/null; then MAX_RSS=$RSS; fi',
        '  DIFF=$((TE - TS))',
        '  if [ -z "$RUN_TIMES" ]; then RUN_TIMES="$DIFF"; else RUN_TIMES="$RUN_TIMES,$DIFF"; fi',
        '  i=$((i + 1))',
        'done',
        'echo "__OMNI_BENCH__:OK:$T0:$T1:$MAX_RSS:$RUN_TIMES" >&2',
    ].join('\n');
}

interface BenchmarkCellResult {
    language: string;
    n: number;
    status: 'ok' | 'wrong_answer' | 'timeout' | 'oom' | 'error';
    compileMs: number;
    medianRunMs: number;
    minRunMs: number;
    maxRunMs: number;
    peakMemKb: number;
    stdout: string;
    stderr: string;
    error: string | null;
}

async function runBenchmarkCell(
    language: string,
    code: string,
    n: number,
    input: string
): Promise<BenchmarkCellResult> {
    const langKey = String(language).toLowerCase();
    const langConfig = LANGUAGE_MAP[langKey];
    const spec = BENCHMARK_COMMANDS[langKey];

    const runId = crypto.randomUUID();
    const containerName = `omnicode-bench-${runId}`;
    const localRunDir = path.join(TEMP_DIR, runId);
    const localFilePath = path.join(localRunDir, langConfig.fileName);
    const normalizedHostTemp = HOST_TEMP_DIR.replace(/\\/g, '/').replace(/\/+$/, '');
    const hostRunDir = `${normalizedHostTemp}/${runId}`;
    const containerFilePath = `/code/${langConfig.fileName}`;

    try {
        await fs.mkdir(localRunDir, { recursive: true, mode: 0o755 });
        await fs.chmod(localRunDir, 0o755);
        await fs.writeFile(localFilePath, code, { mode: 0o644 });
        await fs.chmod(localFilePath, 0o644);

        const benchCmd = buildBenchmarkShellCmd(spec);
        // Use a dedicated spawn with BENCHMARK_TIMEOUT_MS, bounded by global container cap
        const runResult = await withContainerSlot(() => new Promise<DockerRunResult>((resolve) => {
            const dockerArgs = [
                'run', '-i', '--rm',
                '--name', containerName,
                '--memory=256m',
                '--cpus=0.5',
                `--pids-limit=${PIDS_LIMIT}`,
                '--network', 'none',
                '--cap-drop=ALL',
                '--security-opt', 'no-new-privileges',
                '--read-only',
                '--tmpfs', TMPFS_SPEC,
                '-v', `${hostRunDir}:/code:ro`,
                '--entrypoint', 'sh',
                langConfig.image,
                '-c', benchCmd,
            ];

            const child = spawn('docker', dockerArgs, { stdio: ['pipe', 'pipe', 'pipe'] });
            const stdoutChunks: Buffer[] = [];
            const stderrChunks: Buffer[] = [];
            let stdoutBytes = 0;
            let stderrBytes = 0;
            let timedOut = false;
            let outputTruncated = false;
            let settled = false;

            const append = (chunk: Buffer, chunks: Buffer[], cur: number): number => {
                if (cur >= MAX_OUTPUT_BYTES) { outputTruncated = true; return cur; }
                const rem = MAX_OUTPUT_BYTES - cur;
                if (chunk.length > rem) {
                    chunks.push(chunk.subarray(0, rem));
                    outputTruncated = true;
                    return MAX_OUTPUT_BYTES;
                }
                chunks.push(chunk);
                return cur + chunk.length;
            };

            const killAndRemove = () => {
                child.kill('SIGKILL');
                forceRemoveContainer(containerName).catch(() => {});
            };

            const timer = setTimeout(() => {
                timedOut = true;
                killAndRemove();
            }, BENCHMARK_TIMEOUT_MS);

            child.stdout.on('data', (c: Buffer) => {
                stdoutBytes = append(c, stdoutChunks, stdoutBytes);
                if (outputTruncated) killAndRemove();
            });
            child.stderr.on('data', (c: Buffer) => {
                stderrBytes = append(c, stderrChunks, stderrBytes);
                if (outputTruncated) killAndRemove();
            });
            child.stdin.on('error', () => {});
            if (input) child.stdin.write(input);
            child.stdin.end();

            const done = (exitCode: number | null, spawnError: string | null) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve({
                    exitCode,
                    stdout: Buffer.concat(stdoutChunks).toString('utf8').trim(),
                    stderr: Buffer.concat(stderrChunks).toString('utf8').trim(),
                    timedOut,
                    outputTruncated,
                    spawnError,
                    compileMs: 0,
                    runMs: 0,
                });
            };

            child.on('error', (err) => done(null, err.message));
            child.on('close', (code) => done(code, null));
        }));

        let stderr = runResult.stderr;
        const benchMatch = stderr.match(/__OMNI_BENCH__:(OK|COMPILE_ERR):(\d+):(\d+):(\d+):([0-9,]+)/);
        stderr = stderr.replace(/\n?__OMNI_BENCH__:(OK|COMPILE_ERR):\d+:\d+:\d+:[0-9,]+\s*/g, '').trim();

        if (runResult.timedOut) {
            return {
                language, n, status: 'timeout',
                compileMs: 0, medianRunMs: 0, minRunMs: 0, maxRunMs: 0, peakMemKb: 0,
                stdout: runResult.stdout, stderr,
                error: `Timed out after ${BENCHMARK_TIMEOUT_MS / 1000}s`,
            };
        }

        const isOom =
            runResult.exitCode === 137 ||
            /MemoryError|OutOfMemoryError|std::bad_alloc|Cannot allocate memory/i.test(stderr);
        if (isOom) {
            return {
                language, n, status: 'oom',
                compileMs: 0, medianRunMs: 0, minRunMs: 0, maxRunMs: 0, peakMemKb: 262144,
                stdout: runResult.stdout, stderr,
                error: 'Out of memory (256MB limit exceeded)',
            };
        }

        if (runResult.exitCode !== 0 || !benchMatch || benchMatch[1] !== 'OK') {
            const compileMs = benchMatch ? nsDiffToMs(benchMatch[2], benchMatch[3]) : 0;
            return {
                language, n, status: 'error',
                compileMs, medianRunMs: 0, minRunMs: 0, maxRunMs: 0, peakMemKb: 0,
                stdout: runResult.stdout, stderr,
                error: runResult.spawnError || `Exited with code ${runResult.exitCode}`,
            };
        }

        const compileMs = langKey === 'python' || langKey === 'nodejs' || langKey === 'javascript'
            ? 0
            : nsDiffToMs(benchMatch[2], benchMatch[3]);
        const peakMemKb = parseInt(benchMatch[4], 10) || 0;
        const runsMs = benchMatch[5]
            .split(',')
            .map((ns) => Math.round((Number(ns) / 1e5)) / 10)
            .sort((a, b) => a - b);

        const minRunMs = runsMs[0] ?? 0;
        const maxRunMs = runsMs[runsMs.length - 1] ?? 0;
        const medianRunMs = runsMs[Math.floor(runsMs.length / 2)] ?? 0;

        return {
            language,
            n,
            status: 'ok',
            compileMs,
            medianRunMs,
            minRunMs,
            maxRunMs,
            peakMemKb,
            stdout: runResult.stdout,
            stderr,
            error: null,
        };
    } finally {
        await fs.rm(localRunDir, { recursive: true, force: true }).catch(() => {});
    }
}

app.post('/benchmark', async (req, res) => {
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

            // Run sequentially (one container at a time) so languages never compete for CPU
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

                // Verify outputs against expectedOutput if given, or consensus across languages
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
                    // Flag outputs that disagree with consensus (or all if complete tie with >1 unique outputs)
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
        return res.status(500).json({ error: 'Server benchmark failed', details: error.message });
    }
});

app.listen(PORT, () => {
    console.log(`Polyglot API listening on port ${PORT}`);
});
