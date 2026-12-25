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
    STALE_TEMP_MAX_AGE_MS,
    TEMP_DIR,
    TMPFS_SPEC,
} from './config';

export const redisClient = createClient({ url: process.env.REDIS_URL || 'redis://redis:6379' });
redisClient.on('error', (err) => console.error('Redis Client Error', err));
redisClient.connect().catch(console.error);

const PROBE_CACHE_TTL_MS = 5_000;
let cachedDockerProbe: { ok: boolean; checkedAt: number } | null = null;
let cachedRedisProbe: { ok: boolean; checkedAt: number } | null = null;

/**
 * Lightweight, 5s-cached check of Docker daemon availability.
 */
export async function checkDockerReady(): Promise<boolean> {
    const now = Date.now();
    if (cachedDockerProbe && now - cachedDockerProbe.checkedAt < PROBE_CACHE_TTL_MS) {
        return cachedDockerProbe.ok;
    }
    const ok = await new Promise<boolean>((resolve) => {
        const child = spawn('docker', ['info', '--format', '{{.ServerVersion}}'], {
            stdio: ['ignore', 'ignore', 'ignore'],
        });
        const timer = setTimeout(() => {
            child.kill('SIGKILL');
            resolve(false);
        }, 2000);
        child.on('error', () => { clearTimeout(timer); resolve(false); });
        child.on('close', (code) => { clearTimeout(timer); resolve(code === 0); });
    });
    cachedDockerProbe = { ok, checkedAt: now };
    return ok;
}

/**
 * Lightweight, 5s-cached check of optional Redis cache/rate-limit store.
 */
export async function checkRedisReady(): Promise<boolean> {
    const now = Date.now();
    if (cachedRedisProbe && now - cachedRedisProbe.checkedAt < PROBE_CACHE_TTL_MS) {
        return cachedRedisProbe.ok;
    }
    let ok = false;
    if (redisClient.isReady) {
        try {
            const pong = await redisClient.ping();
            ok = pong === 'PONG';
        } catch {
            ok = false;
        }
    }
    cachedRedisProbe = { ok, checkedAt: now };
    return ok;
}

// Ensure base temp directory exists locally with traversable permissions
fs.mkdir(TEMP_DIR, { recursive: true, mode: 0o755 }).catch(console.error);

const UUID_DIR_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const JAVA_IDENT_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;
const activeRunIds = new Set<string>();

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

/**
 * Extracts the target Java filename and main class name safely without executing untrusted text.
 */
export function extractJavaClassInfo(code: string): { fileName: string; className: string } {
    const stripped = code
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/\/\/.*$/gm, ' ')
        .replace(/"(?:\\.|[^"\\])*"/g, '""');

    const publicMatch = stripped.match(/\bpublic\s+(?:final\s+|abstract\s+)?class\s+([A-Za-z_][A-Za-z0-9_]*)\b/);
    if (publicMatch && JAVA_IDENT_REGEX.test(publicMatch[1])) {
        return { fileName: `${publicMatch[1]}.java`, className: publicMatch[1] };
    }

    const anyClassMatch = stripped.match(/\bclass\s+([A-Za-z_][A-Za-z0-9_]*)\b/);
    if (anyClassMatch && JAVA_IDENT_REGEX.test(anyClassMatch[1])) {
        return { fileName: `${anyClassMatch[1]}.java`, className: anyClassMatch[1] };
    }

    return { fileName: 'Main.java', className: 'Main' };
}

/**
 * Safely removes stale UUID run directories created by this application.
 * Never deletes non-UUID directories, active run directories, or unrelated files.
 */
export async function cleanupStaleTempDirs(
    tempDir = TEMP_DIR,
    maxAgeMs = STALE_TEMP_MAX_AGE_MS,
    activeIds: Set<string> = activeRunIds
): Promise<{ removed: string[]; errors: number }> {
    const removed: string[] = [];
    let errors = 0;

    let entries;
    try {
        entries = await fs.readdir(tempDir, { withFileTypes: true });
    } catch (err: any) {
        if (err?.code !== 'ENOENT') {
            console.error(`Temp cleanup skipped (cannot read ${tempDir}):`, err?.message || err);
            errors++;
        }
        return { removed, errors };
    }

    const now = Date.now();
    for (const entry of entries) {
        if (!entry.isDirectory() || !UUID_DIR_REGEX.test(entry.name)) {
            continue;
        }
        if (activeIds.has(entry.name)) {
            continue;
        }

        const dirPath = path.join(tempDir, entry.name);
        try {
            const stat = await fs.stat(dirPath);
            if (now - stat.mtimeMs >= maxAgeMs) {
                await fs.rm(dirPath, { recursive: true, force: true });
                removed.push(entry.name);
            }
        } catch (err: any) {
            console.error(`Failed to clean up stale temp directory ${dirPath}:`, err?.message || err);
            errors++;
        }
    }

    return { removed, errors };
}

