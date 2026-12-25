const codeTemplates = {
    python: `def compute_magic(depth):
    """A beautiful recursion example"""
    if depth == 0:
        return "✨ Magic Achieved ✨"
    
    prefix = "-" * (5 - depth)
    print(f"{prefix}> Diving deeper: level {depth}")
    return compute_magic(depth - 1)

# Let's run some Python!
print("--- OmniCode Execution Initiated ---")
result = compute_magic(5)
print(f"\\nResult: {result}")
`,
    nodejs: `function computeMagic(depth) {
    // A beautiful recursion example
    if (depth === 0) {
        return "✨ Magic Achieved ✨";
    }
    
    const prefix = "-".repeat(5 - depth);
    console.log(\`\${prefix}> Diving deeper: level \${depth}\`);
    return computeMagic(depth - 1);
}

// Let's run some Node.js!
console.log("--- OmniCode Execution Initiated ---");
const result = computeMagic(5);
console.log(\`\\nResult: \${result}\`);
`,
    c: `#include <stdio.h>

void computeMagic(int depth) {
    if (depth == 0) {
        printf("✨ Magic Achieved ✨\\n");
        return;
    }
    
    for (int i = 0; i < 5 - depth; i++) printf("-");
    printf("> Diving deeper: level %d\\n", depth);
    computeMagic(depth - 1);
}

int main() {
    printf("--- OmniCode Execution Initiated ---\\n");
    computeMagic(5);
    return 0;
}
`,
    cpp: `#include <iostream>
#include <string>

int main() {
    std::string name;
    std::cout << "Enter your name: ";
    std::getline(std::cin, name);
    
    if (name.empty()) {
        std::cout << "\\nHello, OmniCode! (No input provided)\\n";
    } else {
        std::cout << "\\nHello, " << name << "! Welcome to OmniCode.\\n";
    }
    return 0;
}
`,
    java: `import java.util.Scanner;

public class Main {
    public static void computeMagic(int depth) {
        if (depth == 0) {
            System.out.println("✨ Magic Achieved ✨");
            return;
        }
        
        for (int i = 0; i < 5 - depth; i++) System.out.print("-");
        System.out.println("> Diving deeper: level " + depth);
        computeMagic(depth - 1);
    }

    public static void main(String[] args) {
        Scanner scanner = new Scanner(System.in);
        System.out.print("Enter your name: ");
        
        if (scanner.hasNextLine()) {
            String name = scanner.nextLine();
            if (name.trim().isEmpty()) {
                System.out.println("\\nHello, OmniCode! (No input provided)");
            } else {
                System.out.println("\\nHello, " + name + "! Welcome to OmniCode.");
            }
        }
        
        System.out.println("\\n--- OmniCode Execution Initiated ---");
        computeMagic(5);
        scanner.close();
    }
}
`
};

// Utility to get current system time
function getSysTime() {
    const now = new Date();
    return `[${now.getHours().toString().padStart(2, '0')}:${now.getMinutes().toString().padStart(2, '0')}:${now.getSeconds().toString().padStart(2, '0')}]`;
}

// Initialize CodeMirror
const editorArea = document.getElementById('code-editor');
const editor = CodeMirror.fromTextArea(editorArea, {
    mode: 'python',
    theme: 'material-ocean',
    lineNumbers: true,
    autoCloseBrackets: true,
    matchBrackets: true,
    indentUnit: 4,
    tabSize: 4,
    lineWrapping: true
});

// Set initial content will be applied after restoring saved state (if any)

const langSelector = document.getElementById('language-selector');
const runBtn = document.getElementById('run-btn');
const terminal = document.getElementById('terminal');
const statusBadge = document.getElementById('status-badge');
const statusText = document.getElementById('status-text');
const addCaseBtn = document.getElementById('add-case-btn');
const testCasesList = document.getElementById('test-cases-list');
const testsSummary = document.getElementById('tests-summary');
const rightTabs = document.querySelectorAll('.tab[data-panel]');
const langTabs = document.querySelectorAll('#lang-tabs .tab[data-lang]');
const loadTemplateBtn = document.getElementById('load-template-btn');
const resetStateBtn = document.getElementById('reset-state-btn');
const saveStatusEl = document.getElementById('save-status');
const saveStatusTextEl = document.getElementById('save-status-text');
const runCompareBtn = document.getElementById('run-compare-btn');
const runCompareLabelEl = document.getElementById('run-compare-label');
const compareModeCrossBtn = document.getElementById('compare-mode-cross');
const compareModeSameBtn = document.getElementById('compare-mode-same');
const sameLangEditorBox = document.getElementById('same-lang-editor-box');
const solutionBLangEl = document.getElementById('solution-b-lang');
const compareSummary = document.getElementById('compare-summary');
const compareResultsEl = document.getElementById('compare-results');

const editorB = CodeMirror.fromTextArea(document.getElementById('code-editor-b'), {
    mode: 'python',
    theme: 'material-ocean',
    lineNumbers: true,
    autoCloseBrackets: true,
    matchBrackets: true,
    indentUnit: 4,
    tabSize: 4,
    lineWrapping: true,
});

const STORAGE_KEY = 'polyglot-code-runner-state-v1';
const AUTOSAVE_DELAY_MS = 600;
const SUPPORTED_LANGUAGES = ['python', 'nodejs', 'c', 'cpp', 'java'];
const DEFAULT_BENCH_SIZES = '100, 1000, 10000';
const DEFAULT_BENCH_GEN_CODE = `import sys\nn = int(sys.stdin.read().strip())\nprint(n)\nprint(" ".join(str(i) for i in range(n, 0, -1)))`;

function createDefaultBuffers() {
    return {
        python: codeTemplates.python,
        nodejs: '',
        c: '',
        cpp: '',
        java: '',
    };
}

function createDefaultTestCases() {
    return [
        { id: 1, input: 'OmniCode', expectedOutput: 'Hello, OmniCode! Welcome to OmniCode.', result: null }
    ];
}

function createDefaultManualBenchCases() {
    return [
        { id: 1, n: 100, input: '100', expectedOutput: '' },
        { id: 2, n: 1000, input: '1000', expectedOutput: '' },
    ];
}

function createDefaultSolutionBBuffers() {
    return {
        python: '',
        nodejs: '',
        c: '',
        cpp: '',
        java: '',
    };
}

let activeLanguage = 'python';
let languageBuffers = createDefaultBuffers();
let solutionBBuffers = createDefaultSolutionBBuffers();
let compareMode = 'cross';
let activeRightPanel = 'terminal';
let testCases = createDefaultTestCases();
let nextCaseId = 2;
let autosaveTimer = null;
let suppressAutosave = false;

function setSaveStatus(state, text) {
    if (!saveStatusEl || !saveStatusTextEl) return;
    saveStatusEl.className = `save-status ${state}`;
    saveStatusTextEl.textContent = text;
}

function setEditorValueSilently(value) {
    suppressAutosave = true;
    editor.setValue(value);
    suppressAutosave = false;
}

function setEditorBValueSilently(value) {
    suppressAutosave = true;
    editorB.setValue(value);
    suppressAutosave = false;
}

function applyCompareModeUI(mode) {
    compareMode = mode === 'same' ? 'same' : 'cross';
    compareModeCrossBtn.classList.toggle('active', compareMode === 'cross');
    compareModeSameBtn.classList.toggle('active', compareMode === 'same');
    sameLangEditorBox.style.display = compareMode === 'same' ? 'flex' : 'none';
    if (runCompareLabelEl) {
        runCompareLabelEl.textContent = compareMode === 'same' ? 'Compare A vs B' : 'Compare Filled Tabs';
    }
    if (solutionBLangEl) {
        solutionBLangEl.textContent = activeLanguage;
    }
    if (compareMode === 'same') {
        setTimeout(() => editorB.refresh(), 0);
    }
}

function saveStateNow() {
    if (autosaveTimer) {
        clearTimeout(autosaveTimer);
        autosaveTimer = null;
    }
    try {
        languageBuffers[activeLanguage] = editor.getValue();
        solutionBBuffers[activeLanguage] = editorB.getValue();
        const benchSizesInput = document.getElementById('bench-sizes');
        const benchGenCodeInput = document.getElementById('bench-gen-code');
        const payload = {
            version: 1,
            activeLanguage,
            compareMode,
            languageBuffers: { ...languageBuffers },
            solutionBBuffers: { ...solutionBBuffers },
            testCases: testCases.map((tc) => ({
                input: tc.input,
                expectedOutput: tc.expectedOutput,
            })),
            benchmark: {
                mode: benchMode,
                sizes: benchSizesInput ? benchSizesInput.value : DEFAULT_BENCH_SIZES,
                generatorCode: benchGenCodeInput ? benchGenCodeInput.value : DEFAULT_BENCH_GEN_CODE,
                manualCases: manualBenchCases.map((m) => ({
                    n: m.n,
                    input: m.input,
                    expectedOutput: m.expectedOutput,
                })),
            },
        };
        localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
        setSaveStatus('saved', 'Saved');
    } catch {
        setSaveStatus('error', 'Save failed');
    }
}

