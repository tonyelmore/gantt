#!/usr/bin/env node
// Browser test suite for gantt.html.
//
// Drives a headless Chrome over the DevTools protocol using only Node built-ins
// (fetch + WebSocket, Node 22+). No npm install needed.
//
//   node tests/run.mjs                 run every test
//   node tests/run.mjs dark modal      run tests whose name contains "dark" or "modal"
//   SCREENSHOTS=1 node tests/run.mjs   also save a screenshot per test to tests/screenshots/
//   CHROME_PATH=/path/to/chrome ...    use a specific Chrome/Chromium binary
//
// Exit code is non-zero if any test fails.

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PAGE_URL = pathToFileURL(join(ROOT, 'gantt.html')).href;
const SHOT_DIR = join(ROOT, 'tests', 'screenshots');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Fixture plan with hand-checked critical-path results:
//   #1 A 5d            ES 0  EF 5   critical
//   #2 B 3d  <- 1      ES 5  EF 8   critical
//   #3 C 2d  <- 1      ES 5  EF 7   slack 1
//   #4 D 4d  <- 2,3    ES 8  EF 12  critical
//   #5 E 1d            ES 0  EF 1   slack 11
// Project duration 12d, 3 of 5 tasks critical, 2 ready now.
// ---------------------------------------------------------------------------
const FIXTURE = {
    projectName: 'Fixture Plan',
    startDate: '2026-12-07', // a Monday
    tasks: [
        { id: 1, name: 'Alpha', team: 'internal', prereqs: [], duration: 5 },
        { id: 2, name: 'Bravo', team: 'external', prereqs: [1], duration: 3 },
        { id: 3, name: 'Charlie', team: 'internal', prereqs: [1], duration: 2 },
        { id: 4, name: 'Delta', team: 'internal', prereqs: [2, 3], duration: 4 },
        { id: 5, name: 'Echo', team: 'external', prereqs: [], duration: 1 },
    ],
};

// A larger plan (20 tasks in a chain-ish shape) for scrolling/layout tests.
const BIG_PLAN = {
    projectName: 'Big Plan',
    startDate: '2026-12-07',
    tasks: Array.from({ length: 20 }, (_, i) => ({
        id: i + 1,
        name: `Task number ${i + 1}`,
        team: i % 2 ? 'external' : 'internal',
        prereqs: i === 0 ? [] : [i],
        duration: 2,
    })),
};

// ---------------------------------------------------------------------------
// Chrome + DevTools protocol plumbing
// ---------------------------------------------------------------------------
function findChrome() {
    const candidates = [
        process.env.CHROME_PATH,
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Chromium.app/Contents/MacOS/Chromium',
        '/usr/bin/google-chrome',
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser',
    ].filter(Boolean);
    const found = candidates.find((p) => existsSync(p));
    if (!found) throw new Error('Chrome not found. Set CHROME_PATH to a Chrome/Chromium binary.');
    return found;
}

class Browser {
    async start() {
        this.profileDir = mkdtempSync(join(tmpdir(), 'gantt-tests-'));
        this.proc = spawn(findChrome(), [
            '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
            '--allow-file-access-from-files', // needed for the private file system on file:// pages
            `--user-data-dir=${this.profileDir}`, '--remote-debugging-port=0', 'about:blank',
        ], { stdio: 'ignore' });

        // Chrome writes the chosen port to DevToolsActivePort in the profile dir
        const portFile = join(this.profileDir, 'DevToolsActivePort');
        for (let i = 0; i < 100 && !existsSync(portFile); i++) await sleep(100);
        const port = readFileSync(portFile, 'utf8').split('\n')[0].trim();
        let targets = [];
        for (let i = 0; i < 50 && !targets.some((t) => t.type === 'page'); i++) {
            try { targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); } catch { /* not up yet */ }
            if (!targets.some((t) => t.type === 'page')) await sleep(100);
        }
        const page = targets.find((t) => t.type === 'page');
        this.ws = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((r, j) => { this.ws.onopen = r; this.ws.onerror = j; });

