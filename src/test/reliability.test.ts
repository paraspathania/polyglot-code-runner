import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import {
    classifyExecutionOutcome,
    cleanupStaleTempDirs,
    extractJavaClassInfo,
    redisClient,
} from '../sandbox';

after(async () => {
    try {
        await redisClient.disconnect();
    } catch {
        // Ignore if not connected
    }
});

test('extractJavaClassInfo handles comments, public classes, non-public classes, and fallback', () => {
    assert.deepEqual(
        extractJavaClassInfo('// public class Fake\npublic class Solution { public static void main(String[] a){} }'),
        { fileName: 'Solution.java', className: 'Solution' }
    );
    assert.deepEqual(
        extractJavaClassInfo('class LocalHelper { public static void main(String[] a){} }'),
        { fileName: 'LocalHelper.java', className: 'LocalHelper' }
    );
    assert.deepEqual(
        extractJavaClassInfo('not valid java at all'),
        { fileName: 'Main.java', className: 'Main' }
    );
});

test('classifyExecutionOutcome distinguishes OOM from non-OOM 137 and inspect failures', () => {
    const confirmedOom = classifyExecutionOutcome({
        language: 'python',
        exitCode: 137,
        timedOut: false,
        oomKilled: true,
        outputTruncated: false,
        stderr: '',
        spawnError: null,
    });
    assert.equal(confirmedOom.classification, 'Out of Memory');

    const nonOom137 = classifyExecutionOutcome({
        language: 'python',
        exitCode: 137,
        timedOut: false,
        oomKilled: false,
        outputTruncated: false,
        stderr: '',
        spawnError: null,
    });
    assert.equal(nonOom137.classification, 'Runtime Error');
    assert.match(nonOom137.error || '', /SIGKILL/);

    const inspectFailedNoOom = classifyExecutionOutcome({
        language: 'c',
        exitCode: 137,
        timedOut: false,
        oomKilled: null,
        outputTruncated: false,
        stderr: 'Killed',
        spawnError: null,
    });
    assert.equal(inspectFailedNoOom.classification, 'Runtime Error');
});

test('cleanupStaleTempDirs removes stale UUID dirs and preserves active/unrelated dirs', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'omnicode-cleanup-test-'));
    const staleUuid = '11111111-1111-4111-8111-111111111111';
    const activeUuid = '22222222-2222-4222-8222-222222222222';
    const unrelatedDir = 'unrelated-folder';

    await fs.mkdir(path.join(tmpRoot, staleUuid));
    await fs.mkdir(path.join(tmpRoot, activeUuid));
    await fs.mkdir(path.join(tmpRoot, unrelatedDir));

    const oldDate = new Date(Date.now() - 120_000);
    await fs.utimes(path.join(tmpRoot, staleUuid), oldDate, oldDate);
    await fs.utimes(path.join(tmpRoot, activeUuid), oldDate, oldDate);

    const activeSet = new Set([activeUuid]);
    const res = await cleanupStaleTempDirs(tmpRoot, 60_000, activeSet);

    assert.deepEqual(res.removed, [staleUuid]);
    assert.equal(res.errors, 0);

    const remaining = await fs.readdir(tmpRoot);
    assert.deepEqual(remaining.sort(), [activeUuid, unrelatedDir].sort());

    // Missing directory is handled safely without crashing
    const missingRes = await cleanupStaleTempDirs(path.join(tmpRoot, 'does-not-exist'), 60_000, activeSet);
    assert.deepEqual(missingRes, { removed: [], errors: 0 });

    await fs.rm(tmpRoot, { recursive: true, force: true });
});