function scheduleAutosave() {
    setSaveStatus('saving', 'Saving...');
    if (autosaveTimer) clearTimeout(autosaveTimer);
    autosaveTimer = setTimeout(() => {
        saveStateNow();
    }, AUTOSAVE_DELAY_MS);
}

function getCodeMirrorMode(lang) {
    if (lang === 'python') return 'python';
    if (lang === 'c' || lang === 'cpp') return 'text/x-c++src';
    if (lang === 'java') return 'text/x-java';
    return 'javascript';
}

function updateLangTabIndicators() {
    langTabs.forEach((tab) => {
        const lang = tab.getAttribute('data-lang');
        tab.classList.toggle('active', lang === activeLanguage);
        tab.classList.toggle('has-code', Boolean(languageBuffers[lang] && languageBuffers[lang].trim()));
    });
}

function switchLanguage(lang) {
    if (!languageBuffers.hasOwnProperty(lang)) return;
    languageBuffers[activeLanguage] = editor.getValue();
    solutionBBuffers[activeLanguage] = editorB.getValue();
    activeLanguage = lang;
    langSelector.value = lang;
    const cmMode = getCodeMirrorMode(lang);
    editor.setOption('mode', cmMode);
    editorB.setOption('mode', cmMode);
    setEditorValueSilently(languageBuffers[lang] || '');
    setEditorBValueSilently(solutionBBuffers[lang] || '');
    if (solutionBLangEl) solutionBLangEl.textContent = lang;
    updateLangTabIndicators();
    scheduleAutosave();
}

editor.on('change', () => {
    languageBuffers[activeLanguage] = editor.getValue();
    updateLangTabIndicators();
    if (!suppressAutosave) {
        scheduleAutosave();
    }
});

editorB.on('change', () => {
    solutionBBuffers[activeLanguage] = editorB.getValue();
    if (!suppressAutosave) {
        scheduleAutosave();
    }
});

compareModeCrossBtn.addEventListener('click', () => {
    applyCompareModeUI('cross');
    scheduleAutosave();
});

compareModeSameBtn.addEventListener('click', () => {
    applyCompareModeUI('same');
    scheduleAutosave();
});

langTabs.forEach((tab) => {
    tab.addEventListener('click', () => {
        const lang = tab.getAttribute('data-lang');
        if (lang) switchLanguage(lang);
    });
});

loadTemplateBtn.addEventListener('click', () => {
    const tpl = codeTemplates[activeLanguage] || '';
    setEditorValueSilently(tpl);
    languageBuffers[activeLanguage] = tpl;
    updateLangTabIndicators();
    scheduleAutosave();
});

function switchRightPanel(target) {
    activeRightPanel = target;
    rightTabs.forEach((t) => t.classList.toggle('active', t.getAttribute('data-panel') === target));
    document.getElementById('panel-terminal').classList.toggle('active', target === 'terminal');
    document.getElementById('panel-tests').classList.toggle('active', target === 'tests');
    document.getElementById('panel-compare').classList.toggle('active', target === 'compare');
    document.getElementById('panel-benchmark').classList.toggle('active', target === 'benchmark');
    document.getElementById('panel-history').classList.toggle('active', target === 'history');
    if (target === 'compare' && compareMode === 'same') {
        setTimeout(() => editorB.refresh(), 0);
    }
}

rightTabs.forEach((tab) => {
    tab.addEventListener('click', () => {
        const target = tab.getAttribute('data-panel');
        if (target) switchRightPanel(target);
    });
});

function renderTestCases() {
    testCasesList.innerHTML = '';
    testCases.forEach((tc, idx) => {
        const card = document.createElement('div');
        const stateClass = tc.result ? (tc.result.passed ? 'passed' : 'failed') : '';
        card.className = `test-case-card ${stateClass}`;

        const badgeClass = tc.result ? (tc.result.passed ? 'pass' : 'fail') : 'pending';
        const badgeText = tc.result ? (tc.result.passed ? 'PASS' : 'FAIL') : 'PENDING';
        const runtimeHtml = tc.result ? `<span class="case-runtime">${tc.result.runtimeMs}ms</span>` : '';

        let diffHtml = '';
        if (tc.result) {
            const actual = tc.result.actualOutput || '(empty)';
            const expected = tc.expectedOutput || '(empty)';
            const errMsg = [tc.result.error, tc.result.stderr].filter(Boolean).join('\n');
            diffHtml = `
                <div class="test-result-diff">
                    <div class="diff-box">
                        <div class="diff-box-label">Actual Output</div>
                        <pre>${escapeHtml(actual)}</pre>
                    </div>
                    <div class="diff-box">
                        <div class="diff-box-label">Expected Output</div>
                        <pre>${escapeHtml(expected)}</pre>
                    </div>
                    ${errMsg ? `<div class="diff-error">${escapeHtml(errMsg)}</div>` : ''}
                </div>
            `;
        }

        card.innerHTML = `
            <div class="test-case-header">
                <div class="test-case-title">
                    <span>Case #${idx + 1}</span>
                    <span class="case-badge ${badgeClass}">${badgeText}</span>
                    ${runtimeHtml}
                </div>
                <button type="button" class="remove-case-btn" title="Remove case" aria-label="Remove case">&times;</button>
            </div>
            <div class="test-case-grid">
                <div class="test-field">
                    <label>Input (stdin)</label>
                    <textarea class="tc-input" placeholder="stdin...">${escapeHtml(tc.input)}</textarea>
                </div>
                <div class="test-field">
                    <label>Expected Output (stdout)</label>
                    <textarea class="tc-expected" placeholder="expected stdout...">${escapeHtml(tc.expectedOutput)}</textarea>
                </div>
            </div>
            ${diffHtml}
        `;

        card.querySelector('.tc-input').addEventListener('input', (e) => {
            tc.input = e.target.value;
            tc.result = null;
            scheduleAutosave();
        });
        card.querySelector('.tc-expected').addEventListener('input', (e) => {
            tc.expectedOutput = e.target.value;
            tc.result = null;
            scheduleAutosave();
        });
        card.querySelector('.remove-case-btn').addEventListener('click', () => {
            if (testCases.length <= 1) return;
            testCases = testCases.filter((item) => item.id !== tc.id);
            renderTestCases();
            scheduleAutosave();
        });

        testCasesList.appendChild(card);
    });
}

addCaseBtn.addEventListener('click', () => {
    testCases.push({ id: nextCaseId++, input: '', expectedOutput: '', result: null });
    renderTestCases();
    scheduleAutosave();
});

renderTestCases();

langSelector.addEventListener('change', (e) => {
    switchLanguage(e.target.value);
});

function renderCompareResults(results) {
    const rowsHtml = results
        .map((r) => {
            const allPassed = r.passed === r.total;
            const badgeClass = allPassed ? 'pass' : 'fail';
            const totalMs = Math.round((r.compileMs + r.runMs) * 10) / 10;
            return `
                <tr>
                    <td class="compare-lang-cell">${escapeHtml(r.language)}</td>
                    <td><span class="case-badge ${badgeClass}">${r.passed} / ${r.total}</span></td>
                    <td class="mono">${r.compileMs} ms</td>
                    <td class="mono">${r.runMs} ms</td>
                    <td class="mono">${totalMs} ms</td>
                </tr>
            `;
        })
        .join('');

    const detailsHtml = results
        .filter((r) => r.passed < r.total)
        .map((r) => {
            const failedCases = r.cases
                .filter((c) => !c.passed)
                .map((c) => {
                    const errText = c.error || c.stderr || `Expected "${c.expectedOutput}", got "${c.actualOutput}"`;
                    return `<div>Case #${c.index + 1}: ${escapeHtml(errText)}</div>`;
                })
                .join('');
            return `
                <div class="compare-detail-card failed">
                    <strong>${escapeHtml(r.language.toUpperCase())} failures</strong>
                    ${failedCases}
                </div>
            `;
        })
        .join('');

    compareResultsEl.innerHTML = `
        <table class="compare-table">
            <thead>
                <tr>
                    <th>Language</th>
                    <th>Tests Passed</th>
                    <th>Compile Time</th>
                    <th>Run Time</th>
                    <th>Total</th>
                </tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
        </table>
        ${detailsHtml ? `<div class="compare-details">${detailsHtml}</div>` : ''}
    `;
}

