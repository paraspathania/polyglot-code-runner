import path from 'path';

export const PORT = process.env.PORT || 3000;
export const TEMP_DIR = '/app/temp';
export const HOST_TEMP_DIR = process.env.HOST_TEMP_DIR || path.join(process.cwd(), 'temp_files');

export const EXEC_TIMEOUT_MS = 10_000;
export const BENCHMARK_TIMEOUT_MS = 30_000;
export const BENCHMARK_OVERALL_LIMIT_MS = 120_000;

export const MAX_OUTPUT_BYTES = 64 * 1024; // 64 KB per stream
export const GENERATOR_MAX_OUTPUT_BYTES = 1024 * 1024; // 1 MB for benchmark generators
export const PIDS_LIMIT = '64';
export const TMPFS_SPEC = '/tmp:rw,exec,nosuid,nodev,size=32m';
export const MAX_CONCURRENT_CONTAINERS = 4;
export const STALE_TEMP_MAX_AGE_MS = Number(process.env.STALE_TEMP_MAX_AGE_MS) || 60 * 60 * 1000; // 1 hour

export const RATE_LIMIT_WINDOW_MS = Number(process.env.RATE_LIMIT_WINDOW_MS) || 60_000;
export const RATE_LIMIT_MAX = Number(process.env.RATE_LIMIT_MAX) || 60;
export const RATE_LIMIT_HEAVY_MAX = Number(process.env.RATE_LIMIT_HEAVY_MAX) || 15;
export const RATE_LIMIT_MAX_KEYS = Number(process.env.RATE_LIMIT_MAX_KEYS) || 5_000;
export const TRUST_PROXY = process.env.TRUST_PROXY || '';

export interface LanguageConfig {
    fileName: string;
    image: string;
    timedShellCmd: string;
}

export const LANGUAGE_MAP: Record<string, LanguageConfig> = {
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

export interface BenchmarkSpec {
    compileCmd: string;
    runCmd: string;
}

export const BENCHMARK_COMMANDS: Record<string, BenchmarkSpec> = {
    python: { compileCmd: ':', runCmd: 'python /code/main.py' },
    nodejs: { compileCmd: ':', runCmd: 'node /code/main.js' },
    javascript: { compileCmd: ':', runCmd: 'node /code/main.js' },
    c: { compileCmd: 'gcc -O2 /code/main.c -o /tmp/a.out', runCmd: '/tmp/a.out' },
    cpp: { compileCmd: 'g++ -O2 /code/main.cpp -o /tmp/a.out', runCmd: '/tmp/a.out' },
    'c++': { compileCmd: 'g++ -O2 /code/main.cpp -o /tmp/a.out', runCmd: '/tmp/a.out' },
    java: { compileCmd: 'javac -d /tmp /code/Main.java', runCmd: 'java -cp /tmp Main' },
};