        this.nextId = 0;
        this.pending = new Map();
        this.requests = [];
        this.consoleErrors = [];
        this.ws.onmessage = (e) => {
            const msg = JSON.parse(e.data);
            if (msg.id && this.pending.has(msg.id)) {
                const { resolve: res, reject: rej } = this.pending.get(msg.id);
                this.pending.delete(msg.id);
                msg.error ? rej(new Error(msg.error.message)) : res(msg.result);
            } else if (msg.method === 'Network.requestWillBeSent') {
                this.requests.push(msg.params.request.url);
            } else if (msg.method === 'Runtime.exceptionThrown') {
                this.consoleErrors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
            } else if (msg.method === 'Page.javascriptDialogOpening') {
                // e.g. the "unsaved changes" prompt when a test navigates away: always accept
                this.send('Page.handleJavaScriptDialog', { accept: true });
            }
        };
        await this.send('Page.enable');
        await this.send('Runtime.enable');
        await this.send('Network.enable');
    }

    send(method, params = {}) {
        return new Promise((resolve, reject) => {
            const id = ++this.nextId;
            this.pending.set(id, { resolve, reject });
            this.ws.send(JSON.stringify({ id, method, params }));
        });
    }

    // Evaluate an expression (or async IIFE) in the page and return its value
    async eval(expression) {
        const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
        if (r.exceptionDetails) {
            throw new Error(`In page: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}\n  while evaluating: ${expression.slice(0, 200)}`);
        }
        return r.result.value;
    }

    async waitFor(expression, timeoutMs = 5000) {
        const end = Date.now() + timeoutMs;
        while (Date.now() < end) {
            if (await this.eval(`!!(${expression})`)) return;
            await sleep(50);
        }
        throw new Error(`Timed out waiting for: ${expression}`);
    }

    async viewport(width, height) {
        await this.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    }

    async key(key, { shift = false } = {}) {
        const codes = { Tab: 9, Enter: 13, Escape: 27 };
        const base = { key, code: key, windowsVirtualKeyCode: codes[key], modifiers: shift ? 8 : 0 };
        await this.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
        await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
        await sleep(50);
    }

    async screenshot(name) {
        const { data } = await this.send('Page.captureScreenshot');
        mkdirSync(SHOT_DIR, { recursive: true });
        writeFileSync(join(SHOT_DIR, `${name.replace(/[^a-z0-9]+/gi, '_')}.png`), Buffer.from(data, 'base64'));
    }

    async stop() {
        try { this.ws?.close(); } catch { /* ignore */ }
        this.proc?.kill();
        await sleep(200);
        try { rmSync(this.profileDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
}

// ---------------------------------------------------------------------------
// Page helpers
// ---------------------------------------------------------------------------
const b = new Browser();

// Navigate to a fresh copy of the app. `keepStorage` keeps localStorage/IndexedDB
// (theme choice, remembered file) from the previous page, to test refreshes.
async function openApp({ width = 1400, height = 800, keepStorage = false, today = null } = {}) {
    await b.viewport(width, height);
    if (!keepStorage) {
        await b.send('Page.navigate', { url: PAGE_URL });
        await b.waitFor(`window.__ganttReady`);
        await b.eval(`(async () => {
            localStorage.clear();
            await new Promise(r => { const q = indexedDB.deleteDatabase('gantt-file-handles'); q.onsuccess = q.onerror = q.onblocked = () => r(); });
            const root = await navigator.storage.getDirectory();
            for await (const name of root.keys()) await root.removeEntry(name);
        })()`);
    }
    b.requests = [];
    b.consoleErrors = [];
    if (today) {
        // Pin "today" before the page script runs (used by the today line)
        const { identifier } = await b.send('Page.addScriptToEvaluateOnNewDocument', { source: `window.__ganttToday = ${JSON.stringify(today)};` });
        await b.send('Page.navigate', { url: PAGE_URL });
        await b.waitFor(`window.__ganttReady`);
        await b.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
    } else {
        await b.send('Page.navigate', { url: PAGE_URL });
        await b.waitFor(`window.__ganttReady`);
    }
}

// Load a plan object as if opened from a file, and dismiss the open dialog
async function loadPlan(plan, fileName = 'plan.json') {
    const ok = await b.eval(`applyLoadedJSONText(${JSON.stringify(JSON.stringify(plan))}, ${JSON.stringify(fileName)})`);
    assert.equal(ok, true, 'plan should load');
    await b.eval(`hideOpenPrompt(); hideAlert();`);
}

// Store a plan in the browser's private file system and remember its handle,
// exactly as opening a real file would (file pickers can't be automated).
async function rememberPlanFile(plan, name = 'remembered.json') {
    await b.eval(`(async () => {
        const root = await navigator.storage.getDirectory();
        const h = await root.getFileHandle(${JSON.stringify(name)}, { create: true });
        const w = await h.createWritable();
        await w.write(${JSON.stringify(JSON.stringify(plan, null, 2))});
        await w.close();
        await storeLastHandle(h);
    })()`);
}

const isVisible = (id) => b.eval(`(() => { const el = document.getElementById(${JSON.stringify(id)}); return !!el && !el.classList.contains('hidden') && el.getClientRects().length > 0; })()`);
const rowIds = () => b.eval(`[...document.querySelectorAll('#task-table-body tr[data-task-id]')].map(r => +r.dataset.taskId)`);
const text = (selector) => b.eval(`document.querySelector(${JSON.stringify(selector)})?.textContent.replace(/\\s+/g, ' ').trim()`);

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// Windows setups have shown the page decoded as Windows-1252 (e.g. "D1â€“D9"),
// so gantt.html is kept pure ASCII and must render correctly under any encoding.
test('gantt.html is pure ASCII and renders correctly even when read as Windows-1252', async () => {
    const source = readFileSync(join(ROOT, 'gantt.html'), 'utf8');
    const stray = [...source.matchAll(/[^\x00-\x7f]/g)].slice(0, 5)
        .map(m => `line ${source.slice(0, m.index).split('\n').length}: U+${m[0].codePointAt(0).toString(16).toUpperCase()}`);
    assert.deepEqual(stray, [], 'use \\uXXXX in scripts or &#x...; in markup instead');

    const dir = mkdtempSync(join(tmpdir(), 'gantt-cp1252-'));
    try {
        const copy = join(dir, 'gantt.html');
        writeFileSync(copy, source.replace('<meta charset="UTF-8">', '<meta charset="windows-1252">'));
        await b.viewport(1400, 800);
        await b.send('Page.navigate', { url: pathToFileURL(copy).href });
        await b.waitFor(`window.__ganttReady`);
        assert.equal(await b.eval('document.characterSet'), 'windows-1252');
        await loadPlan(FIXTURE);
        assert.equal(await windowOf(1), 'D1–D5');
        await b.eval(`setTimelineMode('calendar')`);
        assert.equal(await windowOf(1), 'Dec 7 – Dec 11');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('first load shows the open dialog and no tasks', async () => {
    await openApp();
    assert.equal(await isVisible('open-prompt'), true);
    assert.equal(await isVisible('open-prompt-cancel'), false, 'no "back" link on first load');
    assert.equal(await b.eval('tasks.length'), 0);
    assert.equal(await text('#project-name-display'), 'Untitled Plan');
});

test('page makes no network requests (works offline)', async () => {
    await openApp();
    await loadPlan(FIXTURE);
    await b.eval(`togglePresentationView(); togglePresentationView();`);
    const external = b.requests.filter((u) => !u.startsWith('file:') && !u.startsWith('data:'));
    assert.deepEqual(external, [], `unexpected requests: ${external.join(', ')}`);
});

test('critical path schedule and header figures', async () => {
    await openApp();
    await loadPlan(FIXTURE);
    assert.equal(await text('#stat-duration'), '12d');
    assert.equal(await text('#stat-ready'), '2');
    assert.equal(await text('#stat-critical'), '3 / 5');
    const sched = await b.eval(`JSON.stringify(calculateSchedule().tasks.map(t => [t.id, t.es, t.ef, t.slack, t.isCritical]))`);
    assert.deepEqual(JSON.parse(sched).sort((x, y) => x[0] - y[0]), [
        [1, 0, 5, 0, true], [2, 5, 8, 0, true], [3, 5, 7, 1, false], [4, 8, 12, 0, true], [5, 0, 1, 11, false],
    ]);
    assert.deepEqual(await rowIds(), [1, 5, 2, 3, 4], 'rows ordered by start, critical first');
});

test('calendar mode window labels skip weekends', async () => {
    await openApp();
    await loadPlan(FIXTURE);
    await b.eval(`setTimelineMode('calendar')`);
    // Delta: working days 8..11 from Mon Dec 7 => Thu Dec 17 .. Tue Dec 22
    assert.equal(await text('#task-table-body tr[data-task-id="4"] td:last-child'), 'Dec 17 – Dec 22');
});

test('weekend start date rolls forward to Monday', async () => {
    await openApp();
    await loadPlan({ ...FIXTURE, startDate: '2026-12-12' }); // Saturday
    await b.eval(`setTimelineMode('calendar')`);
    assert.equal(await text('#task-table-body tr[data-task-id="1"] td:last-child'), 'Dec 14 – Dec 18');
});

test('new plans and plans without a start date start today', async () => {
    await openApp({ today: '2027-03-10' });
    assert.equal(await b.eval(`document.getElementById('project-start-date').value`), '2027-03-10');
    await b.eval(`startEmptyPlan()`);
    assert.equal(await b.eval(`buildPlanPayload().startDate`), '2027-03-10');
    await loadPlan({ tasks: FIXTURE.tasks });
    assert.equal(await b.eval(`buildPlanPayload().startDate`), '2027-03-10');
    await loadPlan(FIXTURE);
    assert.equal(await b.eval(`buildPlanPayload().startDate`), '2026-12-07');
    await b.eval(`setTimelineMode('calendar')`);
    assert.equal(await b.eval(`document.getElementById('btn-mode-calendar').getAttribute('aria-pressed')`), 'true');
});

test('table and timeline rows share one height', async () => {
    await openApp();
    await loadPlan(FIXTURE);
    const h = await b.eval(`[ROW_HEIGHT, document.querySelector('#task-table-body tr').getBoundingClientRect().height, document.querySelector('#gantt-bars-container > div').getBoundingClientRect().height]`);
    assert.equal(h[0], 44);
    assert.equal(h[1], 44);
    assert.equal(h[2], 44);
});

test('legend footer spans the page and never covers the last rows', async () => {
    await openApp({ width: 1400, height: 650 });
    await loadPlan(BIG_PLAN);
    const footer = await b.eval(`(() => { const r = document.getElementById('legend-footer').getBoundingClientRect(); return [r.left, r.width, innerWidth]; })()`);
    assert.equal(footer[0], 0);
    assert.equal(footer[1], footer[2], 'footer is full width');
    const heights = await b.eval(`[document.getElementById('table-scroll-container').clientHeight, document.getElementById('gantt-scroll-container').clientHeight]`);
    assert.equal(heights[0], heights[1], 'both panes have the same visible height');
    await b.eval(`document.getElementById('table-scroll-container').scrollTop = 1e6`);
    await sleep(150);
    const last = await b.eval(`(() => {
        const footerTop = document.getElementById('legend-footer').getBoundingClientRect().top;
        const row = document.querySelector('#task-table-body tr:last-child').getBoundingClientRect();
        const bar = document.querySelector('#gantt-bars-container > div:last-child').getBoundingClientRect();
        return { rowBottom: row.bottom, barBottom: bar.bottom, footerTop, rowTop: row.top, barTop: bar.top };
    })()`);
    assert.ok(last.rowBottom <= last.footerTop, 'last table row is above the footer');
    assert.ok(last.barBottom <= last.footerTop, 'last timeline row is above the footer');
    assert.equal(Math.round(last.rowTop), Math.round(last.barTop), 'panes stay aligned at the bottom');
});

test('task names are shown as text, not HTML', async () => {
    await openApp();
    const evil = 'X <i>tag</i> & "q" \'s';
    await loadPlan({ ...FIXTURE, tasks: [{ id: 1, name: evil, prereqs: [], duration: 2 }] });
    assert.equal(await text('#task-table-body tr td:nth-child(2)'), evil);
    assert.equal(await b.eval(`document.querySelectorAll('#task-table-body i, #gantt-bars-container i').length`), 0);
    await b.eval(`openEditModal(1); toggleModalPicker('prereq', true);`);
    assert.equal(await b.eval(`document.querySelectorAll('#task-modal i').length`), 0);
});

test('loading drops invalid prerequisites and rejects duplicate IDs', async () => {
    await openApp();
    await loadPlan({ ...FIXTURE, tasks: [
        { id: 1, name: 'A', prereqs: [1, 99], duration: 1 },
        { id: 2, name: 'B', prereqs: [1, 42], duration: 1 },
    ] });
    assert.equal(await b.eval(`JSON.stringify(tasks.map(t => t.prereqs))`), '[[],[1]]');
    const ok = await b.eval(`applyLoadedJSONText(${JSON.stringify(JSON.stringify({ tasks: [{ id: 1, name: 'A' }, { id: 1, name: 'B' }] }))}, 'dup.json')`);
    assert.equal(ok, false);
    assert.match(await text('#alert-message'), /Duplicate task id #1/);
});

test('messages survive re-renders; a file with a loop is rejected with a message', async () => {
    await openApp();
    const ok = await b.eval(`applyLoadedJSONText(${JSON.stringify(JSON.stringify({ ...FIXTURE, tasks: [...FIXTURE.tasks, { id: 6, name: 'F', prereqs: [99], duration: 1 }] }))}, 'x.json')`);
    assert.equal(ok, true);
    await b.eval(`hideOpenPrompt()`);
    assert.match(await text('#alert-message'), /Removed 1 invalid prerequisite/);
    await b.eval(`toggleTeamInline(1); setTimelineMode('calendar'); setTimelineMode('relative');`);
    assert.equal(await isVisible('alert-banner'), true, 'the load message is not wiped by re-renders');
    const loop = { tasks: [{ id: 1, name: 'A', prereqs: [2] }, { id: 2, name: 'B', prereqs: [1] }] };
    assert.equal(await b.eval(`applyLoadedJSONText(${JSON.stringify(JSON.stringify(loop))}, 'loop.json')`), false);
    assert.match(await text('#alert-message'), /Could not load "loop\.json": Circular dependency/);
    assert.equal(await b.eval('tasks.length'), 6, 'previous plan kept');
});

test('prerequisite pickers hide choices that would create a loop', async () => {
    await openApp();
    await loadPlan(FIXTURE);
    const blocked = await b.eval(`[...getBlockedPrereqIds(1)].sort()`);
    assert.deepEqual(blocked, [1, 2, 3, 4], 'A cannot depend on itself or anything downstream');
});

test('delete asks for confirmation first', async () => {
    await openApp();
    await loadPlan(FIXTURE);
    await b.eval(`openEditModal(1)`);
    await b.eval(`document.getElementById('btn-delete-task').click()`);
    assert.equal(await isVisible('delete-confirm-group'), true);
    assert.match(await text('#delete-confirm-text'), /2 task\(s\) depend on it/);
    assert.equal(await b.eval('tasks.length'), 5, 'nothing deleted yet');
    await b.eval(`deleteCurrentTask()`);
    assert.equal(await b.eval('tasks.length'), 4);
    assert.equal(await b.eval(`tasks.some(t => t.prereqs.includes(1))`), false, 'references removed');
});

test('deleting a task passes its prerequisites on to the tasks that depended on it', async () => {
    await openApp();
    await loadPlan(FIXTURE); // D(4) <- B(2), C(3); B and C <- A(1)
    const prereqsOf = (id) => b.eval(`tasks.find(t => t.id === ${id}).prereqs`);
    await b.eval(`openEditModal(2); document.getElementById('btn-delete-task').click()`);
    assert.match(await text('#delete-confirm-text'), /1 task\(s\) depend on it and will inherit its prerequisites/);
    await b.eval(`deleteCurrentTask()`);
    assert.deepEqual(await prereqsOf(4), [3, 1], 'D keeps C and gains A');
    assert.match(await text('#alert-message'), /#4 now also depends on #1/);
    await b.eval(`openEditModal(3); deleteCurrentTask();`);
    assert.deepEqual(await prereqsOf(4), [1], 'A is not added twice');
    assert.match(await text('#alert-message'), /^Deleted #3 "Charlie"\.$/);
    await b.eval(`undo()`);
    assert.deepEqual(await prereqsOf(4), [3, 1], 'undo restores the earlier wiring');
    await b.eval(`openEditModal(1); deleteCurrentTask();`);
    assert.deepEqual(await prereqsOf(3), [], 'a task with no prerequisites passes on none');
});

test('remembered file reopens on refresh without the dialog', async () => {
    await openApp();
    await rememberPlanFile(FIXTURE, 'fixture.json');
    await openApp({ keepStorage: true });
    assert.equal(await isVisible('open-prompt'), false);
    assert.equal(await b.eval('tasks.length'), 5);
    assert.match(await text('#file-sync-badge'), /fixture\.json/);
});

test('close plan saves pending edits and offers a way back', async () => {
    await openApp();
    await rememberPlanFile(FIXTURE, 'fixture.json');
    await openApp({ keepStorage: true });
    await b.eval(`updateDurationInline(5, 9)`);
    await b.eval(`closePlan()`);
    assert.equal(await isVisible('open-prompt'), true);
    assert.equal(await isVisible('open-prompt-cancel'), true);
    const saved = await b.eval(`(async () => { const root = await navigator.storage.getDirectory(); const f = await (await root.getFileHandle('fixture.json')).getFile(); return JSON.parse(await f.text()).tasks.find(t => t.id === 5).duration; })()`);
    assert.equal(saved, 9);
    await b.eval(`hideOpenPrompt()`);
    assert.equal(await b.eval('tasks.length'), 5, 'back to the same plan');
});

test('plan name can be renamed and is saved', async () => {
    await openApp();
    await loadPlan(FIXTURE);
    assert.equal(await text('#project-name-display'), 'Fixture Plan');
    await b.eval(`startProjectNameEdit(); document.getElementById('project-name-input').value = 'Renamed';`);
    await b.key('Enter');
    assert.equal(await b.eval('buildPlanPayload().projectName'), 'Renamed');
    assert.equal(await b.eval('hasUnsavedChanges'), true);
});

test('dark mode toggles and persists across reloads', async () => {
    await openApp();
    assert.equal(await b.eval(`document.documentElement.classList.contains('dark')`), false);
    await b.eval(`toggleTheme()`);
    await openApp({ keepStorage: true });
    assert.equal(await b.eval(`document.documentElement.classList.contains('dark')`), true);
    assert.equal(await b.eval(`getComputedStyle(document.body).backgroundColor`), 'rgb(15, 23, 42)');
});

test('task modal fits a short window', async () => {
    await openApp({ width: 1400, height: 600 });
    await loadPlan(FIXTURE);
    await b.eval(`openEditModal(4); toggleModalPicker('prereq', true);`);
    const r = await b.eval(`(() => { const t = document.getElementById('modal-title').getBoundingClientRect(); const s = document.querySelector('#task-form button[type=submit]').getBoundingClientRect(); return [t.top, s.bottom, innerHeight]; })()`);
    assert.ok(r[0] >= 0, 'title visible');
    assert.ok(r[1] <= r[2], 'save button visible');
});

test('presentation chart uses real months and Monday weeks', async () => {
    await openApp();
    await loadPlan(FIXTURE);
    await b.eval(`togglePresentationView()`);
    const months = await b.eval(`[...document.querySelectorAll('#presentation-gantt-svg text[y="29"]')].map(t => t.textContent)`);
    assert.deepEqual(months, ['December', 'January']);
    const weeks = await b.eval(`[...document.querySelectorAll('#presentation-gantt-svg text[y="53"]')].map(t => t.lastChild.textContent)`);
    assert.deepEqual(weeks.slice(0, 4), ['7', '14', '21', '28']);
    assert.equal(await isVisible('legend-footer'), false, 'legend hidden in presentation view');
});

// --- #9: editing in the table keeps your place -----------------------------
const activeKey = () => b.eval(`document.activeElement?.dataset?.focusKey || document.activeElement?.id || document.activeElement?.tagName`);
const focusKey = (key) => b.eval(`focusTableControl(${JSON.stringify(key)})`);
const setValue = (key, v) => b.eval(`document.querySelector('[data-focus-key="${key}"]').value = ${JSON.stringify(String(v))}`);

test('Tab after a duration edit moves to the next field and keeps the scroll position', async () => {
    await openApp({ width: 1400, height: 650 });
    await loadPlan(BIG_PLAN);
    await b.eval(`document.getElementById('table-scroll-container').scrollTop = 300`);
    await sleep(100);
    await focusKey('dur-12');
    const before = await b.eval(`document.getElementById('table-scroll-container').scrollTop`);
    await setValue('dur-12', 3);
    await b.key('Tab');
    assert.equal(await b.eval(`tasks.find(t => t.id === 12).duration`), 3, 'value committed');
    assert.equal(await activeKey(), 'name-13', 'focus moved to the next row');
    const after = await b.eval(`document.getElementById('table-scroll-container').scrollTop`);
    assert.ok(Math.abs(after - before) <= 44, `scroll kept (before ${before}, after ${after})`);
});

test('Tab follows the pre-edit row order even when rows re-sort', async () => {
    await openApp();
    await loadPlan(FIXTURE);
    assert.deepEqual(await rowIds(), [1, 5, 2, 3, 4]);
    await focusKey('dur-5');
    await setValue('dur-5', 20); // Echo becomes the longest task and moves up
    await b.key('Tab');
    assert.deepEqual(await rowIds(), [5, 1, 2, 3, 4], 'rows re-sorted');
    assert.equal(await activeKey(), 'name-2', 'focus went to what followed Echo before the edit');
});

test('Enter commits and stays; Shift+Tab goes back; Escape reverts', async () => {
    await openApp();
    await loadPlan(FIXTURE);
    await focusKey('dur-3');
    await setValue('dur-3', 4);
    await b.key('Enter');
    assert.equal(await b.eval(`tasks.find(t => t.id === 3).duration`), 4);
    assert.equal(await activeKey(), 'dur-3');
    await b.key('Tab', { shift: true });
    assert.equal(await activeKey(), 'prereq-3');
    await focusKey('dur-3');
    await setValue('dur-3', 9);
    await b.key('Escape');
    assert.equal(await b.eval(`document.querySelector('[data-focus-key="dur-3"]').value`), '4', 'reverted');
    assert.equal(await b.eval(`tasks.find(t => t.id === 3).duration`), 4, 'not committed');
});

test('team toggle keeps focus on the toggled badge', async () => {
    await openApp();
    await loadPlan(FIXTURE);
    await b.eval(`(() => { const el = document.querySelector('[data-focus-key="team-3"]'); el.focus(); el.click(); })()`);
    assert.equal(await b.eval(`tasks.find(t => t.id === 3).team`), 'external');
    assert.equal(await activeKey(), 'team-3');
});

// --- #10: Escape closes things ------------------------------------------------
test('Escape closes the modal dropdown, then the modal, and focus returns to the row', async () => {
    await openApp();
    await loadPlan(FIXTURE);
    await focusKey('name-2');
    await b.key('Enter'); // keyboard-open the edit modal
    assert.equal(await b.eval('isTaskModalOpen()'), true);
    await b.eval(`toggleModalPicker('prereq', true)`);
    await b.key('Escape');
    assert.equal(await isVisible('modal-prereq-menu'), false, 'dropdown closed first');
    assert.equal(await b.eval('isTaskModalOpen()'), true, 'modal still open');
    await b.key('Escape');
    assert.equal(await b.eval('isTaskModalOpen()'), false, 'modal closed');
    await sleep(50);
    assert.equal(await activeKey(), 'name-2', 'focus back on the row');
});

test('Escape closes the prerequisite popover and the presentation view', async () => {
    await openApp();
    await loadPlan(FIXTURE);
    await b.eval(`document.querySelector('[data-focus-key="prereq-4"]').click()`);
    assert.equal(await isVisible('inline-prereq-popover'), true);
    await b.key('Escape');
    assert.equal(await isVisible('inline-prereq-popover'), false);
    assert.equal(await activeKey(), 'prereq-4');
    await b.eval(`togglePresentationView()`);
    await b.key('Escape');
    assert.equal(await b.eval('isPresentationMode'), false);
    assert.equal(await isVisible('workspace-view'), true);
});

test('Escape only dismisses the open dialog when there is a plan to go back to', async () => {
    await openApp();
    await b.key('Escape');
    assert.equal(await isVisible('open-prompt'), true, 'first-load dialog stays');
    await loadPlan(FIXTURE);
    await b.eval(`closePlan()`);
    await b.key('Escape');
    assert.equal(await isVisible('open-prompt'), false, 'back to the current plan');
    assert.equal(await b.eval('tasks.length'), 5);
});

// --- Prerequisite pickers ------------------------------------------------------
const listedIds = (listId) => b.eval(`[...document.querySelectorAll('#${listId} label')].map(l => +l.querySelector('span').textContent.slice(1))`);
const pillIds = (containerId) => b.eval(`[...document.querySelectorAll('#${containerId} > span.inline-flex')].map(p => +p.textContent.trim().match(/^#(\\d+)/)[1])`);
const clickOption = (listId, id) => b.eval(`[...document.querySelectorAll('#${listId} label')].find(l => l.querySelector('span').textContent === '#${id}').querySelector('input').click()`);

test('modal pickers: listing, pills, mutual exclusion, search, remove, save', async () => {
    await openApp();
    await loadPlan(FIXTURE);
    await b.eval(`openEditModal(4)`); // Delta <- 2, 3
    assert.deepEqual(await pillIds('modal-prereq-pills'), [2, 3]);
    assert.equal(await text('#modal-prereq-count'), '2 selected');
    await b.eval(`toggleModalPicker('prereq', true)`);
    assert.deepEqual(await listedIds('modal-prereq-list'), [1, 2, 3, 5], 'Delta itself is not offered');
    await clickOption('modal-prereq-list', 1);
    assert.deepEqual(await pillIds('modal-prereq-pills'), [1, 2, 3]);
    await b.eval(`toggleModalPicker('prereqTo', true)`);
    assert.equal(await isVisible('modal-prereq-menu'), false, 'opening one picker closes the other');
    assert.deepEqual(await listedIds('modal-prereq-to-list'), [5], 'ancestors and self are not offered');
    await clickOption('modal-prereq-to-list', 5);
    assert.deepEqual(await pillIds('modal-prereq-to-pills'), [5]);
    await b.eval(`toggleModalPicker('prereq', true); const s = document.getElementById('modal-prereq-search'); s.value = 'cha'; s.dispatchEvent(new Event('input'));`);
    assert.deepEqual(await listedIds('modal-prereq-list'), [3], 'search filters by name');
    await b.eval(`[...document.querySelectorAll('#modal-prereq-pills > span.inline-flex')].find(p => p.textContent.includes('#2')).querySelector('span[onclick]').click()`);
    assert.deepEqual(await pillIds('modal-prereq-pills'), [1, 3]);
    await b.eval(`document.querySelector('#task-form button[type=submit]').click()`);
    assert.deepEqual(await b.eval(`tasks.find(t => t.id === 4).prereqs`), [1, 3]);
    assert.deepEqual(await b.eval(`tasks.find(t => t.id === 5).prereqs`), [4]);
});

test('choosing a task in one modal picker removes it from the other', async () => {
    await openApp();
    await loadPlan(FIXTURE);
    await b.eval(`openEditModal(5); toggleModalPicker('prereq', true)`); // Echo: unconnected
    await clickOption('modal-prereq-list', 3);
    await b.eval(`toggleModalPicker('prereqTo', true)`);
    await clickOption('modal-prereq-to-list', 4);
    assert.deepEqual(await pillIds('modal-prereq-pills'), [3]);
    assert.deepEqual(await pillIds('modal-prereq-to-pills'), [4]);
    await b.eval(`clearModalPicks('prereq')`);
    assert.equal(await text('#modal-prereq-count'), '0 selected');
});

test('inline prerequisite popover edits the task directly', async () => {
    await openApp();
    await loadPlan(FIXTURE);
    await b.eval(`document.querySelector('[data-focus-key="prereq-3"]').click()`);
    assert.deepEqual(await listedIds('inline-prereq-list'), [1, 2, 5], 'Charlie and its dependent Delta are not offered');
    await clickOption('inline-prereq-list', 5);
    assert.deepEqual(await b.eval(`tasks.find(t => t.id === 3).prereqs`), [1, 5]);
    assert.equal(await text('#inline-popover-count'), '2 selected');
    assert.equal(await b.eval('hasUnsavedChanges'), true);
    await b.eval(`clearInlinePrereqs()`);
    assert.deepEqual(await b.eval(`tasks.find(t => t.id === 3).prereqs`), []);
});

// --- #1: holidays ---------------------------------------------------------------
const windowOf = (id) => text(`#task-table-body tr[data-task-id="${id}"] td:last-child`);

test('holidays added in the popover are skipped like weekends', async () => {
    await openApp();
    await loadPlan(FIXTURE);
    await b.eval(`setTimelineMode('calendar')`);
    assert.equal(await windowOf(4), 'Dec 17 – Dec 22');
    await b.eval(`document.getElementById('btn-holidays').click()`);
    assert.equal(await isVisible('holiday-popover'), true);
    await b.eval(`document.getElementById('holiday-new-date').value = '2026-12-18'`);
    await b.eval(`document.querySelector('#holiday-popover button.bg-indigo-600').click()`);
    assert.equal(await text('#holiday-count'), '(1)');
    assert.equal(await windowOf(4), 'Dec 17 – Dec 23', 'Delta pushed out by one day');
    assert.equal(await windowOf(2), 'Dec 14 – Dec 16', 'tasks before the holiday unchanged');
    assert.deepEqual(await b.eval(`buildPlanPayload().holidays`), ['2026-12-18']);
    assert.equal(await b.eval('hasUnsavedChanges'), true);
    const marked = await b.eval(`[...document.querySelectorAll('#gantt-timeline-header > div')].filter(c => c.title.startsWith('After holiday')).map(c => c.title)`);
    assert.deepEqual(marked, ['After holiday: Dec 18']);
    await b.eval(`removeHoliday('2026-12-18')`);
    assert.equal(await windowOf(4), 'Dec 17 – Dec 22');
    await b.key('Escape');
    assert.equal(await isVisible('holiday-popover'), false);
});

test('US federal holidays use observed dates', async () => {
    await openApp();
    assert.deepEqual(await b.eval(`usFederalHolidays(2026)`), [
        '2026-01-01', '2026-01-19', '2026-02-16', '2026-05-25', '2026-06-19', '2026-07-03',
        '2026-09-07', '2026-10-12', '2026-11-11', '2026-11-26', '2026-12-25',
    ]);
    const y2027 = await b.eval(`usFederalHolidays(2027)`);
    assert.ok(y2027.includes('2027-12-24'), 'Christmas 2027 (Saturday) observed Friday');
    assert.ok(y2027.includes('2027-07-05'), 'July 4 2027 (Sunday) observed Monday');
    await loadPlan(FIXTURE);
    await b.eval(`addUSFederalHolidays()`);
    assert.equal(await b.eval('holidays.size'), 22);
});

test('holidays are loaded from the plan file and invalid dates ignored', async () => {
    await openApp();
    await loadPlan({ ...FIXTURE, holidays: ['2026-12-25', 'not-a-date', '2026-02-30'] });
    assert.deepEqual(await b.eval('[...holidays]'), ['2026-12-25']);
    await b.eval(`startEmptyPlan()`);
    assert.equal(await b.eval('holidays.size'), 0, 'a new plan starts with no holidays');
});

// --- #4: today line ---------------------------------------------------------------
test('today line marks today in calendar view only', async () => {
    await openApp({ today: '2026-12-16' }); // Wednesday, working day index 7
    await loadPlan(FIXTURE);
    assert.equal(await b.eval(`!!document.getElementById('today-line')`), false, 'not shown in Project Days');
    await b.eval(`setTimelineMode('calendar')`);
    assert.equal(await b.eval(`document.getElementById('today-line').style.left`), `${7 * 34 + 17 - 1}px`);
    assert.equal(await b.eval(`document.querySelectorAll('#gantt-timeline-header > div')[7].title`), 'Today');
    await b.eval(`togglePresentationView()`);
    assert.equal(await b.eval(`[...document.querySelectorAll('#presentation-gantt-svg text')].some(t => t.textContent === 'TODAY')`), true);
});

test('today line on a weekend sits at the next working day; hidden outside the plan', async () => {
    await openApp({ today: '2026-12-12' }); // Saturday
    await loadPlan(FIXTURE);
    await b.eval(`setTimelineMode('calendar')`);
    assert.equal(await b.eval(`document.getElementById('today-line').style.left`), `${5 * 34 - 1}px`, 'left edge of Mon Dec 14');
    await openApp({ today: '2026-11-01' });
    await loadPlan(FIXTURE);
    await b.eval(`setTimelineMode('calendar')`);
    assert.equal(await b.eval(`!!document.getElementById('today-line')`), false);
});

// --- #5: workstream field -----------------------------------------------------------
const presentationGroups = () => b.eval(`(() => { togglePresentationView(); const names = [...document.querySelectorAll('#presentation-gantt-svg text[font-size="14.5"]')].map(t => t.textContent); togglePresentationView(); return names; })()`);

test('workstream set in the modal groups the presentation chart and is saved', async () => {
    await openApp();
    await loadPlan(FIXTURE);
    assert.deepEqual(await presentationGroups(), ['General'], 'ungrouped tasks fall under General');
    await b.eval(`openEditModal(1)`);
    assert.match(await text('#modal-workstream-hint'), /grouped under "General"/);
    await b.eval(`document.getElementById('modal-task-workstream').value = 'Platform'; document.querySelector('#task-form button[type=submit]').click();`);
    assert.equal(await b.eval(`tasks.find(t => t.id === 1).workstream`), 'Platform');
    assert.deepEqual((await presentationGroups()).sort(), ['General', 'Platform']);
    const saved = await b.eval(`buildPlanPayload().tasks.map(t => t.workstream ?? null)`);
    assert.deepEqual(saved, ['Platform', null, null, null, null], 'only set workstreams are saved');
    await b.eval(`openEditModal(1)`);
    assert.equal(await b.eval(`[...document.querySelectorAll('#workstream-options option')].map(o => o.value).join('|')`), 'General|Platform');
    await b.eval(`document.getElementById('modal-task-workstream').value = ''; document.querySelector('#task-form button[type=submit]').click();`);
    assert.equal(await b.eval(`'workstream' in tasks.find(t => t.id === 1)`), false, 'clearing it returns to automatic');
});

test('workstream loads from the file; presentation title is the plan name', async () => {
    await openApp();
    await loadPlan({ ...FIXTURE, projectName: 'Lab Rollout', tasks: FIXTURE.tasks.map(t => ({ ...t, workstream: t.id <= 2 ? 'Phase One' : undefined })) });
    assert.deepEqual((await presentationGroups()).sort(), ['General', 'Phase One']);
    await b.eval(`togglePresentationView()`);
    assert.equal(await b.eval(`document.querySelector('#presentation-gantt-svg text[x="24"]').firstChild.textContent`), 'LAB ROLLOUT');
});

// --- #3: "not before" dates -------------------------------------------------------
const scheduleOf = async () => Object.fromEntries(JSON.parse(await b.eval(
    `JSON.stringify(calculateSchedule().tasks.map(t => [t.id, [t.es, t.ef, t.slack, t.isCritical]]))`)));

test('a not-before date holds a task and re-computes slack and the critical path', async () => {
    await openApp();
    // Charlie (#3) can't start before Mon Dec 21 = working day 10 from Mon Dec 7
    await loadPlan({ ...FIXTURE, tasks: FIXTURE.tasks.map(t => t.id === 3 ? { ...t, notBefore: '2026-12-21' } : t) });
    const s = await scheduleOf();
    assert.deepEqual(s[3], [10, 12, 0, true], 'Charlie held to day 10');
    assert.deepEqual(s[4], [12, 16, 0, true], 'Delta waits for Charlie');
    assert.deepEqual(s[2], [5, 8, 4, false], 'Bravo now has slack');
    assert.deepEqual(s[1], [0, 5, 4, false], 'Alpha now has slack');
    assert.equal(await text('#stat-duration'), '16d');
    assert.equal(await text('#stat-critical'), '2 / 5');
    assert.equal(await b.eval(`!!document.querySelector('#task-table-body tr[data-task-id="3"] td:last-child span[title="Not before Dec 21"]')`), true, 'clock icon in the Window cell');
});

test('not-before on a weekend rolls to the next working day; before the start it has no effect', async () => {
    await openApp();
    await loadPlan({ ...FIXTURE, tasks: FIXTURE.tasks.map(t => t.id === 3 ? { ...t, notBefore: '2026-12-19' } : t) }); // Saturday
    assert.deepEqual((await scheduleOf())[3].slice(0, 2), [10, 12]);
    await loadPlan({ ...FIXTURE, tasks: FIXTURE.tasks.map(t => t.id === 1 ? { ...t, notBefore: '2026-11-02' } : t) });
    assert.deepEqual((await scheduleOf())[1].slice(0, 2), [0, 5]);
    assert.equal(await text('#stat-duration'), '12d');
});

test('not-before is set in the modal and saved to the file', async () => {
    await openApp();
    await loadPlan(FIXTURE);
    await b.eval(`openEditModal(5); document.getElementById('modal-task-not-before').value = '2026-12-14'; document.querySelector('#task-form button[type=submit]').click();`);
    assert.deepEqual((await scheduleOf())[5].slice(0, 2), [5, 6], 'Echo starts Mon Dec 14');
    assert.equal(await b.eval(`buildPlanPayload().tasks.find(t => t.id === 5).notBefore`), '2026-12-14');
    await b.eval(`openEditModal(5)`);
    assert.equal(await b.eval(`document.getElementById('modal-task-not-before').value`), '2026-12-14');
    await b.eval(`document.getElementById('modal-task-not-before').value = ''; document.querySelector('#task-form button[type=submit]').click();`);
    assert.equal(await b.eval(`'notBefore' in buildPlanPayload().tasks.find(t => t.id === 5)`), false);
    await loadPlan({ ...FIXTURE, tasks: [{ id: 1, name: 'A', prereqs: [], duration: 1, notBefore: 'soon' }] });
    assert.equal(await b.eval(`'notBefore' in tasks[0]`), false, 'invalid dates are dropped on load');
});

// --- #6: undo / redo --------------------------------------------------------------
const durationOf = (id) => b.eval(`tasks.find(t => t.id === ${id}).duration`);

test('undo and redo step through edits; a new edit clears redo', async () => {
    await openApp();
    await loadPlan(FIXTURE);
    assert.equal(await b.eval(`document.getElementById('btn-undo').disabled`), true, 'nothing to undo after load');
    await b.eval(`updateDurationInline(1, 7)`);
    await b.eval(`toggleTeamInline(1)`);
    await b.eval(`startProjectNameEdit(); document.getElementById('project-name-input').value = 'Changed'; commitProjectNameEdit();`);
    await b.eval(`undo()`);
    assert.equal(await text('#project-name-display'), 'Fixture Plan');
    await b.eval(`undo()`);
    assert.equal(await b.eval(`tasks.find(t => t.id === 1).team`), 'internal');
    await b.eval(`undo()`);
    assert.equal(await durationOf(1), 5);
    assert.equal(await text('#stat-duration'), '12d', 'schedule recalculated');
    assert.equal(await b.eval(`document.getElementById('btn-undo').disabled`), true);
    await b.eval(`redo()`);
    assert.equal(await durationOf(1), 7);
    assert.equal(await b.eval('hasUnsavedChanges'), true, 'undo/redo are saved like any edit');
    await b.eval(`updateDurationInline(2, 9)`);
    assert.equal(await b.eval(`document.getElementById('btn-redo').disabled`), true, 'new edit clears redo');
});

test('undo covers deletes, holidays and the start date', async () => {
    await openApp();
    await loadPlan(FIXTURE);
    await b.eval(`openEditModal(1); deleteCurrentTask();`);
    assert.equal(await b.eval('tasks.length'), 4);
    await b.eval(`undo()`);
    assert.equal(await b.eval('tasks.length'), 5);
    assert.deepEqual(await b.eval(`tasks.find(t => t.id === 2).prereqs`), [1], 'references restored too');
    await b.eval(`document.getElementById('holiday-new-date').value = '2026-12-25'; addHolidayFromInput();`);
    await b.eval(`const i = document.getElementById('project-start-date'); i.value = '2026-12-14'; i.dispatchEvent(new Event('change'));`);
    await b.eval(`undo()`);
    assert.equal(await b.eval(`getStartDateStr()`), '2026-12-07');
    await b.eval(`undo()`);
    assert.equal(await b.eval('holidays.size'), 0);
});

test('Ctrl+Z / Ctrl+Shift+Z work outside text fields; text fields keep native undo', async () => {
    await openApp();
    await loadPlan(FIXTURE);
    await b.eval(`updateDurationInline(1, 8)`);
    await b.eval(`document.activeElement.blur()`);
    await b.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: 2 });
    await b.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: 2 });
    assert.equal(await durationOf(1), 5, 'Ctrl+Z undid');
    await b.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: 2 | 8 });
    await b.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: 2 | 8 });
    assert.equal(await durationOf(1), 8, 'Ctrl+Shift+Z redid');
    await b.eval(`openAddModal()`); // focus is in the task name field
    await b.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: 2 });
    assert.equal(await durationOf(1), 8, 'not undone while typing in a field');
});