function renderSameLanguageCompareResults(results) {
    const solA = results[0];
    const solB = results[1];

    const rowsHtml = results
        .map((r) => {
            const allPassed = r.passed === r.total;
            const badgeClass = allPassed ? 'pass' : 'fail';
            const statusText = r.status || (allPassed ? 'Success' : 'Failed');
            const statusClass = statusText === 'Success' ? 'pass' : (statusText === 'Timeout' || statusText === 'Out of Memory' ? 'warn' : 'fail');
            return `
                <tr>
                    <td class="compare-lang-cell">${escapeHtml(r.label || r.language)} (${escapeHtml(r.language)})</td>
                    <td><span class="case-badge ${statusClass}">${escapeHtml(statusText)}</span></td>
                    <td><span class="case-badge ${badgeClass}">${r.passed} / ${r.total}</span></td>
                    <td class="mono">${r.compileMs} ms</td>
                    <td class="mono">${r.runMs} ms</td>
                </tr>
            `;
        })
        .join('');

    const caseCardsHtml = (solA?.cases || [])
        .map((caseA, idx) => {
            const caseB = solB?.cases?.[idx];
            const outA = (caseA?.actualOutput || '').replace(/\r\n/g, '\n').trim();
            const outB = (caseB?.actualOutput || '').replace(/\r\n/g, '\n').trim();
            const bothRan = caseA?.classification === 'Success' && caseB?.classification === 'Success';
            const outputsMatch = bothRan && outA === outB;
            const matchBadge = bothRan
                ? `<span class="case-badge ${outputsMatch ? 'pass' : 'warn'}">${outputsMatch ? 'OUTPUTS MATCH' : 'OUTPUTS DIFFER'}</span>`
                : `<span class="case-badge fail">EXECUTION ISSUE</span>`;

            const errA = [caseA?.error, caseA?.stderr].filter(Boolean).join('\n');
            const errB = [caseB?.error, caseB?.stderr].filter(Boolean).join('\n');
            const expectedText = (caseA?.expectedOutput || '').trim();
            const showExpected = expectedText.length > 0 && (!caseA?.passed || !caseB?.passed);

            return `
                <div class="same-lang-case-card">
                    <div class="same-lang-case-header">
                        <span>Case #${idx + 1}</span>
                        ${matchBadge}
                    </div>
                    <div class="test-result-diff">
                        <div class="diff-box">
                            <div class="diff-box-label">Solution A (${caseA?.runMs ?? 0} ms · ${escapeHtml(caseA?.classification || '')})</div>
                            <pre>${escapeHtml(caseA?.actualOutput || '(empty)')}</pre>
                        </div>
                        <div class="diff-box">
                            <div class="diff-box-label">Solution B (${caseB?.runMs ?? 0} ms · ${escapeHtml(caseB?.classification || '')})</div>
                            <pre>${escapeHtml(caseB?.actualOutput || '(empty)')}</pre>
                        </div>
                        ${showExpected ? `<div class="diff-box" style="grid-column: 1 / -1;"><div class="diff-box-label">Expected Output (from Test Cases)</div><pre>${escapeHtml(caseA.expectedOutput)}</pre></div>` : ''}
                        ${errA ? `<div class="diff-error"><strong>Solution A:</strong> ${escapeHtml(errA)}</div>` : ''}
                        ${errB ? `<div class="diff-error"><strong>Solution B:</strong> ${escapeHtml(errB)}</div>` : ''}
                    </div>
                </div>
            `;
        })
        .join('');

    compareResultsEl.innerHTML = `
        <table class="compare-table">
            <thead>
                <tr>
                    <th>Solution</th>
                    <th>Status</th>
                    <th>Tests Passed</th>
                    <th>Compile Time</th>
                    <th>Run Time</th>
                </tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
        </table>
        <div class="compare-details">${caseCardsHtml}</div>
    `;
}

async function runComparison() {
    languageBuffers[activeLanguage] = editor.getValue();
    solutionBBuffers[activeLanguage] = editorB.getValue();

    let solutions;
    if (compareMode === 'same') {
        const codeA = languageBuffers[activeLanguage] || '';
        const codeB = solutionBBuffers[activeLanguage] || '';
        if (!codeA.trim() || !codeB.trim()) {
            compareSummary.className = 'tests-summary has-fail';
            compareSummary.textContent = 'Enter code in both Solution A and Solution B';
            return;
        }
        solutions = [
            { label: 'Solution A', language: activeLanguage, code: codeA },
            { label: 'Solution B', language: activeLanguage, code: codeB },
        ];
    } else {
        solutions = Object.entries(languageBuffers)
            .filter(([, code]) => code && code.trim().length > 0)
            .map(([language, code]) => ({ language, code }));
    }

    if (solutions.length === 0) {
        compareSummary.className = 'tests-summary has-fail';
        compareSummary.textContent = 'Write code in at least one language tab';
        return;
    }

    setStatus('running', 'Comparing');
    compareSummary.className = 'tests-summary';
    compareSummary.textContent = compareMode === 'same'
        ? `Comparing Solution A vs B (${activeLanguage}) on ${testCases.length} test(s)...`
        : `Running ${solutions.length} language(s) on ${testCases.length} test(s)...`;

    const response = await fetch('/compare', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            solutions,
            testCases: testCases.map((tc) => ({
                input: tc.input,
                expectedOutput: tc.expectedOutput,
            })),
        }),
    });

    const data = await response.json();
    if (!response.ok) {
        setStatus('error', 'Failed');
        compareSummary.className = 'tests-summary has-fail';
        compareSummary.textContent = data.error || 'Comparison failed';
        return;
    }

    if (compareMode === 'same') {
        renderSameLanguageCompareResults(data.results);
    } else {
        renderCompareResults(data.results);
    }
    const allLanguagesPassed = data.results.every((r) => r.passed === r.total);
    setStatus(allLanguagesPassed ? 'success' : 'error', allLanguagesPassed ? 'Compared' : 'Partial');
    compareSummary.className = `tests-summary ${allLanguagesPassed ? 'all-pass' : 'has-fail'}`;
    compareSummary.textContent = compareMode === 'same'
        ? `Compared A vs B (${activeLanguage}) • ${testCases.length} test(s)`
        : `Compared ${data.results.length} language(s) • ${testCases.length} test(s)`;

    const totalCompareRunMs = Math.round(
        data.results.reduce((sum, r) => sum + (Number(r.runMs) || 0), 0) * 10
    ) / 10;
    const compareOut = data.results
        .map((r) => `${(r.label || r.language).toUpperCase()}: ${r.passed}/${r.total} passed (compile ${r.compileMs}ms, run ${r.runMs}ms)`)
        .join('\n');
    const firstFailed = data.results.flatMap((r) => r.cases || []).find((c) => !c.passed);

    addHistoryEntry({
        type: 'Compare',
        language: solutions.some((s) => s.language === activeLanguage) ? activeLanguage : solutions[0].language,
        code: (solutions.find((s) => s.language === activeLanguage) || solutions[0]).code,
        stdin: testCases.map((tc, i) => `Case #${i + 1}: ${tc.input}`).join('\n'),
        stdout: compareOut,
        stderr: firstFailed?.stderr || '',
        error: allLanguagesPassed ? null : (firstFailed?.error || 'Some test cases failed'),
        status: allLanguagesPassed ? 'Success' : 'Failed',
        runtimeMs: totalCompareRunMs,
        memoryKb: null,
        solutions,
    });
}

runCompareBtn.addEventListener('click', async () => {
    runCompareBtn.disabled = true;
    runBtn.disabled = true;
    try {
        await runComparison();
    } catch {
        setStatus('error', 'Error');
        compareSummary.className = 'tests-summary has-fail';
        compareSummary.textContent = 'Network error: Could not reach the API.';
    } finally {
        runCompareBtn.disabled = false;
        runBtn.disabled = false;
    }
});

// Set initial system time for welcome messages
document.querySelectorAll('.sys-time').forEach(el => el.textContent = getSysTime());

