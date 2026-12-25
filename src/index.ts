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

interface LanguageConfig {
    fileName: string;
    image: string;
}

const LANGUAGE_MAP: Record<string, LanguageConfig> = {
    python: { fileName: 'main.py', image: 'polyglot-runner-python:latest' },
    nodejs: { fileName: 'main.js', image: 'polyglot-runner-nodejs:latest' },
    javascript: { fileName: 'main.js', image: 'polyglot-runner-nodejs:latest' },
    c: { fileName: 'main.c', image: 'polyglot-runner-c:latest' },
    cpp: { fileName: 'main.cpp', image: 'polyglot-runner-cpp:latest' },
    'c++': { fileName: 'main.cpp', image: 'polyglot-runner-cpp:latest' },
    java: { fileName: 'Main.java', image: 'polyglot-runner-java:latest' },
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
}

function runInDocker(
    containerName: string,
    hostRunDir: string,
    runnerImage: string,
    containerFilePath: string,
    input: string
): Promise<DockerRunResult> {
    return new Promise((resolve) => {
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
            runnerImage,
            containerFilePath,
        ];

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
            if (currentBytes >= MAX_OUTPUT_BYTES) {
                outputTruncated = true;
                return currentBytes;
            }
            const remaining = MAX_OUTPUT_BYTES - currentBytes;
            if (chunk.length > remaining) {
                chunks.push(chunk.subarray(0, remaining));
                outputTruncated = true;
                return MAX_OUTPUT_BYTES;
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

            if (outputTruncated) {
                const notice = `\n[Output truncated at ${MAX_OUTPUT_BYTES / 1024}KB limit]`;
                if (stdoutBytes >= MAX_OUTPUT_BYTES) stdout += notice;
                if (stderrBytes >= MAX_OUTPUT_BYTES) stderr += notice;
            }

            resolve({
                exitCode,
                stdout,
                stderr,
                timedOut,
                outputTruncated,
                spawnError,
            });
        };

        child.on('error', (err) => {
            finish(null, err.message);
        });

        child.on('close', (code) => {
            finish(code, null);
        });
    });
}

app.post('/execute', async (req, res) => {
    const { language, code, input } = req.body;
    if (!language || !code) {
        return res.status(400).json({ error: 'Language and code are required' });
    }

    const langConfig = LANGUAGE_MAP[String(language).toLowerCase()];
    if (!langConfig) {
        return res.status(400).json({ error: 'Unsupported language' });
    }

    const stdinInput = typeof input === 'string' ? input : '';
    const cacheKey = crypto
        .createHash('sha256')
        .update(`${language}:${code}:${stdinInput}`)
        .digest('hex');

    try {
        const cachedResult = await redisClient.get(cacheKey);
        if (cachedResult) {
            return res.json({ source: 'cache', ...JSON.parse(cachedResult) });
        }
    } catch (e) {
        console.error('Redis cache error', e);
    }

    const runId = crypto.randomUUID();
    const containerName = `omnicode-run-${runId}`;
    const localRunDir = path.join(TEMP_DIR, runId);
    const localFilePath = path.join(localRunDir, langConfig.fileName);

    // Join with forward slashes for Docker host bind mount compatibility (Windows & Linux)
    const normalizedHostTemp = HOST_TEMP_DIR.replace(/\\/g, '/').replace(/\/+$/, '');
    const hostRunDir = `${normalizedHostTemp}/${runId}`;
    const containerFilePath = `/code/${langConfig.fileName}`;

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
            stdinInput
        );

        if (runResult.spawnError) {
            return res.status(500).json({
                source: 'execution',
                stdout: runResult.stdout,
                stderr: runResult.stderr,
                error: `Failed to start container: ${runResult.spawnError}`,
            });
        }

        if (runResult.timedOut) {
            return res.status(400).json({
                source: 'execution',
                stdout: runResult.stdout,
                stderr: runResult.stderr,
                error: `Execution timed out after ${EXEC_TIMEOUT_MS / 1000}s`,
            });
        }

        if (runResult.outputTruncated) {
            return res.status(400).json({
                source: 'execution',
                stdout: runResult.stdout,
                stderr: runResult.stderr,
                error: `Output exceeded ${MAX_OUTPUT_BYTES / 1024}KB limit`,
            });
        }

        if (runResult.exitCode !== 0) {
            return res.status(400).json({
                source: 'execution',
                stdout: runResult.stdout,
                stderr: runResult.stderr,
                error: `Process exited with code ${runResult.exitCode}`,
            });
        }

        const result = {
            source: 'execution',
            stdout: runResult.stdout,
            stderr: runResult.stderr,
            error: null,
        };

        try {
            await redisClient.setEx(cacheKey, 3600, JSON.stringify(result));
        } catch (e) {
            console.error('Redis save error', e);
        }

        return res.json(result);
    } catch (error: any) {
        console.error('CRITICAL: Server execution error', error);
        return res.status(500).json({ error: 'Server Execution failed', details: error.message });
    } finally {
        await fs.rm(localRunDir, { recursive: true, force: true }).catch((err) => {
            console.error(`Failed to clean up run directory ${localRunDir}:`, err);
        });
    }
});

app.listen(PORT, () => {
    console.log(`Polyglot API listening on port ${PORT}`);
});