test('loading another plan resets the history', async () => {
    await openApp();
    await loadPlan(FIXTURE);
    await b.eval(`updateDurationInline(1, 8)`);
    await loadPlan(BIG_PLAN);
    assert.equal(await b.eval(`document.getElementById('btn-undo').disabled`), true);
    await b.eval(`undo()`);
    assert.equal(await b.eval('tasks.length'), 20, 'undo does not bring back the old plan');
});

// --- #7: hover highlights, direct or full chain ----------------------------------
const hoverState = (id) => b.eval(`(() => {
    highlightTaskConnections(${id});
    const ids = (cls) => [...document.querySelectorAll('#task-table-body tr')]
        .filter(tr => tr.classList.contains(cls)).map(tr => +tr.dataset.taskId).sort((a, b) => a - b);
    const arrows = [...document.querySelectorAll('#gantt-arrows-svg path[data-from]')]
        .filter(p => p.getAttribute('stroke-opacity') === '1')
        .map(p => p.dataset.from + '>' + p.dataset.to).sort();
    const r = { up: ids('bg-rose-100/75'), down: ids('bg-emerald-100/75'), faded: ids('opacity-35'), arrows };
    clearTaskHighlights();
    return r;
})()`);

test('hover highlights direct links by default and the whole chain with Full Chain on', async () => {
    await openApp();
    await loadPlan(FIXTURE);
    assert.equal(await b.eval(`document.getElementById('toggle-full-chain').checked`), false);
    // Delta (#4) needs Bravo and Charlie, which both need Alpha
    assert.deepEqual(await hoverState(4), { up: [2, 3], down: [], faded: [1, 5], arrows: ['2>4', '3>4'] });
    assert.deepEqual(await hoverState(1), { up: [], down: [2, 3], faded: [4, 5], arrows: ['1>2', '1>3'] });

    await b.eval(`document.getElementById('toggle-full-chain').click()`);
    assert.deepEqual(await hoverState(4), { up: [1, 2, 3], down: [], faded: [5], arrows: ['1>2', '1>3', '2>4', '3>4'] });
    assert.deepEqual(await hoverState(1), { up: [], down: [2, 3, 4], faded: [5], arrows: ['1>2', '1>3', '2>4', '3>4'] });
    assert.deepEqual(await hoverState(2), { up: [1], down: [4], faded: [3, 5], arrows: ['1>2', '2>4'] }, 'side branch 1>3 not lit');
    assert.equal(await text('#legend-hover-prereq'), 'Hover: Upstream chain');
});