runBtn.addEventListener('click', async () => {
    const code = editor.getValue();
    const language = activeLanguage;

    if (activeRightPanel !== 'compare' && !code.trim()) return;

    // Update UI for loading state
    runBtn.disabled = true;
    runBtn.innerHTML = '<svg class="spinner" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="2" x2="12" y2="6"></line><line x1="12" y1="18" x2="12" y2="22"></line><line x1="4.93" y1="4.93" x2="7.76" y2="7.76"></line><line x1="16.24" y1="16.24" x2="19.07" y2="19.07"></line><line x1="2" y1="12" x2="6" y2="12"></line><line x1="18" y1="12" x2="22" y2="12"></line><line x1="4.93" y1="19.07" x2="7.76" y2="16.24"></line><line x1="16.24" y1="7.76" x2="19.07" y2="4.93"></line></svg> <span>Executing...</span>';
    
    if (!document.getElementById('spinner-style')) {
        const style = document.createElement('style');
        style.id = 'spinner-style';
        style.innerHTML = '@keyframes spin { 100% { transform: rotate(360deg); } } .spinner { animation: spin 1s linear infinite; }';
        document.head.appendChild(style);
    }

    setStatus('running', 'Running');

    try {
        if (activeRightPanel === 'compare') {
            await runComparison();
        } else if (activeRightPanel === 'tests') {
            testsSummary.className = 'tests-summary';
            testsSummary.textContent = `Running ${testCases.length} test case(s)...`;

            const response = await fetch('/grade', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    language,
                    code,
                    testCases: testCases.map((tc) => ({
                        input: tc.input,
                        expectedOutput: tc.expectedOutput,
                    })),
                }),
            });

            const data = await response.json();
            if (!response.ok) {
                setStatus('error', 'Failed');
                testsSummary.className = 'tests-summary has-fail';
                testsSummary.textContent = data.error || 'Grading failed';
            } else {
                const { passed, total, totalRuntimeMs } = data.summary;
                data.results.forEach((res, idx) => {
                    if (testCases[idx]) testCases[idx].result = res;
                });
                renderTestCases();

                const allPassed = passed === total;
                setStatus(allPassed ? 'success' : 'error', allPassed ? 'Passed' : 'Failed');
                testsSummary.className = `tests-summary ${allPassed ? 'all-pass' : 'has-fail'}`;
                testsSummary.textContent = `${passed} / ${total} Passed • ${totalRuntimeMs}ms`;

                const firstErrCase = data.results.find((r) => !r.passed && (r.error || r.stderr));
                addHistoryEntry({
                    type: 'Grade',
                    language,
                    code,
                    stdin: testCases.map((tc, i) => `Case #${i + 1}: ${tc.input}`).join('\n'),
                    stdout: data.results
                        .map((r, i) => `Case #${i + 1}: ${r.passed ? 'PASS' : 'FAIL'} (${r.runtimeMs}ms) -> ${r.actualOutput || '(empty)'}`)
                        .join('\n'),
                    stderr: firstErrCase?.stderr || '',
                    error: allPassed ? null : (firstErrCase?.error || `${total - passed} of ${total} test case(s) failed`),
                    status: allPassed
                        ? 'Success'
                        : (firstErrCase?.classification || classifyExecutionStatus(language, false, firstErrCase?.error || '', firstErrCase?.stderr || '')),
                    runtimeMs: typeof totalRuntimeMs === 'number' ? totalRuntimeMs : null,
                    memoryKb: null,
                });
            }
        } else {
            const input = document.getElementById('stdin-input').value;
            terminal.innerHTML = `<div class="welcome-msg"><span class="sys-time">${getSysTime()}</span> Container provisioning...</div>`;
            const startTime = performance.now();

            const response = await fetch('/execute', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ language, code, input })
            });

            const result = await response.json();
            const executionTime = Math.round(performance.now() - startTime);

            if (!response.ok) {
                setStatus('error', 'Failed');
                renderOutput(result.stdout, result.stderr, result.error || 'Execution failed', executionTime, result.source);
                if (typeof result.source === 'string') {
                    addHistoryEntry({
                        type: 'Run',
                        language,
                        code,
                        stdin: input,
                        stdout: result.stdout || '',
                        stderr: result.stderr || '',
                        error: result.error || 'Execution failed',
                        status: result.classification || classifyExecutionStatus(language, false, result.error || '', result.stderr || ''),
                        runtimeMs: executionTime,
                        memoryKb: null,
                    });
                }
            } else {
                setStatus('success', 'Success');
                renderOutput(result.stdout, result.stderr, null, executionTime, result.source);
                addHistoryEntry({
                    type: 'Run',
                    language,
                    code,
                    stdin: input,
                    stdout: result.stdout || '',
                    stderr: result.stderr || '',
                    error: null,
                    status: 'Success',
                    runtimeMs: executionTime,
                    memoryKb: null,
                });
            }
        }
    } catch (err) {
        setStatus('error', 'Error');
        if (activeRightPanel === 'tests') {
            testsSummary.className = 'tests-summary has-fail';
            testsSummary.textContent = 'Network error: Could not reach the API.';
        } else {
            renderOutput('', '', 'Network error: Could not reach the API. Is it running?', '-', 'none');
        }
    } finally {
        runBtn.disabled = false;
        runBtn.innerHTML = '<svg class="run-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg> <span>Execute</span>';
    }
});

function setStatus(state, text) {
    statusBadge.className = `status-badge ${state}`;
    statusText.textContent = text;
}

function renderOutput(stdout, stderr, error, timeMs, source) {
    let html = '';
    
    if (stdout) {
        html += `<div class="out-stream"><pre>${escapeHtml(stdout)}</pre></div>`;
    }
    
    if (stderr) {
        html += `<div class="err-stream"><pre>${escapeHtml(stderr)}</pre></div>`;
    }
    
    if (error) {
        html += `<div class="sys-err"><strong>System Error</strong><br><pre>${escapeHtml(error)}</pre></div>`;
    }
    
    if (!stdout && !stderr && !error) {
        html += `<div class="welcome-msg"><span class="sys-time">${getSysTime()}</span> Process exited with code 0 (No output)</div>`;
    }
    
    const sourceIcon = source === 'cache' 
        ? '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="13 2 13 9 20 9"></polyline><path d="M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"></path></svg>'
        : '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"></polygon></svg>';

    // Add meta info
    html += `
        <div class="meta-info">
            <span><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 16 14"></polyline></svg> ${timeMs}ms</span>
            <span>${sourceIcon} ${source.toUpperCase()}</span>
        </div>`;
    
    terminal.innerHTML = html;
}

