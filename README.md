# The OmniCode Sandbox Automator

[![CI / CD](https://github.com/paraspathania/polyglot-code-runner/actions/workflows/ci.yml/badge.svg)](https://github.com/paraspathania/polyglot-code-runner/actions/workflows/ci.yml)

**A containerized, automated code-execution platform** (simplified LeetCode/Replit backend).

## Features

- **TypeScript REST API** (`POST /execute`, `/grade`, `/compare`, `/benchmark`) executing untrusted code inside isolated Docker runners.
- **Secure Runners**: Python, Node.js, C, C++, and Java runners running as non-root users with `--read-only`, `--pids-limit`, `--cap-drop=ALL`, `--security-opt no-new-privileges`, `--network none`, and per-run isolated `/code` mounts.
- **Test Case Grader**: Add `stdin` + expected `stdout` pairs in the UI and inspect pass/fail, actual vs. expected output, and runtime per case.
- **Multi-Language Comparison**: Separate editor tabs per language; run all filled tabs sequentially on the same test cases with in-container compile and run times (uncached).
- **Benchmark Mode**: Supply increasing `n` inputs or a sandboxed generator script (`n = 100, 1,000, 10,000`), run 1 warm-up + 5 measured iterations per case, flag wrong answers/timeouts/OOMs, and plot median run time vs. `n` on a line chart.
- **Redis Cache**: Caching single-run `POST /execute` results by content hash (internal network only).
- **Ready-Made Sample Problems**: Load *Sort N Numbers*, *Sum of Squares*, or *Fibonacci* across all 5 languages + test cases + benchmark generator with one click.
- **Rate Limiting & Optional Auth**: Sliding-window per-IP rate limiting (`RATE_LIMIT_MAX`) and optional `OMNICODE_API_KEY` guard (`Bearer` or `x-api-key`) for public hosting.
- **Automation & Tests**: Lifecycle automation via `scripts/manage.sh` and integration tests in `src/test/sandbox.test.ts` (`npm test`).

## Project Structure

```text
/src                # TypeScript Runner API source code
/scripts            # manage.sh (automation CLI script)
/containers
├── api/            # Dockerfile for the API service
├── c/              # Dockerfile for the C runner
├── cpp/            # Dockerfile for the C++ runner
├── java/           # Dockerfile for the Java runner
├── nodejs/         # Dockerfile for the Node.js runner
└── python/         # Dockerfile for the Python runner
docker-compose.yml  # API + Redis orchestration
```

## Quick Start

The provided `manage.sh` script automates the full lifecycle of the environment.

### Using the Web Application
1. Copy `.env.example` to `.env` and set `HOST_TEMP_DIR` to the absolute path of `temp_files/` on your machine.
2. Start the stack (`docker compose up -d --build`) and open [http://localhost:3001](http://localhost:3001) in your browser!
3. Use the per-language editor tabs (`Python`, `Node.js`, `C`, `C++`, `Java`) and switch between **Terminal Output**, **Test Cases**, **Compare**, and **Benchmark** in the right pane.

```bash
# 1. Verify Docker/Git, create temp directories, and pull base images
bash scripts/manage.sh setup

# 2. Build and tag runner + API images with the current Git commit
bash scripts/manage.sh build

# 3. Start services and run Hello World integration tests
bash scripts/manage.sh test

# 4. View real-time logs (highlights ERROR/CRITICAL in red)
bash scripts/manage.sh logs

# 5. Clean up containers, networks, and temp files
bash scripts/manage.sh clean
```

## API Usage

| Endpoint | Purpose |
|---|---|
| `GET /health` | Lightweight liveness probe (not rate-limited) |
| `GET /ready` | Readiness probe checking Docker daemon (`503` if down) and optional Redis (`degraded` if down) |
| `POST /execute` | Run a single `{ language, code, input }` snippet (Redis-cached) |
| `POST /grade` | Grade `{ language, code, testCases }` and return per-case pass/fail + runtime |
| `POST /compare` | Run `{ solutions, testCases }` sequentially with in-container `compileMs` & `runMs` |
| `POST /benchmark` | Run 1 warm-up + 5 measured iterations per `(language, n)` with median/min/max & peak memory |

**Python Example (`POST /execute`):**
```bash
curl -X POST http://localhost:3001/execute \
     -H "Content-Type: application/json" \
     -d '{"language": "python", "code": "print(\"Hello OmniCode!\")"}'
```

**Node.js Example (`POST /execute`):**
```bash
curl -X POST http://localhost:3001/execute \
     -H "Content-Type: application/json" \
     -d '{"language": "nodejs", "code": "console.log(\"Hello OmniCode!\")"}'
```

**Response Format:**
```json
{
  "source": "execution",
  "stdout": "Hello OmniCode!\n",
  "stderr": "",
  "error": null
}
```

### Docker Hub Images

| Image | Pull command |
|---|---|
| API server | `docker pull paraspathania/polyglot-api:latest` |
| Python runner | `docker pull paraspathania/polyglot-runner-python:latest` |
| Node.js runner | `docker pull paraspathania/polyglot-runner-nodejs:latest` |
| C runner | `docker pull paraspathania/polyglot-runner-c:latest` |
| C++ runner | `docker pull paraspathania/polyglot-runner-cpp:latest` |
| Java runner | `docker pull paraspathania/polyglot-runner-java:latest` |

Direct links: [polyglot-api](https://hub.docker.com/r/paraspathania/polyglot-api) · [polyglot-runner-python](https://hub.docker.com/r/paraspathania/polyglot-runner-python) · [polyglot-runner-nodejs](https://hub.docker.com/r/paraspathania/polyglot-runner-nodejs) · [polyglot-runner-c](https://hub.docker.com/r/paraspathania/polyglot-runner-c) · [polyglot-runner-cpp](https://hub.docker.com/r/paraspathania/polyglot-runner-cpp) · [polyglot-runner-java](https://hub.docker.com/r/paraspathania/polyglot-runner-java)

## CI / CD

Every push to `main` runs the GitHub Actions workflow (`.github/workflows/ci.yml`) and the Jenkins pipeline (`Jenkinsfile`):

1. **Build TypeScript** — `npm ci && npm run build` inside `src/`
2. **Build Docker images** — all six images built in parallel from their respective `containers/*/Dockerfile`
3. **Push to Docker Hub** — both `:latest` and `:<short-sha>` tags pushed (push events to `main` only)

### Required Secrets / Credentials

| Platform | Secret name | Value |
|---|---|---|
| GitHub Actions | `DOCKER_USERNAME` | Your Docker Hub username |
| GitHub Actions | `DOCKER_PASSWORD` | Docker Hub access token |
| Jenkins | `dockerhub-credentials` | Username + password credential |

## Security Best Practices

This sandbox applies multiple security barriers to safely run untrusted code:
- **Non-Root Execution**: All language runners (Python, Node.js, C, C++, Java) use a restricted `runner` user created in their respective `Dockerfile`s.
- **Ephemeral Containers**: A new, disposable container is spun up for every single code execution (`--rm`).
- **Resource Limits**: Strict constraints prevent fork-bombs and memory leaks (`--memory=256m --cpus="0.5"`).
- **Network Isolation**: Runners execute in an offline environment (`--network none`) to prevent outward communication.
- **Read-Only Volumes**: Code scripts are mounted with `ro` (read-only) permissions.
- **Temporary File Cleanup**: Code artifacts are wiped immediately after execution to prevent accumulation.
