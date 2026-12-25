import { spawn } from 'child_process';
import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { createClient } from 'redis';
import {
    BENCHMARK_COMMANDS,
    BENCHMARK_TIMEOUT_MS,
    BenchmarkSpec,
    EXEC_TIMEOUT_MS,
    HOST_TEMP_DIR,
    LANGUAGE_MAP,
    MAX_CONCURRENT_CONTAINERS,
    MAX_OUTPUT_BYTES,
    PIDS_LIMIT,
    TEMP_DIR,
    TMPFS_SPEC,
} from './config';

export const redisClient = createClient({ url: process.env.REDIS_URL || 'redis://redis:6379' });
redisClient.on('error', (err) => console.error('Redis Client Error', err));
redisClient.connect().catch(console.error);

// Ensure base temp directory exists locally with traversable permissions
fs.mkdir(TEMP_DIR, { recursive: true, mode: 0o755 }).catch(console.error);

let activeContainers = 0;
const containerWaiters: Array<() => void> = [];

/**
 * Limits total concurrently running Docker containers across all endpoints.
 */
export async function withContainerSlot<T>(fn: () => Promise<T>): Promise<T> {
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

let timedJobTail: Promise<void> = Promise.resolve();

/**
 * Serializes /compare and /benchmark requests so concurrent jobs don't skew timings.
 */
export function runExclusiveTimedJob<T>(fn: () => Promise<T>): Promise<T> {
    const run = timedJobTail.then(fn, fn);
    timedJobTail = run.then(() => undefined, () => undefined);
    return run;
}

export function normalizeOutput(text: string): string {
    return text.replace(/\r\n/g, '\n').trim();
}

function forceRemoveContainer(containerName: string): Promise<void> {
    return new Promise((resolve) => {
        const rm = spawn('docker', ['rm', '-f', containerName], { stdio: 'ignore' });
        rm.on('close', () => resolve());
        rm.on('error', () => resolve());
    });
}

function nsDiffToMs(startNs: string, endNs: string): number {
    try {
        const diff = BigInt(endNs) - BigInt(startNs);
        if (diff <= 0n) return 0;
        return Math.round(Number(diff) / 1e5) / 10;
    } catch {
        return 0;
    }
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

function runDockerContainer(
    containerName: string,
    hostRunDir: string,
    runnerImage: string,
    containerArgs: string[],
    input: string,
    timeoutMs: number,
    maxOutputBytes: number,
    parseTimingLine: boolean
): Promise<DockerRunResult> {
    return withContainerSlot(() => new Promise((resolve) => {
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
            ...containerArgs,
        ];

        const child = spawn('docker', dockerArgs, { stdio: ['pipe', 'pipe', 'pipe'] });
        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let timedOut = false;
        let outputTruncated = false;
        let settled = false;

        const appendChunk = (chunk: Buffer, chunks: Buffer[], cur: number): number => {
            if (cur >= maxOutputBytes) {
                outputTruncated = true;
                return cur;
            }
            const rem = maxOutputBytes - cur;
            if (chunk.length > rem) {
                chunks.push(chunk.subarray(0, rem));
                outputTruncated = true;
                return maxOutputBytes;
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
        }, timeoutMs);

        child.stdout.on('data', (c: Buffer) => {
            stdoutBytes = appendChunk(c, stdoutChunks, stdoutBytes);
            if (outputTruncated) killAndRemove();
        });

        child.stderr.on('data', (c: Buffer) => {
            stderrBytes = appendChunk(c, stderrChunks, stderrBytes);
            if (outputTruncated) killAndRemove();
        });

        child.stdin.on('error', () => {});
        if (input) child.stdin.write(input);
        child.stdin.end();

        const finish = (exitCode: number | null, spawnError: string | null) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);

            let stdout = Buffer.concat(stdoutChunks).toString('utf8').trim();
            let stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
            let compileMs = 0;
            let runMs = 0;

            if (parseTimingLine) {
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

        child.on('error', (err) => finish(null, err.message));
        child.on('close', (code) => finish(code, null));
    }));
}

export interface ExecuteOutcome {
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

export async function executeCode(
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
    const normalizedHostTemp = HOST_TEMP_DIR.replace(/\\/g, '/').replace(/\/+$/, '');
    const hostRunDir = `${normalizedHostTemp}/${runId}`;
    const containerFilePath = `/code/${langConfig.fileName}`;

    const startTime = performance.now();

    try {
        await fs.mkdir(localRunDir, { recursive: true, mode: 0o755 });
        await fs.chmod(localRunDir, 0o755);
        await fs.writeFile(localFilePath, code, { mode: 0o644 });
        await fs.chmod(localFilePath, 0o644);

        const containerArgs = measureTiming
            ? ['--entrypoint', 'sh', langConfig.image, '-c', langConfig.timedShellCmd]
            : [langConfig.image, containerFilePath];

        const runResult = await runDockerContainer(
            containerName,
            hostRunDir,
            langConfig.image,
            containerArgs,
            stdinInput,
            EXEC_TIMEOUT_MS,
            maxOutputBytes,
            measureTiming
        );
        const runtimeMs = Math.round(performance.now() - startTime);

        if (runResult.spawnError) {
            return {
                ok: false, status: 500, source: 'execution',
                stdout: runResult.stdout, stderr: runResult.stderr,
                error: `Failed to start container: ${runResult.spawnError}`,
                runtimeMs, compileMs: runResult.compileMs, runMs: runResult.runMs,
            };
        }

        if (runResult.timedOut) {
            return {
                ok: false, status: 400, source: 'execution',
                stdout: runResult.stdout, stderr: runResult.stderr,
                error: `Execution timed out after ${EXEC_TIMEOUT_MS / 1000}s`,
                runtimeMs, compileMs: runResult.compileMs, runMs: runResult.runMs,
            };
        }

        if (runResult.outputTruncated) {
            return {
                ok: false, status: 400, source: 'execution',
                stdout: runResult.stdout, stderr: runResult.stderr,
                error: `Output exceeded ${Math.round(maxOutputBytes / 1024)}KB limit`,
                runtimeMs, compileMs: runResult.compileMs, runMs: runResult.runMs,
            };
        }

        if (runResult.exitCode !== 0) {
            return {
                ok: false, status: 400, source: 'execution',
                stdout: runResult.stdout, stderr: runResult.stderr,
                error: `Process exited with code ${runResult.exitCode}`,
                runtimeMs, compileMs: runResult.compileMs, runMs: runResult.runMs,
            };
        }

        if (useCache) {
            const toCache = { stdout: runResult.stdout, stderr: runResult.stderr, error: null, runtimeMs };
            redisClient.setEx(cacheKey, 3600, JSON.stringify(toCache)).catch((e) => {
                console.error('Redis save error', e);
            });
        }

        return {
            ok: true, status: 200, source: 'execution',
            stdout: runResult.stdout, stderr: runResult.stderr,
            error: null, runtimeMs, compileMs: runResult.compileMs, runMs: runResult.runMs,
        };
    } finally {
        await fs.rm(localRunDir, { recursive: true, force: true }).catch((err) => {
            console.error(`Failed to clean up run directory ${localRunDir}:`, err);
        });
    }
}

function buildBenchmarkShellCmd(spec: BenchmarkSpec): string {
    return [
        'cat > /tmp/in.txt',
        'T0=$(date +%s%N)',
        spec.compileCmd,
        'RC=$?',
        'T1=$(date +%s%N)',
        'if [ $RC -ne 0 ]; then echo "__OMNICODE_BENCH__:COMPILE_ERR:$T0:$T1:0:0" >&2; exit $RC; fi',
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
        'echo "__OMNICODE_BENCH__:OK:$T0:$T1:$MAX_RSS:$RUN_TIMES" >&2',
    ].join('\n');
}

export interface BenchmarkCellResult {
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

export async function runBenchmarkCell(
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

    try {
        await fs.mkdir(localRunDir, { recursive: true, mode: 0o755 });
        await fs.chmod(localRunDir, 0o755);
        await fs.writeFile(localFilePath, code, { mode: 0o644 });
        await fs.chmod(localFilePath, 0o644);

        const benchCmd = buildBenchmarkShellCmd(spec);
        const runResult = await runDockerContainer(
            containerName,
            hostRunDir,
            langConfig.image,
            ['--entrypoint', 'sh', langConfig.image, '-c', benchCmd],
            input,
            BENCHMARK_TIMEOUT_MS,
            MAX_OUTPUT_BYTES,
            false
        );

        let stderr = runResult.stderr;
        const benchMatch = stderr.match(/__OMNICODE_BENCH__:(OK|COMPILE_ERR):(\d+):(\d+):(\d+):([0-9,]+)/);
        stderr = stderr.replace(/\n?__OMNICODE_BENCH__:(OK|COMPILE_ERR):\d+:\d+:\d+:[0-9,]+\s*/g, '').trim();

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
            .map((ns) => Math.round(Number(ns) / 1e5) / 10)
            .sort((a, b) => a - b);

        return {
            language,
            n,
            status: 'ok',
            compileMs,
            medianRunMs: runsMs[Math.floor(runsMs.length / 2)] ?? 0,
            minRunMs: runsMs[0] ?? 0,
            maxRunMs: runsMs[runsMs.length - 1] ?? 0,
            peakMemKb,
            stdout: runResult.stdout,
            stderr,
            error: null,
        };
    } finally {
        await fs.rm(localRunDir, { recursive: true, force: true }).catch(() => {});
    }
}