function escapeHtml(unsafe) {
    return unsafe
         .replace(/&/g, "&amp;")
         .replace(/</g, "&lt;")
         .replace(/>/g, "&gt;")
         .replace(/"/g, "&quot;")
         .replace(/'/g, "&#039;");
}

// Mouse tracking glow effect
document.querySelectorAll('.pane').forEach(pane => {
    pane.addEventListener('mousemove', e => {
        const rect = pane.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const y = e.clientY - rect.top;
        pane.style.setProperty('--mouse-x', `${x}px`);
        pane.style.setProperty('--mouse-y', `${y}px`);
    });
});

// Phase 4: Benchmark Mode
const benchmarkBtn = document.getElementById('benchmark-btn');
const benchModeGenBtn = document.getElementById('bench-mode-gen');
const benchModeManualBtn = document.getElementById('bench-mode-manual');
const benchGenConfig = document.getElementById('bench-gen-config');
const benchManualConfig = document.getElementById('bench-manual-config');
const benchManualList = document.getElementById('bench-manual-list');
const benchAddManualBtn = document.getElementById('bench-add-manual');
const benchSummary = document.getElementById('bench-summary');
const benchResultsEl = document.getElementById('bench-results');

let benchMode = 'generator';
let manualBenchCases = createDefaultManualBenchCases();
let nextManualBenchId = 3;

function applyBenchModeUI(mode) {
    benchMode = mode === 'manual' ? 'manual' : 'generator';
    benchModeGenBtn.classList.toggle('active', benchMode === 'generator');
    benchModeManualBtn.classList.toggle('active', benchMode === 'manual');
    benchGenConfig.style.display = benchMode === 'generator' ? 'flex' : 'none';
    benchManualConfig.style.display = benchMode === 'manual' ? 'flex' : 'none';
}

function renderManualBenchCases() {
    benchManualList.innerHTML = '';
    manualBenchCases.forEach((item) => {
        const row = document.createElement('div');
        row.className = 'bench-manual-row';
        row.innerHTML = `
            <input type="number" class="bm-n" value="${item.n}" placeholder="n" title="Input size n" />
            <textarea class="bm-in" rows="2" placeholder="stdin...">${escapeHtml(item.input)}</textarea>
            <textarea class="bm-exp" rows="2" placeholder="expected (optional)">${escapeHtml(item.expectedOutput)}</textarea>
            <button type="button" class="remove-case-btn" title="Remove">&times;</button>
        `;
        row.querySelector('.bm-n').addEventListener('input', (e) => {
            item.n = Number(e.target.value) || 0;
            scheduleAutosave();
        });
        row.querySelector('.bm-in').addEventListener('input', (e) => {
            item.input = e.target.value;
            scheduleAutosave();
        });
        row.querySelector('.bm-exp').addEventListener('input', (e) => {
            item.expectedOutput = e.target.value;
            scheduleAutosave();
        });
        row.querySelector('.remove-case-btn').addEventListener('click', () => {
            if (manualBenchCases.length <= 1) return;
            manualBenchCases = manualBenchCases.filter((x) => x.id !== item.id);
            renderManualBenchCases();
            scheduleAutosave();
        });
        benchManualList.appendChild(row);
    });
}

benchModeGenBtn.addEventListener('click', () => {
    applyBenchModeUI('generator');
    scheduleAutosave();
});

benchModeManualBtn.addEventListener('click', () => {
    applyBenchModeUI('manual');
    scheduleAutosave();
});

benchAddManualBtn.addEventListener('click', () => {
    if (manualBenchCases.length >= 5) return;
    const lastN = manualBenchCases[manualBenchCases.length - 1]?.n || 100;
    manualBenchCases.push({ id: nextManualBenchId++, n: lastN * 10, input: '', expectedOutput: '' });
    renderManualBenchCases();
    scheduleAutosave();
});

document.getElementById('bench-sizes').addEventListener('input', () => scheduleAutosave());
document.getElementById('bench-gen-code').addEventListener('input', () => scheduleAutosave());

renderManualBenchCases();

const LANG_COLORS = {
    python: '#a855f7',
    nodejs: '#10b981',
    c: '#3b82f6',
    cpp: '#f59e0b',
    java: '#ec4899',
};

function renderBenchmarkChart(sizes, results) {
    const valid = results.filter((r) => r.status === 'ok');
    if (valid.length === 0 || sizes.length === 0) return '';

    const width = 560;
    const height = 210;
    const pad = { top: 20, right: 20, bottom: 34, left: 52 };
    const plotW = width - pad.left - pad.right;
    const plotH = height - pad.top - pad.bottom;

    const maxMs = Math.max(...valid.map((r) => r.medianRunMs), 1);
    const sortedSizes = [...new Set(sizes)].sort((a, b) => a - b);
    const xPos = (n) => {
        const idx = sortedSizes.indexOf(n);
        if (sortedSizes.length === 1) return pad.left + plotW / 2;
        return pad.left + (idx / (sortedSizes.length - 1)) * plotW;
    };
    const yPos = (ms) => pad.top + plotH - (ms / maxMs) * plotH;

    const languages = [...new Set(results.map((r) => r.language))];
    const gridLines = [0, 0.5, 1].map((f) => {
        const y = pad.top + plotH * (1 - f);
        const val = Math.round(maxMs * f * 10) / 10;
        return `<line x1="${pad.left}" y1="${y}" x2="${width - pad.right}" y2="${y}" stroke="rgba(255,255,255,0.08)" />
                <text x="${pad.left - 8}" y="${y + 4}" text-anchor="end" fill="#94a3b8" font-size="10">${val}ms</text>`;
    }).join('');

    const xLabels = sortedSizes.map((n) => {
        const x = xPos(n);
        return `<text x="${x}" y="${height - 10}" text-anchor="middle" fill="#94a3b8" font-size="10">n=${n}</text>`;
    }).join('');

    const linesAndDots = languages.map((lang) => {
        const color = LANG_COLORS[lang] || '#f8fafc';
        const pts = sortedSizes
            .map((n) => valid.find((r) => r.language === lang && r.n === n))
            .filter(Boolean);
        if (pts.length === 0) return '';
        const poly = pts.map((p) => `${xPos(p.n)},${yPos(p.medianRunMs)}`).join(' ');
        const dots = pts
            .map((p) => `<circle cx="${xPos(p.n)}" cy="${yPos(p.medianRunMs)}" r="4" fill="${color}"><title>${lang} n=${p.n}: ${p.medianRunMs}ms</title></circle>`)
            .join('');
        return `<polyline fill="none" stroke="${color}" stroke-width="2.2" points="${poly}" />${dots}`;
    }).join('');

    const legend = languages.map((lang) => {
        const color = LANG_COLORS[lang] || '#f8fafc';
        return `<span class="legend-item"><span class="legend-swatch" style="background:${color}"></span>${escapeHtml(lang)}</span>`;
    }).join('');

    return `
        <div class="bench-chart-card">
            <div style="font-size:0.78rem; color:var(--text-muted); margin-bottom:0.4rem;">Median Run Time vs. n (in-container, ms)</div>
            <svg viewBox="0 0 ${width} ${height}" style="width:100%; height:auto; display:block;">
                ${gridLines}
                ${xLabels}
                ${linesAndDots}
            </svg>
            <div class="bench-chart-legend">${legend}</div>
        </div>
    `;
}

function renderBenchmarkResults(data) {
    const { sizes, results, overallTimedOut } = data;

    // Compute rank per n among status === 'ok' only
    const ranks = new Map();
    for (const n of sizes) {
        const okForN = results
            .filter((r) => r.n === n && r.status === 'ok')
            .sort((a, b) => a.medianRunMs - b.medianRunMs);
        okForN.forEach((r, idx) => ranks.set(`${r.language}:${r.n}`, `#${idx + 1}`));
    }

    const statusBadgeHtml = (r) => {
        if (r.status === 'ok') return `<span class="case-badge pass">OK</span>`;
        if (r.status === 'wrong_answer') return `<span class="case-badge warn" title="${escapeHtml(r.error || '')}">WRONG ANS</span>`;
        if (r.status === 'timeout') return `<span class="case-badge fail">TIMEOUT</span>`;
        if (r.status === 'oom') return `<span class="case-badge fail">OOM</span>`;
        return `<span class="case-badge fail" title="${escapeHtml(r.error || '')}">ERROR</span>`;
    };

    const rowsHtml = results.map((r) => {
        const rank = ranks.get(`${r.language}:${r.n}`) || '—';
        const memMb = r.peakMemKb ? `${(r.peakMemKb / 1024).toFixed(1)} MB` : '—';
        const isOk = r.status === 'ok';
        return `
            <tr>
                <td class="compare-lang-cell">${escapeHtml(r.language)}</td>
                <td class="mono">${r.n}</td>
                <td>${statusBadgeHtml(r)}</td>
                <td class="mono">${r.compileMs} ms</td>
                <td class="mono">${isOk ? `${r.medianRunMs} ms` : '—'}</td>
                <td class="mono">${isOk ? `${r.minRunMs} ms` : '—'}</td>
                <td class="mono">${isOk ? `${r.maxRunMs} ms` : '—'}</td>
                <td class="mono">${memMb}</td>
                <td class="mono">${rank}</td>
            </tr>
        `;
    }).join('');

    const failuresHtml = results
        .filter((r) => r.status !== 'ok')
        .map((r) => `<div class="compare-detail-card failed"><strong>${escapeHtml(r.language.toUpperCase())} (n=${r.n}) — ${r.status.toUpperCase()}</strong>: ${escapeHtml(r.error || r.stderr || 'Failed')}</div>`)
        .join('');

    const noticeHtml = overallTimedOut
        ? `<div class="sys-err">Overall benchmark time limit (90s) reached; partial results shown.</div>`
        : '';

    benchResultsEl.innerHTML = `
        ${noticeHtml}
        ${renderBenchmarkChart(sizes, results)}
        <table class="compare-table">
            <thead>
                <tr>
                    <th>Lang</th>
                    <th>n</th>
                    <th>Status</th>
                    <th>Compile</th>
                    <th>Median</th>
                    <th>Min</th>
                    <th>Max</th>
                    <th>Peak Mem</th>
                    <th>Rank</th>
                </tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
        </table>
        ${failuresHtml ? `<div class="compare-details">${failuresHtml}</div>` : ''}
    `;
}

async function runBenchmark() {
    languageBuffers[activeLanguage] = editor.getValue();
    const solutions = Object.entries(languageBuffers)
        .filter(([, code]) => code && code.trim().length > 0)
        .map(([language, code]) => ({ language, code }));

    if (solutions.length === 0) {
        benchSummary.className = 'tests-summary has-fail';
        benchSummary.textContent = 'Write code in at least one language tab';
        return;
    }

    const payload = { solutions, mode: benchMode };
    if (benchMode === 'generator') {
        const sizes = document.getElementById('bench-sizes').value
            .split(',')
            .map((s) => Number(s.trim()))
            .filter((n) => Number.isFinite(n) && n > 0);
        payload.generator = {
            language: 'python',
            code: document.getElementById('bench-gen-code').value,
            sizes,
        };
    } else {
        payload.cases = manualBenchCases.map((c) => ({
            n: c.n,
            input: c.input,
            expectedOutput: c.expectedOutput,
        }));
    }

    setStatus('running', 'Benchmarking');
    benchSummary.className = 'tests-summary';
    benchSummary.textContent = `Benchmarking ${solutions.length} language(s) sequentially...`;
    benchmarkBtn.disabled = true;
    runBtn.disabled = true;

    try {
        const response = await fetch('/benchmark', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
        });
        const data = await response.json();
        if (!response.ok) {
            setStatus('error', 'Failed');
            benchSummary.className = 'tests-summary has-fail';
            benchSummary.textContent = data.error || 'Benchmark failed';
            return;
        }
        renderBenchmarkResults(data);
        const allOk = data.results.every((r) => r.status === 'ok');
        setStatus(allOk ? 'success' : 'error', allOk ? 'Benchmarked' : 'Issues');
        benchSummary.className = `tests-summary ${allOk ? 'all-pass' : 'has-fail'}`;
        benchSummary.textContent = `Done • ${data.results.length} cell(s) measured`;

        const okCells = data.results.filter((r) => r.status === 'ok');
        const peakMem = okCells.length > 0 ? Math.max(...okCells.map((r) => r.peakMemKb || 0)) : null;
        const avgMedianMs = okCells.length > 0
            ? Math.round((okCells.reduce((s, r) => s + (r.medianRunMs || 0), 0) / okCells.length) * 10) / 10
            : null;
        const firstBad = data.results.find((r) => r.status !== 'ok');

        addHistoryEntry({
            type: 'Benchmark',
            language: solutions.some((s) => s.language === activeLanguage) ? activeLanguage : solutions[0].language,
            code: (solutions.find((s) => s.language === activeLanguage) || solutions[0]).code,
            stdin: benchMode === 'generator'
                ? `Generator sizes: ${(data.sizes || []).join(', ')}`
                : manualBenchCases.map((m) => `n=${m.n}: ${m.input}`).join('\n'),
            stdout: data.results
                .map((r) => `${r.language.toUpperCase()} (n=${r.n}): ${r.status.toUpperCase()} ${r.status === 'ok' ? `median ${r.medianRunMs}ms, peak ${(r.peakMemKb / 1024).toFixed(1)}MB` : ''}`)
                .join('\n'),
            stderr: firstBad?.stderr || '',
            error: allOk ? null : (firstBad?.error || 'One or more benchmark cells failed'),
            status: allOk ? 'Success' : (firstBad?.status === 'timeout' ? 'Timeout' : firstBad?.status === 'oom' ? 'OOM' : 'Failed'),
            runtimeMs: avgMedianMs,
            memoryKb: peakMem && peakMem > 0 ? peakMem : null,
            solutions,
        });
    } catch {
        setStatus('error', 'Error');
        benchSummary.className = 'tests-summary has-fail';
        benchSummary.textContent = 'Network error: Could not reach the API.';
    } finally {
        benchmarkBtn.disabled = false;
        runBtn.disabled = false;
    }
}

benchmarkBtn.addEventListener('click', () => {
    switchRightPanel('benchmark');
    runBenchmark();
});

// Ready-made sample problems (all 5 languages + test cases + benchmark generator)
const PROBLEM_PRESETS = {
    sort: {
        solutions: {
            python: `import sys\ndata = sys.stdin.read().split()\nn = int(data[0])\narr = sorted(map(int, data[1:n+1]))\nprint(arr[0], arr[-1])`,
            nodejs: `const data = require('fs').readFileSync(0, 'utf8').trim().split(/\\s+/);\nconst n = Number(data[0]);\nconst arr = data.slice(1, n + 1).map(Number).sort((a, b) => a - b);\nconsole.log(arr[0], arr[arr.length - 1]);`,
            c: `#include <stdio.h>\n#include <stdlib.h>\nint cmp(const void *a, const void *b){ return (*(int*)a - *(int*)b); }\nint main(){\n    int n; if (scanf("%d", &n) != 1) return 0;\n    int *a = malloc(sizeof(int) * n);\n    for (int i = 0; i < n; i++) scanf("%d", &a[i]);\n    qsort(a, n, sizeof(int), cmp);\n    printf("%d %d\\n", a[0], a[n-1]);\n    free(a);\n    return 0;\n}`,
            cpp: `#include <iostream>\n#include <vector>\n#include <algorithm>\nint main(){\n    std::ios::sync_with_stdio(false);\n    std::cin.tie(nullptr);\n    int n; if (!(std::cin >> n)) return 0;\n    std::vector<int> a(n);\n    for (int i = 0; i < n; i++) std::cin >> a[i];\n    std::sort(a.begin(), a.end());\n    std::cout << a.front() << " " << a.back() << "\\n";\n    return 0;\n}`,
            java: `import java.io.*;\nimport java.util.*;\npublic class Main {\n    public static void main(String[] args) throws Exception {\n        BufferedReader br = new BufferedReader(new InputStreamReader(System.in));\n        StringTokenizer st = new StringTokenizer(br.readLine());\n        int n = Integer.parseInt(st.nextToken());\n        int[] a = new int[n];\n        int idx = 0;\n        while (idx < n) {\n            while (!st.hasMoreTokens()) st = new StringTokenizer(br.readLine());\n            a[idx++] = Integer.parseInt(st.nextToken());\n        }\n        Arrays.sort(a);\n        System.out.println(a[0] + " " + a[n - 1]);\n    }\n}`
        },
        testCases: [
            { input: '5\n5 1 4 2 3', expectedOutput: '1 5' },
            { input: '3\n10 -2 7', expectedOutput: '-2 10' },
        ],
        sizes: '100, 1000, 10000',
        generator: `import sys\nn = int(sys.stdin.read().strip())\nprint(n)\nprint(" ".join(str(i) for i in range(n, 0, -1)))`,
    },
    sum_squares: {
        solutions: {
            python: `n = int(input())\nprint(sum(i * i for i in range(1, n + 1)) % 1000000007)`,
            nodejs: `const n = Number(require('fs').readFileSync(0, 'utf8').trim());\nlet s = 0n, MOD = 1000000007n;\nfor (let i = 1n; i <= BigInt(n); i++) s = (s + i * i) % MOD;\nconsole.log(s.toString());`,
            c: `#include <stdio.h>\nint main(){\n    long long n, s = 0, mod = 1000000007;\n    scanf("%lld", &n);\n    for (long long i = 1; i <= n; i++) s = (s + i * i) % mod;\n    printf("%lld\\n", s);\n    return 0;\n}`,
            cpp: `#include <iostream>\nint main(){\n    long long n, s = 0, mod = 1000000007;\n    std::cin >> n;\n    for (long long i = 1; i <= n; i++) s = (s + i * i) % mod;\n    std::cout << s << "\\n";\n    return 0;\n}`,
            java: `import java.util.Scanner;\npublic class Main {\n    public static void main(String[] args) {\n        long n = new Scanner(System.in).nextLong();\n        long s = 0, mod = 1000000007L;\n        for (long i = 1; i <= n; i++) s = (s + i * i) % mod;\n        System.out.println(s);\n    }\n}`
        },
        testCases: [
            { input: '3', expectedOutput: '14' },
            { input: '10', expectedOutput: '385' },
        ],
        sizes: '1000, 10000, 100000',
        generator: `import sys\nprint(sys.stdin.read().strip())`,
    },
    fibonacci: {
        solutions: {
            python: `n = int(input())\na, b = 0, 1\nfor _ in range(n):\n    a, b = b, (a + b) % 1000000007\nprint(a)`,
            nodejs: `const n = Number(require('fs').readFileSync(0, 'utf8').trim());\nlet a = 0, b = 1, mod = 1000000007;\nfor (let i = 0; i < n; i++) { const t = (a + b) % mod; a = b; b = t; }\nconsole.log(a);`,
            c: `#include <stdio.h>\nint main(){\n    int n; scanf("%d", &n);\n    long long a = 0, b = 1, mod = 1000000007;\n    for (int i = 0; i < n; i++) { long long t = (a + b) % mod; a = b; b = t; }\n    printf("%lld\\n", a);\n    return 0;\n}`,
            cpp: `#include <iostream>\nint main(){\n    int n; std::cin >> n;\n    long long a = 0, b = 1, mod = 1000000007;\n    for (int i = 0; i < n; i++) { long long t = (a + b) % mod; a = b; b = t; }\n    std::cout << a << "\\n";\n    return 0;\n}`,
            java: `import java.util.Scanner;\npublic class Main {\n    public static void main(String[] args) {\n        int n = new Scanner(System.in).nextInt();\n        long a = 0, b = 1, mod = 1000000007L;\n        for (int i = 0; i < n; i++) { long t = (a + b) % mod; a = b; b = t; }\n        System.out.println(a);\n    }\n}`
        },
        testCases: [
            { input: '10', expectedOutput: '55' },
            { input: '50', expectedOutput: '586268941' },
        ],
        sizes: '1000, 10000, 100000',
        generator: `import sys\nprint(sys.stdin.read().strip())`,
    },
};

const presetSelector = document.getElementById('preset-selector');
presetSelector.addEventListener('change', (e) => {
    const key = e.target.value;
    const preset = PROBLEM_PRESETS[key];
    if (!preset) return;

    Object.entries(preset.solutions).forEach(([lang, code]) => {
        languageBuffers[lang] = code;
    });
    setEditorValueSilently(languageBuffers[activeLanguage] || '');
    updateLangTabIndicators();

    testCases = preset.testCases.map((tc, idx) => ({
        id: idx + 1,
        input: tc.input,
        expectedOutput: tc.expectedOutput,
        result: null,
    }));
    nextCaseId = testCases.length + 1;
    renderTestCases();

    document.getElementById('bench-sizes').value = preset.sizes;
    document.getElementById('bench-gen-code').value = preset.generator;
    testsSummary.className = 'tests-summary';
    testsSummary.textContent = `Loaded "${key}" preset (${testCases.length} cases)`;
    e.target.value = '';
    saveStateNow();
});

function loadSavedState() {
    try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (!raw) {
            setSaveStatus('saved', 'Saved');
            return;
        }
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            setSaveStatus('saved', 'Saved');
            return;
        }

        if (parsed.languageBuffers && typeof parsed.languageBuffers === 'object') {
            SUPPORTED_LANGUAGES.forEach((lang) => {
                if (typeof parsed.languageBuffers[lang] === 'string') {
                    languageBuffers[lang] = parsed.languageBuffers[lang];
                }
            });
        }

        if (parsed.solutionBBuffers && typeof parsed.solutionBBuffers === 'object') {
            SUPPORTED_LANGUAGES.forEach((lang) => {
                if (typeof parsed.solutionBBuffers[lang] === 'string') {
                    solutionBBuffers[lang] = parsed.solutionBBuffers[lang];
                }
            });
        }

        if (parsed.compareMode === 'same' || parsed.compareMode === 'cross') {
            compareMode = parsed.compareMode;
        }

        if (typeof parsed.activeLanguage === 'string' && SUPPORTED_LANGUAGES.includes(parsed.activeLanguage)) {
            activeLanguage = parsed.activeLanguage;
        }

        if (Array.isArray(parsed.testCases) && parsed.testCases.length > 0) {
            const restoredCases = parsed.testCases
                .filter((tc) => tc && typeof tc === 'object')
                .map((tc, idx) => ({
                    id: idx + 1,
                    input: typeof tc.input === 'string' ? tc.input : '',
                    expectedOutput: typeof tc.expectedOutput === 'string' ? tc.expectedOutput : '',
                    result: null,
                }));
            if (restoredCases.length > 0) {
                testCases = restoredCases;
                nextCaseId = testCases.length + 1;
            }
        }

        if (parsed.benchmark && typeof parsed.benchmark === 'object') {
            if (parsed.benchmark.mode === 'manual' || parsed.benchmark.mode === 'generator') {
                applyBenchModeUI(parsed.benchmark.mode);
            }
            if (typeof parsed.benchmark.sizes === 'string') {
                document.getElementById('bench-sizes').value = parsed.benchmark.sizes;
            }
            if (typeof parsed.benchmark.generatorCode === 'string') {
                document.getElementById('bench-gen-code').value = parsed.benchmark.generatorCode;
            }
            if (Array.isArray(parsed.benchmark.manualCases) && parsed.benchmark.manualCases.length > 0) {
                const restoredManual = parsed.benchmark.manualCases
                    .filter((m) => m && typeof m === 'object')
                    .slice(0, 5)
                    .map((m, idx) => ({
                        id: idx + 1,
                        n: Number.isFinite(Number(m.n)) ? Number(m.n) : 100,
                        input: typeof m.input === 'string' ? m.input : '',
                        expectedOutput: typeof m.expectedOutput === 'string' ? m.expectedOutput : '',
                    }));
                if (restoredManual.length > 0) {
                    manualBenchCases = restoredManual;
                    nextManualBenchId = manualBenchCases.length + 1;
                }
            }
        }
        setSaveStatus('saved', 'Saved');
    } catch {
        // Malformed JSON or localStorage access failure: keep defaults safely
        setSaveStatus('error', 'Save failed');
    }
}