test('the Full Chain setting is remembered across reloads', async () => {
    await openApp();
    await loadPlan(FIXTURE);
    await b.eval(`document.getElementById('toggle-full-chain').click()`);
    await openApp({ keepStorage: true });
    assert.equal(await b.eval(`document.getElementById('toggle-full-chain').checked`), true);
    await b.eval(`document.getElementById('toggle-full-chain').click()`);
    await openApp({ keepStorage: true });
    assert.equal(await b.eval(`document.getElementById('toggle-full-chain').checked`), false);
});

// --- #11: filter / search ---------------------------------------------------------
const FILTER_PLAN = {
    ...FIXTURE,
    tasks: FIXTURE.tasks.map(t => ({
        ...t,
        team: [1, 4].includes(t.id) ? 'external' : 'internal',
        ...(t.id <= 2 ? { workstream: 'Network' } : t.id === 3 ? { workstream: 'Identity' } : {}),
    })),
};
const setFilter = (id, value) => b.eval(`(() => { const el = document.getElementById('${id}'); el.value = ${JSON.stringify(value)};
    el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input')); })()`);
const barIds = () => b.eval(`[...document.querySelectorAll('#gantt-bars-container > div[data-task-id]')].map(d => +d.dataset.taskId)`);

test('search matches names, #IDs and workstreams; filters combine; stats cover the whole plan', async () => {
    await openApp();
    await loadPlan(FILTER_PLAN);
    assert.equal(await isVisible('filter-status'), false, 'no count while unfiltered');
    await setFilter('filter-search', 'ha');           // AlpHA, CHArlie
    assert.deepEqual(await rowIds(), [1, 3]);
    assert.deepEqual(await barIds(), [1, 3], 'chart follows the table');
    assert.equal(await text('#filter-count'), '2 of 5');
    assert.equal(await isVisible('filter-status'), true);
    assert.equal(await text('#stat-duration'), '12d', 'stats unchanged');
    await setFilter('filter-search', '#4');
    assert.deepEqual(await rowIds(), [4]);
    await setFilter('filter-search', 'network');
    assert.deepEqual(await rowIds(), [1, 2]);
    await setFilter('filter-team', 'external');
    assert.deepEqual(await rowIds(), [1], 'search AND team');
    await setFilter('filter-search', '');
    await setFilter('filter-workstream', 'Identity');
    assert.deepEqual(await rowIds(), [], 'Identity task is internal');
    assert.equal(await b.eval(`document.querySelector('#task-table-body').textContent.includes('No tasks match')`), true);
    await b.eval(`document.querySelector('#task-table-body button').click()`);
    assert.deepEqual((await rowIds()).sort(), [1, 2, 3, 4, 5], 'Clear filters restores everything');
    assert.equal(await b.eval(`document.getElementById('filter-team').value`), '');
});