function forceRemoveContainer(containerName: string): Promise<void> {
    return new Promise((resolve) => {
        const rm = spawn('docker', ['rm', '-f', containerName], { stdio: 'ignore' });
        rm.on('close', () => resolve());
        rm.on('error', () => resolve());
    });
}

/**
 * Inspects Docker container OOMKilled state before the container is removed.
 * Returns null if inspection fails.
 */
export function inspectContainerOom(containerName: string): Promise<boolean | null> {
    return new Promise((resolve) => {
        const child = spawn('docker', ['inspect', '--format', '{{.State.OOMKilled}}', containerName], {
            stdio: ['ignore', 'pipe', 'ignore'],
        });
        let out = '';
        const timer = setTimeout(() => {
            child.kill('SIGKILL');
            resolve(null);
        }, 2000);

        child.stdout.on('data', (chunk: Buffer) => {
            out += chunk.toString('utf8');
        });
        child.on('error', () => {
            clearTimeout(timer);
            resolve(null);
        });
        child.on('close', (code) => {
            clearTimeout(timer);
            if (code !== 0) return resolve(null);
            const trimmed = out.trim().toLowerCase();
            if (trimmed === 'true') return resolve(true);
            if (trimmed === 'false') return resolve(false);
            resolve(null);
        });
    });
}

export type ExecutionClassification =
    | 'Success'
    | 'Compile Error'
    | 'Runtime Error'
    | 'Timeout'
    | 'Out of Memory'
    | 'Execution Failed';

export function classifyExecutionOutcome(params: {
    language: string;
    exitCode: number | null;
    timedOut: boolean;
    oomKilled: boolean | null;
    outputTruncated: boolean;
    stderr: string;
    spawnError: string | null;
    compileFailed?: boolean;
}): { classification: ExecutionClassification; error: string | null; isOom: boolean } {
    const { language, exitCode, timedOut, oomKilled, outputTruncated, stderr, spawnError, compileFailed } = params;
    const lang = String(language).toLowerCase();

    if (spawnError) {
        return {
            classification: 'Execution Failed',
            error: `Failed to start sandbox: ${spawnError}`,
            isOom: false,
        };
    }

    if (timedOut) {
        return {
            classification: 'Timeout',
            error: `Execution timed out`,
            isOom: false,
        };
    }

    // Confirmed OOM from Docker metadata, or stderr OOM exception when inspect is unavailable
    const stderrHasOom = /MemoryError|OutOfMemoryError|std::bad_alloc|Cannot allocate memory/i.test(stderr);
    const isOom = oomKilled === true || (oomKilled === null && stderrHasOom);
    if (isOom) {
        return {
            classification: 'Out of Memory',
            error: 'Out of memory (256MB limit exceeded)',
            isOom: true,
        };
    }

    if (outputTruncated) {
        return {
            classification: 'Runtime Error',
            error: 'Output exceeded size limit',
            isOom: false,
        };
    }

    if (exitCode === 0) {
        return { classification: 'Success', error: null, isOom: false };
    }

    if (compileFailed) {
        return {
            classification: 'Compile Error',
            error: 'Compilation failed',
            isOom: false,
        };
    }

    if ((lang === 'python' || lang === 'nodejs' || lang === 'javascript') &&
        /SyntaxError|IndentationError/i.test(stderr)) {
        return {
            classification: 'Compile Error',
            error: 'Syntax error',
            isOom: false,
        };
    }

    if ((lang === 'c' || lang === 'cpp' || lang === 'c++') &&
        /(\/code\/main\.(c|cpp):\d+:\d+:\s*error:|ld returned \d+ exit status|undefined reference to)/i.test(stderr)) {
        return {
            classification: 'Compile Error',
            error: 'Compilation failed',
            isOom: false,
        };
    }

    if (lang === 'java' &&
        (/\.java:\d+:\s*error:/i.test(stderr) || /error:\s+class .* is public, should be declared/i.test(stderr))) {
        return {
            classification: 'Compile Error',
            error: 'Compilation failed',
            isOom: false,
        };
    }

    if (exitCode === 137) {
        return {
            classification: 'Runtime Error',
            error: 'Process was terminated (SIGKILL, exit code 137)',
            isOom: false,
        };
    }

    return {
        classification: 'Runtime Error',
        error: `Process exited with code ${exitCode}`,
        isOom: false,
    };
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
    oomKilled: boolean | null;
    outputTruncated: boolean;
    spawnError: string | null;
    compileMs: number;
    runMs: number;
}