resetStateBtn.addEventListener('click', () => {
    const confirmed = window.confirm(
        'Reset all saved code buffers, test cases, and benchmark settings to defaults?'
    );
    if (!confirmed) return;

    if (autosaveTimer) {
        clearTimeout(autosaveTimer);
        autosaveTimer = null;
    }

    try {
        localStorage.removeItem(STORAGE_KEY);
        setSaveStatus('saved', 'Saved');
    } catch {
        setSaveStatus('error', 'Save failed');
    }

    languageBuffers = createDefaultBuffers();
    solutionBBuffers = createDefaultSolutionBBuffers();
    activeLanguage = 'python';
    langSelector.value = 'python';
    const cmMode = getCodeMirrorMode('python');
    editor.setOption('mode', cmMode);
    editorB.setOption('mode', cmMode);
    setEditorValueSilently(languageBuffers.python);
    setEditorBValueSilently('');
    applyCompareModeUI('cross');
    updateLangTabIndicators();

    testCases = createDefaultTestCases();
    nextCaseId = 2;
    renderTestCases();
    testsSummary.className = 'tests-summary';
    testsSummary.textContent = 'Add cases and click Execute';

    applyBenchModeUI('generator');
    document.getElementById('bench-sizes').value = DEFAULT_BENCH_SIZES;
    document.getElementById('bench-gen-code').value = DEFAULT_BENCH_GEN_CODE;
    manualBenchCases = createDefaultManualBenchCases();
    nextManualBenchId = 3;
    renderManualBenchCases();
});