test('workstream list follows the plan; filters are not saved and reset on load', async () => {
    await openApp();
    await loadPlan(FILTER_PLAN);
    const options = await b.eval(`[...document.querySelectorAll('#filter-workstream option')].map(o => o.value)`);
    assert.ok(options.includes('Network') && options.includes('Identity') && options[0] === '');
    await setFilter('filter-workstream', 'Network');
    await setFilter('filter-search', 'alpha');
    assert.equal(await b.eval(`JSON.stringify(buildPlanPayload()).includes('filter')`), false);
    await loadPlan(BIG_PLAN);
    assert.equal(await b.eval(`document.getElementById('filter-search').value + document.getElementById('filter-workstream').value`), '');
    assert.equal((await rowIds()).length, 20);
});

test('"/" focuses search, Escape clears it; a new task hidden by a filter is reported', async () => {
    await openApp();
    await loadPlan(FILTER_PLAN);
    await b.eval(`document.activeElement.blur()`);
    await b.key('/');
    assert.equal(await b.eval(`document.activeElement.id`), 'filter-search');
    await b.send('Input.insertText', { text: 'echo' });
    assert.deepEqual(await rowIds(), [5]);
    await b.key('Escape');
    assert.equal(await b.eval(`document.getElementById('filter-search').value`), '');
    assert.equal((await rowIds()).length, 5);
    await setFilter('filter-team', 'external');
    await b.eval(`openAddModal(); document.getElementById('modal-task-name').value = 'Foxtrot';
        document.querySelector('#task-form button[type=submit]').click();`);
    await b.waitFor(`document.getElementById('alert-message').textContent.includes('hidden by the current filters')`);
});

