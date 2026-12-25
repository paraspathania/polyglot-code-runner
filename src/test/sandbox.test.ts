import test from 'node:test';
import assert from 'node:assert/strict';

const API_URL = process.env.OMNICODE_API_URL || 'http://localhost:3001';

async function postJson(path: string, body: unknown) {
    const res = await fetch(`${API_URL}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
    const text = await res.text();
    try {
        return { status: res.status, data: JSON.parse(text) };
    } catch {
        throw new Error(`Non-JSON response (${res.status}) from ${API_URL}${path}: ${text.slice(0, 200)}`);
    }
}

test('executes all five languages with stdin', async () => {
    const cases = [
        {
            language: 'python',
            code: 'print("py:" + input().strip())',
        },
        {
            language: 'nodejs',
            code: 'const fs = require("fs"); console.log("js:" + fs.readFileSync(0, "utf8").trim());',
        },
        {
            language: 'c',
            code: '#include <stdio.h>\nint main(){ char s[64]; if(scanf("%63s", s)==1) printf("c:%s\\n", s); return 0; }',
        },
        {
            language: 'cpp',
            code: '#include <iostream>\n#include <string>\nint main(){ std::string s; std::cin >> s; std::cout << "cpp:" << s << "\\n"; return 0; }',
        },
        {
            language: 'java',
            code: 'import java.util.Scanner;\npublic class Main { public static void main(String[] a){ Scanner sc = new Scanner(System.in); System.out.println("java:" + sc.next()); } }',
        },
    ];

    const expectedPrefix: Record<string, string> = {
        python: 'py:ok',
        nodejs: 'js:ok',
        c: 'c:ok',
        cpp: 'cpp:ok',
        java: 'java:ok',
    };

    for (const c of cases) {
        const { status, data } = await postJson('/execute', {
            language: c.language,
            code: c.code,
            input: 'ok',
        });
        assert.equal(status, 200, `${c.language} failed: ${JSON.stringify(data)}`);
        assert.equal(data.stdout, expectedPrefix[c.language]);
        assert.equal(data.error, null);
    }
});

test('enforces execution timeout', async () => {
    const { status, data } = await postJson('/execute', {
        language: 'python',
        code: 'while True:\n    pass',
    });
    assert.equal(status, 400);
    assert.match(data.error, /timed out/i);
});

test('enforces read-only filesystem and per-run directory isolation', async () => {
    const { status: roStatus, data: roData } = await postJson('/execute', {
        language: 'python',
        code: 'open("/code/hack.txt", "w").write("x")',
    });
    assert.equal(roStatus, 400);
    assert.match(roData.stderr, /Read-only file system|Permission denied/i);

    const { status: isoStatus, data: isoData } = await postJson('/execute', {
        language: 'python',
        code: 'import os; print(sorted(os.listdir("/code")))',
    });
    assert.equal(isoStatus, 200);
    assert.equal(isoData.stdout, "['main.py']");
});

test('enforces network isolation', async () => {
    const { status, data } = await postJson('/execute', {
        language: 'python',
        code: 'import socket; s = socket.socket(); s.settimeout(2); s.connect(("1.1.1.1", 80))',
    });
    assert.equal(status, 400);
    assert.match(data.stderr, /Network is unreachable|OSError|timed out/i);
});

test('compares languages with in-container timings', async () => {
    const { status, data } = await postJson('/compare', {
        solutions: [
            { language: 'python', code: 'print(int(input()) * 2)' },
            { language: 'c', code: '#include <stdio.h>\nint main(){ int x; scanf("%d", &x); printf("%d\\n", x*2); return 0; }' },
        ],
        testCases: [
            { input: '5', expectedOutput: '10' },
            { input: '12', expectedOutput: '24' },
        ],
    });
    assert.equal(status, 200);
    assert.equal(data.results.length, 2);
    for (const r of data.results) {
        assert.equal(r.passed, 2);
        assert.equal(r.total, 2);
        assert.equal(typeof r.compileMs, 'number');
        assert.equal(typeof r.runMs, 'number');
    }
});

test('benchmarks languages with generator, timings, memory, and wrong-answer detection', async () => {
    const { status, data } = await postJson('/benchmark', {
        mode: 'generator',
        generator: {
            language: 'python',
            code: 'import sys\nn = int(sys.stdin.read().strip())\nprint(n)',
            sizes: [10, 50],
        },
        solutions: [
            { language: 'python', code: 'print(int(input()) * 2)' },
            { language: 'c', code: '#include <stdio.h>\nint main(){ int x; scanf("%d", &x); printf("%d\\n", x*2); return 0; }' },
            { language: 'nodejs', code: 'const fs=require("fs"); console.log(Number(fs.readFileSync(0,"utf8").trim()) + 1);' },
        ],
    });
    assert.equal(status, 200);
    assert.equal(data.results.length, 6);

    const py10 = data.results.find((r: any) => r.language === 'python' && r.n === 10);
    const c10 = data.results.find((r: any) => r.language === 'c' && r.n === 10);
    const js10 = data.results.find((r: any) => r.language === 'nodejs' && r.n === 10);

    assert.equal(py10.status, 'ok');
    assert.equal(c10.status, 'ok');
    assert.equal(js10.status, 'wrong_answer');
    assert.ok(py10.medianRunMs > 0 && py10.minRunMs <= py10.medianRunMs && py10.medianRunMs <= py10.maxRunMs);
    assert.ok(py10.peakMemKb > 0);
    assert.ok(c10.compileMs > 0);
});

test('supports Java Main, Solution, CustomRunner, non-public class, syntax error, and missing main', async () => {
    const mainRes = await postJson('/execute', {
        language: 'java',
        code: 'public class Main { public static void main(String[] a){ System.out.println("ok-main"); } }',
    });
    assert.equal(mainRes.status, 200);
    assert.equal(mainRes.data.stdout, 'ok-main');

    const solRes = await postJson('/execute', {
        language: 'java',
        code: 'public class Solution { public static void main(String[] a){ System.out.println("ok-solution"); } }',
    });
    assert.equal(solRes.status, 200);
    assert.equal(solRes.data.stdout, 'ok-solution');

    const customRes = await postJson('/execute', {
        language: 'java',
        code: 'public class CustomRunner_1 { public static void main(String[] a){ System.out.println("ok-custom"); } }',
    });
    assert.equal(customRes.status, 200);
    assert.equal(customRes.data.stdout, 'ok-custom');

    const nonPubRes = await postJson('/execute', {
        language: 'java',
        code: 'class Helper { public static void main(String[] a){ System.out.println("ok-helper"); } }',
    });
    assert.equal(nonPubRes.status, 200);
    assert.equal(nonPubRes.data.stdout, 'ok-helper');

    const syntaxRes = await postJson('/execute', {
        language: 'java',
        code: 'public class Broken { public static void main(String[] a){ invalid_syntax } }',
    });
    assert.equal(syntaxRes.status, 400);
    assert.equal(syntaxRes.data.classification, 'Compile Error');

    const noMainRes = await postJson('/execute', {
        language: 'java',
        code: 'public class NoMain { public void hi(){} }',
    });
    assert.equal(noMainRes.status, 400);
    assert.equal(noMainRes.data.classification, 'Runtime Error');
});

test('detects confirmed out-of-memory termination via Docker OOMKilled', async () => {
    const oomRes = await postJson('/execute', {
        language: 'python',
        code: 'x = b"a" * (600 * 1024 * 1024)\nprint(len(x))',
    });
    assert.equal(oomRes.status, 400);
    assert.equal(oomRes.data.classification, 'Out of Memory');
    assert.match(oomRes.data.error, /Out of memory/i);
});

test('exposes /health and /ready without leaking sensitive info and preserves Redis execution cache', async () => {
    const healthRes = await fetch(`${API_URL}/health`);
    assert.equal(healthRes.status, 200);
    const healthText = await healthRes.text();
    const healthData = JSON.parse(healthText);
    assert.equal(healthData.status, 'ok');
    assert.equal(healthData.service, 'polyglot-api');
    assert.equal(typeof healthData.uptimeSeconds, 'number');
    assert.doesNotMatch(healthText, /redis:\/\/|HOST_TEMP_DIR|password|secret/i);

    const readyRes = await fetch(`${API_URL}/ready`);
    assert.equal(readyRes.status, 200);
    const readyText = await readyRes.text();
    const readyData = JSON.parse(readyText);
    assert.equal(readyData.status, 'ready');
    assert.equal(readyData.dependencies.docker, 'up');
    assert.equal(readyData.dependencies.redis, 'up');
    assert.doesNotMatch(readyText, /redis:\/\/|HOST_TEMP_DIR|password|secret/i);

    // Verify Redis execution-result caching still works
    const uniqueCode = `print("cache-check-${Date.now()}")`;
    const firstRun = await postJson('/execute', { language: 'python', code: uniqueCode });
    assert.equal(firstRun.status, 200);
    assert.equal(firstRun.data.source, 'execution');

    const secondRun = await postJson('/execute', { language: 'python', code: uniqueCode });
    assert.equal(secondRun.status, 200);
    assert.equal(secondRun.data.source, 'cache');
});

test('compares two same-language solutions with matching/differing outputs, compile/runtime errors, timeout, OOM, and Java classes', async () => {
    // 1. Matching outputs across multiple test cases (Python A vs Python B)
    const matchRes = await postJson('/compare', {
        solutions: [
            { label: 'Solution A', language: 'python', code: 'n = int(input())\nprint(n * 2)' },
            { label: 'Solution B', language: 'python', code: 'n = int(input())\nprint(n + n)' },
        ],
        testCases: [
            { input: '4', expectedOutput: '8' },
            { input: '15', expectedOutput: '30' },
        ],
    });
    assert.equal(matchRes.status, 200);
    assert.equal(matchRes.data.results.length, 2);
    assert.equal(matchRes.data.results[0].label, 'Solution A');
    assert.equal(matchRes.data.results[1].label, 'Solution B');
    assert.equal(matchRes.data.results[0].passed, 2);
    assert.equal(matchRes.data.results[1].passed, 2);
    assert.equal(matchRes.data.results[0].cases[0].actualOutput, matchRes.data.results[1].cases[0].actualOutput);

    // 2. Differing outputs
    const diffRes = await postJson('/compare', {
        solutions: [
            { label: 'Solution A', language: 'nodejs', code: 'const x = Number(require("fs").readFileSync(0,"utf8")); console.log(x * 2);' },
            { label: 'Solution B', language: 'nodejs', code: 'const x = Number(require("fs").readFileSync(0,"utf8")); console.log(x * 3);' },
        ],
        testCases: [{ input: '5', expectedOutput: '10' }],
    });
    assert.equal(diffRes.status, 200);
    assert.equal(diffRes.data.results[0].passed, 1);
    assert.equal(diffRes.data.results[1].passed, 0);
    assert.notEqual(diffRes.data.results[0].cases[0].actualOutput, diffRes.data.results[1].cases[0].actualOutput);

    // 3. Compile error vs valid (C++)
    const compRes = await postJson('/compare', {
        solutions: [
            { label: 'Solution A', language: 'cpp', code: '#include <iostream>\nint main(){ std::cout << "ok\\n"; return 0; }' },
            { label: 'Solution B', language: 'cpp', code: '#include <iostream>\nint main(){ broken_syntax }' },
        ],
        testCases: [{ input: '', expectedOutput: 'ok' }],
    });
    assert.equal(compRes.status, 200);
    assert.equal(compRes.data.results[0].status, 'Success');
    assert.equal(compRes.data.results[1].status, 'Compile Error');

    // 4. Runtime error vs valid (Python)
    const runErrRes = await postJson('/compare', {
        solutions: [
            { label: 'Solution A', language: 'python', code: 'print("ok")' },
            { label: 'Solution B', language: 'python', code: 'print(1 / 0)' },
        ],
        testCases: [{ input: '', expectedOutput: 'ok' }],
    });
    assert.equal(runErrRes.status, 200);
    assert.equal(runErrRes.data.results[0].status, 'Success');
    assert.equal(runErrRes.data.results[1].status, 'Runtime Error');

    // 5. Java class names (Solution vs Alternative)
    const javaRes = await postJson('/compare', {
        solutions: [
            { label: 'Solution A', language: 'java', code: 'public class Solution { public static void main(String[] a){ System.out.println("java-ok"); } }' },
            { label: 'Solution B', language: 'java', code: 'public class Alternative { public static void main(String[] a){ System.out.println("java-ok"); } }' },
        ],
        testCases: [{ input: '', expectedOutput: 'java-ok' }],
    });
    assert.equal(javaRes.status, 200);
    assert.equal(javaRes.data.results[0].passed, 1);
    assert.equal(javaRes.data.results[1].passed, 1);

    // 6. Timeout & OOM in same-language comparison (Python)
    const timeoutOomRes = await postJson('/compare', {
        solutions: [
            { label: 'Solution A', language: 'python', code: 'while True: pass' },
            { label: 'Solution B', language: 'python', code: 'x = b"a" * (600 * 1024 * 1024)\nprint(len(x))' },
        ],
        testCases: [{ input: '', expectedOutput: '0' }],
    });
    assert.equal(timeoutOomRes.status, 200);
    assert.equal(timeoutOomRes.data.results[0].status, 'Timeout');
    assert.equal(timeoutOomRes.data.results[1].status, 'Out of Memory');
});