// Initialize state from localStorage without overwriting restored code with starter templates
loadSavedState();
langSelector.value = activeLanguage;
const initMode = getCodeMirrorMode(activeLanguage);
editor.setOption('mode', initMode);
editorB.setOption('mode', initMode);
setEditorValueSilently(languageBuffers[activeLanguage] || '');
setEditorBValueSilently(solutionBBuffers[activeLanguage] || '');
applyCompareModeUI(compareMode);
updateLangTabIndicators();
renderTestCases();
renderManualBenchCases();

// Level 1 Phase 2: Execution History
const HISTORY_STORAGE_KEY = 'polyglot-code-runner-history-v1';
const MAX_HISTORY_ENTRIES = 50;

const historyListEl = document.getElementById('history-list');
const historyDetailEl = document.getElementById('history-detail');
const historySummaryEl = document.getElementById('history-summary');
const clearHistoryBtn = document.getElementById('clear-history-btn');

let executionHistory = [];
let selectedHistoryId = null;

function classifyExecutionStatus(language, ok, error, stderr) {
    if (ok) return 'Success';
    const errText = `${error || ''}\n${stderr || ''}`;
    if (/timed out/i.test(errText)) return 'Timeout';
    if (/Out of memory|137/i.test(errText)) return 'OOM';
    if (
        (language === 'c' || language === 'cpp' || language === 'java') &&
        /error:|javac|gcc|g\+\+|ld returned|undeclared|expected/i.test(stderr || '')
    ) {
        return 'Compile Error';
    }
    if (
        (language === 'python' || language === 'nodejs') &&
        /SyntaxError|IndentationError/i.test(stderr || '')
    ) {
        return 'Compile Error';
    }
    return 'Runtime Error';
}

function loadHistory() {
    try {
        const raw = localStorage.getItem(HISTORY_STORAGE_KEY);
        if (!raw) {
            executionHistory = [];
            return;
        }
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) {
            executionHistory = [];
            return;
        }
        executionHistory = parsed
            .filter((item) => item && typeof item === 'object' && typeof item.id === 'string' && typeof item.language === 'string')
            .slice(0, MAX_HISTORY_ENTRIES);
    } catch {
        executionHistory = [];
    }
}