// --- Resizable split between the task list and the timeline -----------------------
const paneWidths = () => b.eval(`(() => {
    const w = id => Math.round(document.getElementById(id).getBoundingClientRect().width);
    const s = document.getElementById('pane-splitter').getBoundingClientRect();
    return { left: w('left-pane'), right: w('right-pane'), splitterX: Math.round(s.left + s.width / 2), splitterY: Math.round(s.top + s.height / 2) };
})()`);
const mouse = (type, x, y, extra = {}) => b.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...extra });
async function dragSplitterTo(x) {
    const { splitterX, splitterY } = await paneWidths();
    await mouse('mousePressed', splitterX, splitterY);
    await mouse('mouseMoved', Math.round((splitterX + x) / 2), splitterY);
    await mouse('mouseMoved', x, splitterY);
    await mouse('mouseReleased', x, splitterY);
}

test('dragging the divider resizes the panes, is clamped, and is remembered', async () => {
    await openApp({ width: 1400 });
    await loadPlan(FIXTURE);
    const before = await paneWidths();
    await dragSplitterTo(900);
    const wide = await paneWidths();
    assert.ok(Math.abs(wide.left - 897) <= 4, `left pane follows the pointer (${wide.left})`);
    assert.ok(wide.right < before.right, 'timeline got narrower');
    await dragSplitterTo(20);
    assert.equal((await paneWidths()).left, 260, 'task list has a minimum width');
    await dragSplitterTo(1390);
    const narrow = await paneWidths();
    assert.ok(narrow.right >= 319, `timeline has a minimum width (${JSON.stringify(narrow)})`);
    await dragSplitterTo(500);
    const saved = (await paneWidths()).left;
    await openApp({ width: 1400, keepStorage: true });
    assert.ok(Math.abs((await paneWidths()).left - saved) <= 1, 'width survives a reload');
});

