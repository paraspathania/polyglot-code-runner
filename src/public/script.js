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

// Set initial content
editor.setValue(codeTemplates.python);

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
const runCompareBtn = document.getElementById('run-compare-btn');
const compareSummary = document.getElementById('compare-summary');
const compareResultsEl = document.getElementById('compare-results');

let activeLanguage = 'python';
const languageBuffers = {
    python: codeTemplates.python,
    nodejs: '',
    c: '',
    cpp: '',
    java: '',
};

let activeRightPanel = 'terminal';
let testCases = [
    { id: 1, input: 'OmniCode', expectedOutput: 'Hello, OmniCode! Welcome to OmniCode.', result: null }
];
let nextCaseId = 2;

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
    activeLanguage = lang;
    langSelector.value = lang;
    editor.setOption('mode', getCodeMirrorMode(lang));
    editor.setValue(languageBuffers[lang] || '');
    updateLangTabIndicators();
}

editor.on('change', () => {
    languageBuffers[activeLanguage] = editor.getValue();
    updateLangTabIndicators();
});

langTabs.forEach((tab) => {
    tab.addEventListener('click', () => {
        const lang = tab.getAttribute('data-lang');
        if (lang) switchLanguage(lang);
    });
});

loadTemplateBtn.addEventListener('click', () => {
    const tpl = codeTemplates[activeLanguage] || '';
    editor.setValue(tpl);
    languageBuffers[activeLanguage] = tpl;
    updateLangTabIndicators();
});

rightTabs.forEach((tab) => {
    tab.addEventListener('click', () => {
        const target = tab.getAttribute('data-panel');
        if (!target) return;
        activeRightPanel = target;
        rightTabs.forEach((t) => t.classList.toggle('active', t === tab));
        document.getElementById('panel-terminal').classList.toggle('active', target === 'terminal');
        document.getElementById('panel-tests').classList.toggle('active', target === 'tests');
        document.getElementById('panel-compare').classList.toggle('active', target === 'compare');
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
        });
        card.querySelector('.tc-expected').addEventListener('input', (e) => {
            tc.expectedOutput = e.target.value;
            tc.result = null;
        });
        card.querySelector('.remove-case-btn').addEventListener('click', () => {
            if (testCases.length <= 1) return;
            testCases = testCases.filter((item) => item.id !== tc.id);
            renderTestCases();
        });

        testCasesList.appendChild(card);
    });
}

addCaseBtn.addEventListener('click', () => {
    testCases.push({ id: nextCaseId++, input: '', expectedOutput: '', result: null });
    renderTestCases();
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

async function runComparison() {
    languageBuffers[activeLanguage] = editor.getValue();
    const solutions = Object.entries(languageBuffers)
        .filter(([, code]) => code && code.trim().length > 0)
        .map(([language, code]) => ({ language, code }));

    if (solutions.length === 0) {
        compareSummary.className = 'tests-summary has-fail';
        compareSummary.textContent = 'Write code in at least one language tab';
        return;
    }

    setStatus('running', 'Comparing');
    compareSummary.className = 'tests-summary';
    compareSummary.textContent = `Running ${solutions.length} language(s) on ${testCases.length} test(s)...`;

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

    renderCompareResults(data.results);
    const allLanguagesPassed = data.results.every((r) => r.passed === r.total);
    setStatus(allLanguagesPassed ? 'success' : 'error', allLanguagesPassed ? 'Compared' : 'Partial');
    compareSummary.className = `tests-summary ${allLanguagesPassed ? 'all-pass' : 'has-fail'}`;
    compareSummary.textContent = `Compared ${data.results.length} language(s) • ${testCases.length} test(s)`;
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
            const executionTime = (performance.now() - startTime).toFixed(0);

            if (!response.ok) {
                setStatus('error', 'Failed');
                renderOutput(result.stdout, result.stderr, result.error || 'Execution failed', executionTime, result.source);
            } else {
                setStatus('success', 'Success');
                renderOutput(result.stdout, result.stderr, null, executionTime, result.source);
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
