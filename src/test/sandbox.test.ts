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
    assert.ok(py10.medianRunMs >= 0 && py10.minRunMs <= py10.medianRunMs && py10.medianRunMs <= py10.maxRunMs);
    assert.ok(py10.peakMemKb > 0);
    assert.ok(c10.compileMs >= 0);
});