test('double-click resets the divider; arrow keys nudge it; hidden when stacked', async () => {
    await openApp({ width: 1400 });
    await loadPlan(FIXTURE);
    const defaultLeft = (await paneWidths()).left;
    await dragSplitterTo(400);
    const { splitterX, splitterY } = await paneWidths();
    await mouse('mousePressed', splitterX, splitterY, { clickCount: 1 });
    await mouse('mouseReleased', splitterX, splitterY, { clickCount: 1 });
    await mouse('mousePressed', splitterX, splitterY, { clickCount: 2 });
    await mouse('mouseReleased', splitterX, splitterY, { clickCount: 2 });
    assert.equal((await paneWidths()).left, defaultLeft, 'back to the default width');
    assert.equal(await b.eval(`localStorage.getItem('gantt-left-pane-width')`), null);
    await b.eval(`document.getElementById('pane-splitter').focus()`);
    await b.key('ArrowRight');
    const nudged = (await paneWidths()).left;
    assert.ok(Math.abs(nudged - defaultLeft - 28) <= 2, `2% of 1400px (${nudged - defaultLeft})`);
    await openApp({ width: 900, keepStorage: true });
    assert.equal(await isVisible('pane-splitter'), false, 'no divider when the panes are stacked');
    assert.equal((await paneWidths()).left, 900, 'stacked task list is full width');
});

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------
const filters = process.argv.slice(2).map((f) => f.toLowerCase());
const selected = filters.length ? tests.filter((t) => filters.some((f) => t.name.toLowerCase().includes(f))) : tests;

let failed = 0;
await b.start();
try {
    for (const t of selected) {
        const started = Date.now();
        try {
            await t.fn();
            if (b.consoleErrors.length) throw new Error(`Uncaught page errors: ${b.consoleErrors.join(' | ')}`);
            console.log(`  ✓ ${t.name} (${Date.now() - started}ms)`);
        } catch (err) {
            failed++;
            console.log(`  ✗ ${t.name}\n      ${String(err.message).split('\n').join('\n      ')}`);
        }
        if (process.env.SCREENSHOTS) await b.screenshot(t.name).catch(() => {});
    }
} finally {
    await b.stop();
}
console.log(`\n${selected.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