function saveHistory() {
    try {
        localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(executionHistory.slice(0, MAX_HISTORY_ENTRIES)));
    } catch {
        // Never crash editor or execution workflow if localStorage fails
    }
}

function addHistoryEntry(partial) {
    if (!partial || !partial.language || (typeof partial.code !== 'string' || !partial.code.trim())) {
        return;
    }
    const entry = {
        id: typeof crypto !== 'undefined' && crypto.randomUUID
            ? crypto.randomUUID()
            : `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        timestamp: new Date().toISOString(),
        type: partial.type || 'Run',
        language: partial.language,
        code: partial.code,
        stdin: typeof partial.stdin === 'string' ? partial.stdin : '',
        stdout: typeof partial.stdout === 'string' ? partial.stdout : '',
        stderr: typeof partial.stderr === 'string' ? partial.stderr : '',
        error: partial.error || null,
        status: partial.status || 'Success',
        runtimeMs: typeof partial.runtimeMs === 'number' ? partial.runtimeMs : null,
        memoryKb: typeof partial.memoryKb === 'number' ? partial.memoryKb : null,
        solutions: Array.isArray(partial.solutions) ? partial.solutions : null,
    };

    executionHistory.unshift(entry);
    if (executionHistory.length > MAX_HISTORY_ENTRIES) {
        executionHistory = executionHistory.slice(0, MAX_HISTORY_ENTRIES);
    }
    selectedHistoryId = entry.id;
    saveHistory();
    renderHistory();
}

function historyStatusClass(status) {
    if (status === 'Success') return 'pass';
    if (status === 'Timeout' || status === 'OOM' || status === 'Out of Memory') return 'warn';
    return 'fail';
}

function formatHistoryTime(iso) {
    try {
        return new Date(iso).toLocaleString();
    } catch {
        return iso;
    }
}

function reopenHistoryEntry(entry) {
    if (!entry) return;
    let isSameLangEntry = false;
    if (Array.isArray(entry.solutions) && entry.solutions.length > 0) {
        const hasSolutionB = entry.solutions.some((s) => s && s.label === 'Solution B');
        if (hasSolutionB) {
            isSameLangEntry = true;
            const solA = entry.solutions.find((s) => s.label === 'Solution A') || entry.solutions[0];
            const solB = entry.solutions.find((s) => s.label === 'Solution B');
            if (solA && SUPPORTED_LANGUAGES.includes(solA.language)) {
                languageBuffers[solA.language] = solA.code;
            }
            if (solB && SUPPORTED_LANGUAGES.includes(solB.language)) {
                solutionBBuffers[solB.language] = solB.code;
            }
        } else {
            entry.solutions.forEach((sol) => {
                if (sol && SUPPORTED_LANGUAGES.includes(sol.language) && typeof sol.code === 'string') {
                    languageBuffers[sol.language] = sol.code;
                }
            });
        }
    }
    const targetLang = SUPPORTED_LANGUAGES.includes(entry.language) ? entry.language : activeLanguage;
    languageBuffers[targetLang] = entry.code;
    activeLanguage = targetLang;
    langSelector.value = targetLang;
    const cmMode = getCodeMirrorMode(targetLang);
    editor.setOption('mode', cmMode);
    editorB.setOption('mode', cmMode);
    setEditorValueSilently(languageBuffers[targetLang] || '');
    setEditorBValueSilently(solutionBBuffers[targetLang] || '');
    if (isSameLangEntry) {
        applyCompareModeUI('same');
    }
    updateLangTabIndicators();

    if (entry.type === 'Run' && typeof entry.stdin === 'string') {
        document.getElementById('stdin-input').value = entry.stdin;
    }
    scheduleAutosave();
}

function renderHistoryDetail(entry) {
    if (!entry) {
        historyDetailEl.style.display = 'none';
        historyDetailEl.innerHTML = '';
        return;
    }
    const runtimeLabel = entry.runtimeMs !== null ? `${entry.runtimeMs} ms` : 'N/A';
    const memLabel = entry.memoryKb !== null ? `${(entry.memoryKb / 1024).toFixed(1)} MB` : null;
    const badgeClass = historyStatusClass(entry.status);

    historyDetailEl.style.display = 'flex';
    historyDetailEl.innerHTML = `
        <div class="history-detail-header">
            <div class="history-item-top">
                <span class="history-lang">${escapeHtml(entry.language)}</span>
                <span class="history-type">${escapeHtml(entry.type)}</span>
                <span class="case-badge ${badgeClass}">${escapeHtml(entry.status)}</span>
            </div>
            <button type="button" id="history-reopen-btn" class="btn-secondary btn-xs">Reopen in Editor</button>
        </div>
        <div class="history-detail-stats">
            <span>${escapeHtml(formatHistoryTime(entry.timestamp))}</span>
            <span>Runtime: ${escapeHtml(runtimeLabel)}</span>
            ${memLabel ? `<span>Peak Mem: ${escapeHtml(memLabel)}</span>` : ''}
        </div>
        <div class="history-detail-block">
            <label>Source Code</label>
            <pre>${escapeHtml(entry.code)}</pre>
        </div>
        ${entry.stdin ? `<div class="history-detail-block"><label>Standard Input (stdin)</label><pre>${escapeHtml(entry.stdin)}</pre></div>` : ''}
        <div class="history-detail-block">
            <label>Standard Output (stdout)</label>
            <pre>${escapeHtml(entry.stdout || '(empty)')}</pre>
        </div>
        ${entry.stderr ? `<div class="history-detail-block is-stderr"><label>Standard Error (stderr)</label><pre>${escapeHtml(entry.stderr)}</pre></div>` : ''}
        ${entry.error ? `<div class="history-detail-block is-stderr"><label>Error</label><pre>${escapeHtml(entry.error)}</pre></div>` : ''}
    `;

    document.getElementById('history-reopen-btn').addEventListener('click', () => {
        reopenHistoryEntry(entry);
    });
}

function renderHistory() {
    historySummaryEl.textContent = `${executionHistory.length} / ${MAX_HISTORY_ENTRIES} executions`;

    if (executionHistory.length === 0) {
        historyListEl.innerHTML = '<div class="welcome-msg">No executions recorded yet. Run code, grade test cases, compare, or benchmark to populate history.</div>';
        renderHistoryDetail(null);
        return;
    }

    historyListEl.innerHTML = '';
    executionHistory.forEach((entry) => {
        const item = document.createElement('div');
        item.className = `history-item${entry.id === selectedHistoryId ? ' selected' : ''}`;
        const badgeClass = historyStatusClass(entry.status);
        const langLabel = Array.isArray(entry.solutions) && entry.solutions.length > 1
            ? `${entry.language} (+${entry.solutions.length - 1})`
            : entry.language;
        const runtimeHtml = entry.runtimeMs !== null ? `<span>${entry.runtimeMs}ms</span>` : '';

        item.innerHTML = `
            <div class="history-item-main">
                <div class="history-item-top">
                    <span class="history-lang">${escapeHtml(langLabel)}</span>
                    <span class="history-type">${escapeHtml(entry.type)}</span>
                    <span class="case-badge ${badgeClass}">${escapeHtml(entry.status)}</span>
                    ${runtimeHtml}
                </div>
                <div class="history-meta">${escapeHtml(formatHistoryTime(entry.timestamp))}</div>
            </div>
            <button type="button" class="remove-case-btn" title="Delete entry" aria-label="Delete entry">&times;</button>
        `;

        item.addEventListener('click', (e) => {
            if (e.target.closest('.remove-case-btn')) return;
            selectedHistoryId = entry.id;
            renderHistory();
        });

        item.querySelector('.remove-case-btn').addEventListener('click', (e) => {
            e.stopPropagation();
            executionHistory = executionHistory.filter((h) => h.id !== entry.id);
            if (selectedHistoryId === entry.id) {
                selectedHistoryId = executionHistory[0]?.id || null;
            }
            saveHistory();
            renderHistory();
        });

        historyListEl.appendChild(item);
    });

    const selected = executionHistory.find((h) => h.id === selectedHistoryId) || executionHistory[0];
    if (selected) {
        selectedHistoryId = selected.id;
        renderHistoryDetail(selected);
    }
}

clearHistoryBtn.addEventListener('click', () => {
    if (executionHistory.length === 0) return;
    if (!window.confirm('Clear all execution history?')) return;
    executionHistory = [];
    selectedHistoryId = null;
    try {
        localStorage.removeItem(HISTORY_STORAGE_KEY);
    } catch {
        // Ignore storage errors
    }
    renderHistory();
});

loadHistory();
renderHistory();
