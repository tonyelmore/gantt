#!/usr/bin/env node
// Regenerates the Tailwind CSS embedded in gantt.html, so the page needs no CDN
// and works offline.
//
//   node tools/build-css.mjs          rebuild and write the CSS into gantt.html
//   node tools/build-css.mjs --check  exit 1 if the embedded CSS is out of date
//
// Run it after adding or changing Tailwind classes in gantt.html (including class
// strings built in the page's JavaScript). Uses `npx tailwindcss@3.4.17`, the same
// version the page previously loaded from cdn.tailwindcss.com; npx downloads it on
// first use, after which it is cached.

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const TAILWIND_VERSION = '3.4.17';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PAGE = join(ROOT, 'gantt.html');
const BEGIN = '/* BEGIN GENERATED TAILWIND */';
const END = '/* END GENERATED TAILWIND */';

const html = readFileSync(PAGE, 'utf8');
const start = html.indexOf(BEGIN);
const end = html.indexOf(END);
if (start < 0 || end < start) {
    console.error(`gantt.html must contain the markers ${BEGIN} ... ${END}`);
    process.exit(2);
}

// Scan a copy of the page without the generated block, so stale CSS can't keep
// otherwise-unused classes alive.
const work = mkdtempSync(join(tmpdir(), 'gantt-css-'));
try {
    const scanFile = join(work, 'scan.html');
    const inputFile = join(work, 'input.css');
    const outFile = join(work, 'out.css');
    writeFileSync(scanFile, html.slice(0, start) + html.slice(end + END.length));
    writeFileSync(inputFile, '@tailwind base;\n@tailwind components;\n@tailwind utilities;\n');

    try {
        execFileSync('npx', ['--yes', `tailwindcss@${TAILWIND_VERSION}`,
            '-i', inputFile, '-o', outFile, '--content', scanFile, '--minify'], {
            stdio: ['ignore', 'pipe', 'pipe'],
            env: { ...process.env, BROWSERSLIST_IGNORE_OLD_DATA: '1' },
        });
    } catch (err) {
        // Only show Tailwind's chatter when something actually went wrong
        process.stderr.write(String(err.stderr || err.message));
        process.exit(1);
    }

    const css = readFileSync(outFile, 'utf8').trim();
    const updated = html.slice(0, start) + BEGIN + '\n' + css + '\n' + html.slice(end);

    if (process.argv.includes('--check')) {
        if (updated !== html) {
            console.error('Embedded Tailwind CSS is out of date: run `node tools/build-css.mjs`.');
            process.exit(1);
        }
        console.log('Embedded Tailwind CSS is up to date.');
    } else if (updated === html) {
        console.log('Embedded Tailwind CSS already up to date.');
    } else {
        writeFileSync(PAGE, updated);
        console.log(`Updated gantt.html (${(css.length / 1024).toFixed(1)} KB of CSS).`);
    }
} finally {
    rmSync(work, { recursive: true, force: true });
}