function runDockerContainer(
    containerName: string,
    hostRunDir: string,
    containerArgs: string[],
    input: string,
    timeoutMs: number,
    maxOutputBytes: number,
    parseTimingLine: boolean
): Promise<DockerRunResult> {
    return withContainerSlot(() => new Promise((resolve) => {
        // Omit --rm so we can inspect State.OOMKilled before removing the container
        const dockerArgs = [
            'run', '-i',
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

        const finish = async (exitCode: number | null, spawnError: string | null) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);

            let oomKilled: boolean | null = null;
            try {
                if (!spawnError && !timedOut && exitCode !== 0) {
                    oomKilled = await inspectContainerOom(containerName);
                }
            } finally {
                await forceRemoveContainer(containerName);
            }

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
                oomKilled,
                outputTruncated,
                spawnError,
                compileMs,
                runMs,
            });
        };

        child.on('error', (err) => { finish(null, err.message); });
        child.on('close', (code) => { finish(code, null); });
    }));
}

export interface ExecuteOutcome {
    ok: boolean;
    status: number;
    classification: ExecutionClassification;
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
    const langKey = String(language).toLowerCase();
    const langConfig = LANGUAGE_MAP[langKey];
    if (!langConfig) {
        return {
            ok: false,
            status: 400,
            classification: 'Execution Failed',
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
                    classification: 'Success',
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

    const javaInfo = langKey === 'java' ? extractJavaClassInfo(code) : null;
    const fileName = javaInfo ? javaInfo.fileName : langConfig.fileName;

    const runId = crypto.randomUUID();
    const containerName = `omnicode-run-${runId}`;
    const localRunDir = path.join(TEMP_DIR, runId);
    const localFilePath = path.join(localRunDir, fileName);
    const normalizedHostTemp = HOST_TEMP_DIR.replace(/\\/g, '/').replace(/\/+$/, '');
    const hostRunDir = `${normalizedHostTemp}/${runId}`;
    const containerFilePath = `/code/${fileName}`;

    const startTime = performance.now();
    activeRunIds.add(runId);

    try {
        await fs.mkdir(localRunDir, { recursive: true, mode: 0o755 });
        await fs.chmod(localRunDir, 0o755);
        await fs.writeFile(localFilePath, code, { mode: 0o644 });
        await fs.chmod(localFilePath, 0o644);

        let containerArgs: string[];
        if (measureTiming) {
            const timedCmd = javaInfo
                ? `T0=$(date +%s%N); javac -d /tmp /code/${javaInfo.fileName}; RC=$?; T1=$(date +%s%N); if [ $RC -eq 0 ]; then java -cp /tmp ${javaInfo.className}; RC=$?; fi; T2=$(date +%s%N); echo "__OMNICODE_TIMING__:$T0:$T1:$T2" >&2; exit $RC`
                : langConfig.timedShellCmd;
            containerArgs = ['--entrypoint', 'sh', langConfig.image, '-c', timedCmd];
        } else if (javaInfo) {
            // Compile to /tmp and run the detected class so both public and non-public classes work reliably
            const javaCmd = `javac -d /tmp /code/${javaInfo.fileName} && java -cp /tmp ${javaInfo.className}`;
            containerArgs = ['--entrypoint', 'sh', langConfig.image, '-c', javaCmd];
        } else {
            containerArgs = [langConfig.image, containerFilePath];
        }

        const runResult = await runDockerContainer(
            containerName,
            hostRunDir,
            containerArgs,
            stdinInput,
            EXEC_TIMEOUT_MS,
            maxOutputBytes,
            measureTiming
        );
        const runtimeMs = Math.round(performance.now() - startTime);

        const outcomeClass = classifyExecutionOutcome({
            language: langKey,
            exitCode: runResult.exitCode,
            timedOut: runResult.timedOut,
            oomKilled: runResult.oomKilled,
            outputTruncated: runResult.outputTruncated,
            stderr: runResult.stderr,
            spawnError: runResult.spawnError,
        });

        let errorMsg = outcomeClass.error;
        if (outcomeClass.classification === 'Timeout') {
            errorMsg = `Execution timed out after ${EXEC_TIMEOUT_MS / 1000}s`;
        } else if (outcomeClass.error === 'Output exceeded size limit') {
            errorMsg = `Output exceeded ${Math.round(maxOutputBytes / 1024)}KB limit`;
        }

        if (outcomeClass.classification === 'Execution Failed') {
            return {
                ok: false,
                status: 500,
                classification: outcomeClass.classification,
                source: 'execution',
                stdout: runResult.stdout,
                stderr: runResult.stderr,
                error: errorMsg,
                runtimeMs,
                compileMs: runResult.compileMs,
                runMs: runResult.runMs,
            };
        }

        if (outcomeClass.classification !== 'Success') {
            return {
                ok: false,
                status: 400,
                classification: outcomeClass.classification,
                source: 'execution',
                stdout: runResult.stdout,
                stderr: runResult.stderr,
                error: errorMsg,
                runtimeMs,
                compileMs: runResult.compileMs,
                runMs: runResult.runMs,
            };
        }

        if (useCache) {
            const toCache = { stdout: runResult.stdout, stderr: runResult.stderr, error: null, runtimeMs };
            redisClient.setEx(cacheKey, 3600, JSON.stringify(toCache)).catch((e) => {
                console.error('Redis save error', e);
            });
        }

        return {
            ok: true,
            status: 200,
            classification: 'Success',
            source: 'execution',
            stdout: runResult.stdout,
            stderr: runResult.stderr,
            error: null,
            runtimeMs,
            compileMs: runResult.compileMs,
            runMs: runResult.runMs,
        };
    } finally {
        activeRunIds.delete(runId);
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
    classification: ExecutionClassification;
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
    const javaInfo = langKey === 'java' ? extractJavaClassInfo(code) : null;
    const fileName = javaInfo ? javaInfo.fileName : langConfig.fileName;
    const spec: BenchmarkSpec = javaInfo
        ? { compileCmd: `javac -d /tmp /code/${javaInfo.fileName}`, runCmd: `java -cp /tmp ${javaInfo.className}` }
        : BENCHMARK_COMMANDS[langKey];

    const runId = crypto.randomUUID();
    const containerName = `omnicode-bench-${runId}`;
    const localRunDir = path.join(TEMP_DIR, runId);
    const localFilePath = path.join(localRunDir, fileName);
    const normalizedHostTemp = HOST_TEMP_DIR.replace(/\\/g, '/').replace(/\/+$/, '');
    const hostRunDir = `${normalizedHostTemp}/${runId}`;

    activeRunIds.add(runId);

    try {
        await fs.mkdir(localRunDir, { recursive: true, mode: 0o755 });
        await fs.chmod(localRunDir, 0o755);
        await fs.writeFile(localFilePath, code, { mode: 0o644 });
        await fs.chmod(localFilePath, 0o644);

        const benchCmd = buildBenchmarkShellCmd(spec);
        const runResult = await runDockerContainer(
            containerName,
            hostRunDir,
            ['--entrypoint', 'sh', langConfig.image, '-c', benchCmd],
            input,
            BENCHMARK_TIMEOUT_MS,
            MAX_OUTPUT_BYTES,
            false
        );

        let stderr = runResult.stderr;
        const benchMatch = stderr.match(/__OMNICODE_BENCH__:(OK|COMPILE_ERR):(\d+):(\d+):(\d+):([0-9,]+)/);
        stderr = stderr.replace(/\n?__OMNICODE_BENCH__:(OK|COMPILE_ERR):\d+:\d+:\d+:[0-9,]+\s*/g, '').trim();

        const compileFailed = Boolean(benchMatch && benchMatch[1] === 'COMPILE_ERR');
        const outcomeClass = classifyExecutionOutcome({
            language: langKey,
            exitCode: runResult.exitCode,
            timedOut: runResult.timedOut,
            oomKilled: runResult.oomKilled,
            outputTruncated: runResult.outputTruncated,
            stderr,
            spawnError: runResult.spawnError,
            compileFailed,
        });

        if (outcomeClass.classification === 'Timeout') {
            return {
                language, n, status: 'timeout', classification: 'Timeout',
                compileMs: 0, medianRunMs: 0, minRunMs: 0, maxRunMs: 0, peakMemKb: 0,
                stdout: runResult.stdout, stderr,
                error: `Timed out after ${BENCHMARK_TIMEOUT_MS / 1000}s`,
            };
        }

        if (outcomeClass.classification === 'Out of Memory') {
            return {
                language, n, status: 'oom', classification: 'Out of Memory',
                compileMs: 0, medianRunMs: 0, minRunMs: 0, maxRunMs: 0, peakMemKb: 262144,
                stdout: runResult.stdout, stderr,
                error: outcomeClass.error,
            };
        }

        if (runResult.exitCode !== 0 || !benchMatch || benchMatch[1] !== 'OK') {
            const compileMs = benchMatch ? nsDiffToMs(benchMatch[2], benchMatch[3]) : 0;
            return {
                language, n, status: 'error', classification: outcomeClass.classification,
                compileMs, medianRunMs: 0, minRunMs: 0, maxRunMs: 0, peakMemKb: 0,
                stdout: runResult.stdout, stderr,
                error: outcomeClass.error || `Exited with code ${runResult.exitCode}`,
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
            classification: 'Success',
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
        activeRunIds.delete(runId);
        await fs.rm(localRunDir, { recursive: true, force: true }).catch(() => {});
    }
}
