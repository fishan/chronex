#!/usr/bin/env node
// scripts/record-gifs.js
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */
/**
 * Automated VS Code GIF recorder for Chronex using native VS Code + Playwright CDP + ffmpeg-static.
 * Launches the local VS Code binary from .vscode-test with --remote-debugging-port,
 * attaches Playwright via connectOverCDP, captures crisp PNG frames via CDP Page.startScreencast,
 * drives smooth eased cursor animations, and exports 2-pass palette-optimized GIFs to media/gifs/.
 *
 * Usage:
 *   node scripts/record-gifs.js margin_notes
 *   node scripts/record-gifs.js pro_explorer_links
 *   node scripts/record-gifs.js all
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');
const { chromium } = require('playwright-core');
const ffmpegPath = require('ffmpeg-static');

const REPO_ROOT = path.resolve(__dirname, '..');
const DEMO_SRC = path.join(REPO_ROOT, 'examples', 'demo-project');
const OUT_DIR = path.join(REPO_ROOT, 'media', 'gifs');
const SITE_VIDEO_DIR = path.join(REPO_ROOT, 'site', 'assets', 'videos');
const WIDTH = 1280;
const HEIGHT = 720;
const CDP_PORT = 9333;

const LANG_TO_VSCODE_LOCALE = {
    en: 'en',
    ru: 'ru',
    zh: 'zh-cn',
    ja: 'ja',
    hi: 'hi',
    fr: 'fr',
    de: 'de',
    es: 'es',
    pt: 'pt-br',
    it: 'it'
};

const ALL_CAPTIONS = JSON.parse(fs.readFileSync(path.join(__dirname, 'record-captions.json'), 'utf8'));
const EN_NLS = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.nls.json'), 'utf8'));

function escapeRegExp(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function loadLocaleContext(siteLang) {
    const lang = LANG_TO_VSCODE_LOCALE[siteLang] ? siteLang : 'en';
    const vscodeLocale = LANG_TO_VSCODE_LOCALE[lang];
    const nlsFile = vscodeLocale === 'en'
        ? path.join(REPO_ROOT, 'package.nls.json')
        : path.join(REPO_ROOT, `package.nls.${vscodeLocale}.json`);
    const localNls = fs.existsSync(nlsFile) ? JSON.parse(fs.readFileSync(nlsFile, 'utf8')) : EN_NLS;
    const caps = ALL_CAPTIONS[lang] || ALL_CAPTIONS.en;

    function cap(key) {
        return caps[key] || ALL_CAPTIONS.en[key] || key;
    }
    function nls(key) {
        return localNls[key] || EN_NLS[key] || key;
    }
    function nlsRe(key) {
        const vals = Array.from(new Set([localNls[key], EN_NLS[key]].filter(Boolean)));
        return new RegExp(vals.map(escapeRegExp).join('|'), 'i');
    }
    function nlsAttrSelector(basePrefix, key) {
        const vals = Array.from(new Set([localNls[key], EN_NLS[key]].filter(Boolean)));
        return vals.map(v => `${basePrefix}[aria-label*="${v.replace(/"/g, '\\"')}"]`).join(', ');
    }
    return { siteLang: lang, vscodeLocale, cap, nls, nlsRe, nlsAttrSelector };
}

function findVsCodeExecutable() {
    const base = path.join(REPO_ROOT, '.vscode-test');
    const dirs = fs.readdirSync(base).filter(d => d.startsWith('vscode-win32')).sort().reverse();
    for (const d of dirs) {
        const exe = path.join(base, d, 'Code.exe');
        if (fs.existsSync(exe)) { return exe; }
    }
    throw new Error('VS Code test executable not found in .vscode-test');
}

function copyDirClean(src, dst) {
    fs.mkdirSync(dst, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
        if (['.chronicles', '.workshop', '.chronex', '.git', 'RECORDING_GUIDE.md'].includes(entry.name)) {
            continue;
        }
        const s = path.join(src, entry.name);
        const d = path.join(dst, entry.name);
        if (entry.isDirectory()) {
            copyDirClean(s, d);
        } else {
            fs.copyFileSync(s, d);
        }
    }
}

function writeLanguagePacksJson(userDataDir, extDir) {
    if (!fs.existsSync(extDir)) return;
    const packs = {};
    for (const entry of fs.readdirSync(extDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.startsWith('ms-ceintl.vscode-language-pack-')) continue;
        const packDir = path.join(extDir, entry.name);
        const pkgPath = path.join(packDir, 'package.json');
        if (!fs.existsSync(pkgPath)) continue;
        try {
            const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
            const locs = pkg.contributes && pkg.contributes.localizations;
            if (!Array.isArray(locs)) continue;
            for (const loc of locs) {
                const id = String(loc.languageId || '').toLowerCase();
                if (!id) continue;
                const translations = {};
                for (const t of (loc.translations || [])) {
                    translations[t.id] = path.resolve(packDir, t.path);
                }
                const hash = crypto.createHash('md5').update(`${pkg.name}:${pkg.version}:${id}`).digest('hex');
                packs[id] = {
                    hash,
                    extensions: [{
                        extensionIdentifier: { id: `${pkg.publisher}.${pkg.name}` },
                        version: pkg.version
                    }],
                    translations,
                    label: loc.localizedLanguageName || loc.languageName || id
                };
            }
        } catch {}
    }
    // Add a minimal synthetic "hi" entry so VS Code keeps vscode.env.language === "hi"
    // and loads Chronex's package.nls.hi.json + l10n/bundle.l10n.hi.json
    if (!packs['hi']) {
        const emptyI18n = path.join(userDataDir, 'hi-empty.i18n.json');
        fs.writeFileSync(emptyI18n, JSON.stringify({ version: '1.0.0', contents: {} }), 'utf8');
        packs['hi'] = {
            hash: crypto.createHash('md5').update('chronex-hi-locale').digest('hex'),
            extensions: [{ extensionIdentifier: { id: 'chronex.hi-locale' }, version: '1.0.0' }],
            translations: { vscode: emptyI18n },
            label: 'हिन्दी'
        };
    }
    if (Object.keys(packs).length > 0) {
        fs.writeFileSync(path.join(userDataDir, 'languagepacks.json'), JSON.stringify(packs), 'utf8');
    }
}

function createTempUserData(tmpRoot, workspaceDir) {
    const userDataDir = path.join(tmpRoot, 'user-data');
    const userSettingsDir = path.join(userDataDir, 'User');
    fs.mkdirSync(userSettingsDir, { recursive: true });
    const settings = {
        'workbench.colorTheme': 'Default Dark Modern',
        'workbench.startupEditor': 'none',
        'workbench.tips.enabled': false,
        'workbench.welcomePage.walkthroughs.openOnInstall': false,
        'editor.fontSize': 15,
        'editor.lineHeight': 24,
        'editor.minimap.enabled': false,
        'editor.renderWhitespace': 'none',
        'security.workspace.trust.enabled': false,
        'telemetry.telemetryLevel': 'off',
        'update.mode': 'none',
        'extensions.ignoreRecommendations': true,
        'window.commandCenter': false,
        'chat.commandCenter.enabled': false,
        'workbench.secondarySideBar.defaultVisibility': 'hidden',
        'files.autoSave': 'afterDelay',
        'files.autoSaveDelay': 300,
        'window.confirmBeforeClose': 'never',
        'chronex.showOpenEditors': false,
        'chronex.storagePath': path.join(workspaceDir, '.chronicles'),
        'chronex.commitDebounceTime': 300,
        'chronex.episodeEndDelay': 800,
        'chronex.aiMode.debounce': 400
    };
    fs.writeFileSync(path.join(userSettingsDir, 'settings.json'), JSON.stringify(settings, null, 2), 'utf8');
    return userDataDir;
}

function sleep(ms) {
    return new Promise(r => setTimeout(r, ms));
}

async function waitForCdpReady(port, timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const ok = await new Promise((resolve) => {
                const req = http.get(`http://127.0.0.1:${port}/json/version`, res => {
                    res.resume();
                    resolve(res.statusCode === 200);
                });
                req.on('error', () => resolve(false));
                req.setTimeout(1000, () => { req.destroy(); resolve(false); });
            });
            if (ok) { return; }
        } catch {}
        await sleep(300);
    }
    throw new Error(`CDP endpoint on port ${port} did not become ready in time`);
}

async function installOverlay(page) {
    await page.evaluate(() => {
        if (document.getElementById('chronex-demo-cursor')) return;
        const style = document.createElement('style');
        style.id = 'chronex-demo-style';
        style.textContent = `
            #chronex-demo-cursor {
                position: fixed;
                left: -100px;
                top: -100px;
                width: 24px;
                height: 24px;
                z-index: 999999;
                pointer-events: none;
                filter: drop-shadow(0 2px 4px rgba(0,0,0,0.75));
            }
            .chronex-click-ripple {
                position: fixed;
                width: 14px;
                height: 14px;
                border-radius: 50%;
                border: 2.5px solid #58a6ff;
                background: rgba(88, 166, 255, 0.28);
                transform: translate(-50%, -50%) scale(0.4);
                z-index: 999998;
                pointer-events: none;
                animation: chronexRipple 0.55s ease-out forwards;
            }
            @keyframes chronexRipple {
                0%   { opacity: 1; transform: translate(-50%, -50%) scale(0.4); }
                100% { opacity: 0; transform: translate(-50%, -50%) scale(3.2); }
            }
            #chronex-demo-caption {
                position: fixed;
                left: 50%;
                bottom: 34px;
                transform: translateX(-50%);
                padding: 8px 18px;
                border-radius: 999px;
                background: rgba(13, 17, 23, 0.92);
                border: 1px solid rgba(88, 166, 255, 0.55);
                color: #e6edf3;
                font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
                font-size: 14px;
                font-weight: 600;
                letter-spacing: 0.01em;
                box-shadow: 0 10px 30px rgba(0,0,0,0.65);
                z-index: 999997;
                pointer-events: none;
                opacity: 0;
                transition: opacity 0.25s ease;
                white-space: nowrap;
            }
            #chronex-demo-caption.visible { opacity: 1; }
            #chronex-demo-caption.top { bottom: auto; top: 44px; }
        `;
        document.head.appendChild(style);

        const cursor = document.createElement('div');
        cursor.id = 'chronex-demo-cursor';
        const svgNS = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(svgNS, 'svg');
        svg.setAttribute('width', '24');
        svg.setAttribute('height', '24');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('fill', 'none');
        const p = document.createElementNS(svgNS, 'path');
        p.setAttribute('d', 'M4 2L19 12.5L11.8 14L8.5 21L4 2Z');
        p.setAttribute('fill', '#ffffff');
        p.setAttribute('stroke', '#0d1117');
        p.setAttribute('stroke-width', '1.8');
        p.setAttribute('stroke-linejoin', 'round');
        svg.appendChild(p);
        cursor.appendChild(svg);
        document.body.appendChild(cursor);

        const caption = document.createElement('div');
        caption.id = 'chronex-demo-caption';
        document.body.appendChild(caption);
    });
}

function createDriver(page) {
    let curX = 640;
    let curY = 360;

    async function setCaption(text, pos = 'bottom') {
        await page.evaluate(([t, p]) => {
            const el = document.getElementById('chronex-demo-caption');
            if (!el) return;
            el.classList.toggle('top', p === 'top');
            if (!t) { el.classList.remove('visible'); }
            else { el.textContent = t; el.classList.add('visible'); }
        }, [text, pos]);
    }

    async function smoothMove(targetX, targetY, durationMs = 460) {
        const steps = Math.max(10, Math.round(durationMs / 20));
        const startX = curX;
        const startY = curY;
        for (let i = 1; i <= steps; i++) {
            const t = i / steps;
            const ease = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
            const x = startX + (targetX - startX) * ease;
            const y = startY + (targetY - startY) * ease;
            await page.mouse.move(x, y);
            await page.evaluate(([px, py]) => {
                const c = document.getElementById('chronex-demo-cursor');
                if (c) { c.style.left = `${px}px`; c.style.top = `${py}px`; }
            }, [x, y]);
            await sleep(20);
        }
        curX = targetX;
        curY = targetY;
    }

    async function ripple(x, y) {
        await page.evaluate(([px, py]) => {
            const r = document.createElement('div');
            r.className = 'chronex-click-ripple';
            r.style.left = `${px}px`;
            r.style.top = `${py}px`;
            document.body.appendChild(r);
            setTimeout(() => r.remove(), 600);
        }, [x, y]);
    }

    async function smoothClick(x, y, opts = {}) {
        await smoothMove(x, y, opts.duration || 450);
        await sleep(80);
        await ripple(x, y);
        await page.mouse.click(x, y, { button: opts.button || 'left' });
        await sleep(opts.after || 260);
    }

    async function smoothDrag(x1, y1, x2, y2, opts = {}) {
        await smoothMove(x1, y1, opts.moveDuration || 360);
        await sleep(60);
        await page.mouse.down();
        await smoothMove(x2, y2, opts.dragDuration || 520);
        await page.mouse.up();
        await sleep(opts.after || 320);
    }

    async function clickLocator(locator, opts = {}) {
        await locator.waitFor({ state: 'visible', timeout: 15000 });
        const box = await locator.boundingBox();
        if (!box) throw new Error('Element has no bounding box');
        const x = box.x + (opts.offsetX !== undefined ? opts.offsetX : box.width / 2);
        const y = box.y + (opts.offsetY !== undefined ? opts.offsetY : box.height / 2);
        await smoothClick(x, y, opts);
        return { x, y, box };
    }

    async function smoothType(text, delayMs = 35) {
        // Use insertText per character so Unicode (RU, ZH, JA, HI, accents) works reliably
        for (const ch of Array.from(text)) {
            await page.keyboard.insertText(ch);
            await sleep(delayMs);
        }
    }

    async function runCommand(cmdName) {
        await page.keyboard.press('F1');
        await sleep(260);
        await smoothType(cmdName, 20);
        await sleep(360);
        await page.keyboard.press('Enter');
        await sleep(350);
    }

    async function openFile(relPath) {
        await page.locator('.monaco-workbench').first().click({ position: { x: 400, y: 200 } }).catch(() => {});
        await sleep(180);
        await page.keyboard.press('Control+p');
        const qi = page.locator('.quick-input-widget input.input').first();
        await qi.waitFor({ state: 'visible', timeout: 8000 });
        await sleep(120);
        await page.keyboard.type(relPath);
        await sleep(500);
        await page.keyboard.press('Enter');
        await sleep(750);
    }

    async function findWebviewFrame(selectorInside, timeoutMs = 15000) {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            for (const frame of page.frames()) {
                try {
                    const loc = frame.locator(selectorInside).first();
                    if (await loc.isVisible()) {
                        return { frame, locator: loc };
                    }
                } catch {}
            }
            await sleep(250);
        }
        throw new Error(`Webview element "${selectorInside}" not found within ${timeoutMs}ms`);
    }

    async function clickInWebview(selectorInside, opts = {}) {
        const { frame, locator } = await findWebviewFrame(selectorInside, opts.timeout || 15000);
        const box = await locator.boundingBox();
        if (!box) throw new Error(`Webview element "${selectorInside}" has no bounding box`);
        const x = box.x + (opts.offsetX !== undefined ? opts.offsetX : box.width / 2);
        const y = box.y + (opts.offsetY !== undefined ? opts.offsetY : box.height / 2);
        await smoothClick(x, y, opts);
        return { x, y, box, frame, locator };
    }

    async function setPaneExpanded(paneTitleRegex, shouldExpand) {
        const hdr = page.locator('.pane-header', { hasText: paneTitleRegex }).first();
        if (await hdr.isVisible()) {
            const expanded = await hdr.getAttribute('aria-expanded');
            if ((shouldExpand && expanded === 'false') || (!shouldExpand && expanded === 'true')) {
                await hdr.click();
                await sleep(250);
            }
        }
    }

    async function dismissToasts() {
        await page.keyboard.press('Escape');
        await sleep(150);
        const closeBtns = page.locator('.notifications-toasts .codicon-notifications-clear');
        const count = await closeBtns.count();
        for (let i = 0; i < count; i++) {
            try { await closeBtns.first().click(); await sleep(120); } catch {}
        }
    }

    return { setCaption, smoothMove, smoothClick, smoothDrag, clickLocator, smoothType, runCommand, openFile, findWebviewFrame, clickInWebview, setPaneExpanded, dismissToasts };
}

function writeFramesConcatList(frames, framesDir) {
    if (frames.length === 0) {
        throw new Error('No frames captured!');
    }
    const concatLines = [];
    for (let i = 0; i < frames.length; i++) {
        const file = frames[i].file.replace(/\\/g, '/');
        const nextTs = i < frames.length - 1 ? frames[i + 1].ts : frames[i].ts + 120;
        const durSec = Math.max(0.05, Math.min(0.65, (nextTs - frames[i].ts) / 1000));
        concatLines.push(`file '${file}'`);
        concatLines.push(`duration ${durSec.toFixed(3)}`);
    }
    concatLines.push(`file '${frames[frames.length - 1].file.replace(/\\/g, '/')}'`);
    const listPath = path.join(framesDir, 'frames.txt');
    fs.writeFileSync(listPath, concatLines.join('\n'), 'utf8');
    return listPath;
}

function buildGifFromFrames(frames, framesDir, gifPath) {
    fs.mkdirSync(path.dirname(gifPath), { recursive: true });
    const listPath = writeFramesConcatList(frames, framesDir);
    const palettePath = path.join(framesDir, 'palette.png');
    const vf = 'fps=15,scale=1120:-1:flags=lanczos';

    execFileSync(ffmpegPath, [
        '-y', '-f', 'concat', '-safe', '0', '-i', listPath,
        '-vf', `${vf},palettegen=stats_mode=diff`,
        palettePath
    ], { stdio: 'pipe' });

    execFileSync(ffmpegPath, [
        '-y', '-f', 'concat', '-safe', '0', '-i', listPath, '-i', palettePath,
        '-lavfi', `${vf} [x]; [x][1:v] paletteuse=dither=bayer:bayer_scale=3:diff_mode=rectangle`,
        gifPath
    ], { stdio: 'pipe' });
}

function buildMp4FromFrames(frames, framesDir, mp4Path) {
    fs.mkdirSync(path.dirname(mp4Path), { recursive: true });
    const listPath = writeFramesConcatList(frames, framesDir);
    execFileSync(ffmpegPath, [
        '-y', '-f', 'concat', '-safe', '0', '-i', listPath,
        '-vf', 'fps=15,scale=1120:-2:flags=lanczos',
        '-c:v', 'libx264',
        '-pix_fmt', 'yuv420p',
        '-crf', '20',
        '-preset', 'medium',
        '-movflags', '+faststart',
        mp4Path
    ], { stdio: 'pipe' });
}

async function runScenario(name, scenarioDef, opts = {}) {
    const format = opts.format || 'gif';
    const cdpPort = opts.port || CDP_PORT;
    const loc = loadLocaleContext(opts.lang || 'en');
    const outPath = format === 'mp4'
        ? path.join(SITE_VIDEO_DIR, loc.siteLang, `${name}.mp4`)
        : path.join(OUT_DIR, `${name}.gif`);
    const mp4AlsoPath = format === 'both'
        ? path.join(SITE_VIDEO_DIR, loc.siteLang, `${name}.mp4`)
        : null;

    if (opts.skipExisting && fs.existsSync(outPath) && fs.statSync(outPath).size > 10000 && (!mp4AlsoPath || (fs.existsSync(mp4AlsoPath) && fs.statSync(mp4AlsoPath).size > 10000))) {
        console.log(`[Record] SKIP existing (${loc.siteLang}/${name}.${format})`);
        return;
    }

    const scenarioFn = typeof scenarioDef === 'function' ? scenarioDef : scenarioDef.run;
    const setupFn = typeof scenarioDef === 'object' && scenarioDef.setup ? scenarioDef.setup : null;
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `chronex-${loc.siteLang}-${name}-`));
    const workspaceDir = path.join(tmpRoot, 'workspace');
    const framesDir = path.join(tmpRoot, 'frames');
    const sharedLangPacks = path.join(os.tmpdir(), 'chronex-langpacks');
    const extDir = fs.existsSync(sharedLangPacks) ? sharedLangPacks : path.join(tmpRoot, 'extensions');
    fs.mkdirSync(framesDir, { recursive: true });
    fs.mkdirSync(extDir, { recursive: true });
    copyDirClean(DEMO_SRC, workspaceDir);
    const userDataDir = createTempUserData(tmpRoot, workspaceDir);
    // Write VS Code languagepacks.json + argv.json so --locale activates full UI & extension localization
    writeLanguagePacksJson(userDataDir, extDir);
    fs.writeFileSync(path.join(userDataDir, 'argv.json'), JSON.stringify({ locale: loc.vscodeLocale }, null, 2), 'utf8');
    const codeExe = findVsCodeExecutable();

    const cleanEnv = {};
    for (const [k, v] of Object.entries(process.env)) {
        if (!k.startsWith('VSCODE_') && !k.startsWith('ELECTRON_') && k !== 'NODE_OPTIONS') {
            cleanEnv[k] = v;
        }
    }

    console.log(`\n[Record] Launching VS Code [${loc.siteLang} / --locale=${loc.vscodeLocale}] for "${name}" (${format})...`);
    const child = spawn(codeExe, [
        workspaceDir,
        `--extensionDevelopmentPath=${REPO_ROOT}`,
        `--user-data-dir=${userDataDir}`,
        `--extensions-dir=${extDir}`,
        `--remote-debugging-port=${cdpPort}`,
        `--locale=${loc.vscodeLocale}`,
        '--disable-workspace-trust',
        '--skip-welcome',
        '--skip-release-notes',
        '--disable-updates',
        '--new-window'
    ], { env: cleanEnv, stdio: 'ignore' });

    let browser = null;
    const frames = [];

    try {
        await waitForCdpReady(cdpPort, 30000);
        browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);

        // Find workbench page
        let page = null;
        const deadline = Date.now() + 25000;
        while (!page && Date.now() < deadline) {
            for (const ctx of browser.contexts()) {
                for (const p of ctx.pages()) {
                    if ((p.url() || '').includes('workbench')) {
                        page = p;
                        break;
                    }
                }
                if (page) break;
            }
            if (!page) await sleep(250);
        }
        if (!page) throw new Error('VS Code workbench page not found over CDP');

        await page.waitForSelector('.monaco-workbench', { timeout: 25000 });
        page.on('console', m => { if (m.type() === 'error') console.error('[WebviewConsole]', m.text()); });
        page.on('pageerror', e => console.error('[PageError]', e.message));
        const cdp = await page.context().newCDPSession(page);

        await sleep(3000);
        await page.keyboard.press('Escape');
        await sleep(300);
        await installOverlay(page);
        const driver = createDriver(page);
        driver.loc = loc;

        // Optional pre-recording setup (not captured in output)
        if (setupFn) {
            await setupFn(page, driver, workspaceDir);
            await sleep(400);
        }

        // Start crisp PNG frame capture via CDP screencast
        let frameIdx = 0;
        cdp.on('Page.screencastFrame', async (evt) => {
            const file = path.join(framesDir, `frame_${String(frameIdx++).padStart(5, '0')}.png`);
            fs.writeFileSync(file, Buffer.from(evt.data, 'base64'));
            frames.push({ file, ts: Date.now() });
            try { await cdp.send('Page.screencastFrameAck', { sessionId: evt.sessionId }); } catch {}
        });

        await cdp.send('Page.startScreencast', {
            format: 'png',
            maxWidth: WIDTH,
            maxHeight: HEIGHT,
            everyNthFrame: 1
        });

        await scenarioFn(page, driver, workspaceDir);
        await sleep(900);

        await cdp.send('Page.stopScreencast');
        console.log(`[Record] Captured ${frames.length} PNG frames.`);

        await page.keyboard.press('Control+s');
        await sleep(300);
    } finally {
        try { if (browser) await browser.close(); } catch {}
        try { child.kill(); } catch {}
        if (child.pid) {
            try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
        }
        await sleep(600);
    }

    if (format === 'mp4') {
        buildMp4FromFrames(frames, framesDir, outPath);
        const sizeKb = (fs.statSync(outPath).size / 1024).toFixed(0);
        console.log(`[Record] SUCCESS [${loc.siteLang}]: ${outPath} (${sizeKb} KB)`);
    } else if (format === 'both') {
        buildGifFromFrames(frames, framesDir, outPath);
        buildMp4FromFrames(frames, framesDir, mp4AlsoPath);
        console.log(`[Record] SUCCESS [${loc.siteLang}]: ${outPath} (${(fs.statSync(outPath).size / 1024).toFixed(0)} KB) + ${mp4AlsoPath} (${(fs.statSync(mp4AlsoPath).size / 1024).toFixed(0)} KB)`);
    } else {
        buildGifFromFrames(frames, framesDir, outPath);
        const sizeKb = (fs.statSync(outPath).size / 1024).toFixed(0);
        console.log(`[Record] SUCCESS [${loc.siteLang}]: ${outPath} (${sizeKb} KB)`);
    }

    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
}

// ============================================================================
// SCENARIOS
// ============================================================================

const SCENARIOS = {
    margin_notes: {
        async setup(page, driver) {
            await driver.openFile('src/app.ts');
            await sleep(500);
            // Pre-open bottom panel, resize it to compact height (~135px), then close it
            // so when Comments auto-opens it uses this compact height and never crowds the editor
            await page.keyboard.press('Control+j');
            await sleep(450);
            const panelBox = await page.locator('.part.panel').first().boundingBox();
            if (panelBox) {
                const sashX = panelBox.x + panelBox.width / 2;
                const sashY = panelBox.y;
                const targetY = panelBox.y + panelBox.height - 135;
                if (targetY > sashY + 10) {
                    await page.mouse.move(sashX, sashY);
                    await page.mouse.down();
                    await page.mouse.move(sashX, targetY, { steps: 12 });
                    await page.mouse.up();
                    await sleep(300);
                }
            }
            await page.keyboard.press('Control+j');
            await sleep(300);
        },
        async run(page, driver) {
            const { cap, nlsRe } = driver.loc;
            await driver.setCaption(cap('mn_intro'));
            await sleep(600);

            // 1. Add Margin Note by clicking the "+" glyph in the editor gutter
            await driver.setCaption(cap('mn_1'));
            const simLine = page.locator('.view-lines .view-line', { hasText: 'export function runSimulation' }).first();
            await simLine.waitFor({ state: 'visible', timeout: 15000 });
            const simBox = await simLine.boundingBox();
            const gutterBox = await page.locator('.margin-view-overlays').first().boundingBox();
            if (!simBox || !gutterBox) {
                throw new Error('Could not locate editor line or gutter');
            }
            const simCenterY = simBox.y + simBox.height / 2;

            // Hover over the gutter at line 4 so VS Code reveals the "+" commenting glyph
            const hoverX = gutterBox.x + gutterBox.width - 10;
            await driver.smoothMove(hoverX, simCenterY, 500);
            await sleep(350);

            const plusPos = await page.evaluate((targetY) => {
                const candidates = Array.from(document.querySelectorAll(
                    '.margin-view-overlays .comment-range-glyph, .margin-view-overlays .cgmr.codicon-plus, .margin-view-overlays .codicon-plus'
                ));
                let best = null;
                let bestDist = Infinity;
                for (const el of candidates) {
                    const r = el.getBoundingClientRect();
                    if (r.width === 0 || r.height === 0) continue;
                    const cy = r.top + r.height / 2;
                    const dist = Math.abs(cy - targetY);
                    if (dist < bestDist) {
                        bestDist = dist;
                        best = { x: r.left + r.width / 2, y: cy };
                    }
                }
                return best && bestDist < 24 ? best : null;
            }, simCenterY);

            const clickX = plusPos ? plusPos.x : hoverX;
            const clickY = plusPos ? plusPos.y : simCenterY;
            await driver.smoothClick(clickX, clickY, { duration: 220, after: 450 });

            const reviewWidget = page.locator('.review-widget').first();
            await reviewWidget.waitFor({ state: 'visible', timeout: 10000 });

            const commentInput = reviewWidget.locator('.monaco-editor .view-lines').first();
            await driver.clickLocator(commentInput, { duration: 300, after: 200 });
            await driver.smoothType(cap('note_1'), 26);
            await sleep(350);

            const saveBtn = reviewWidget.locator('.form-actions a.monaco-button, .form-actions button').first();
            await driver.clickLocator(saveBtn, { duration: 380, after: 850 });

            // 2. Collapse the note widget to keep the editor clean (language-independent selector)
            await driver.setCaption(cap('mn_2'));
            const collapseBtn = reviewWidget.locator('.head .actions-container a.action-label, .head .action-label').last();
            await driver.clickLocator(collapseBtn, { duration: 420, after: 800 });

            // 3. Add a second Margin Note via right-click context menu (move caption to top so menu is 100% visible)
            await driver.setCaption(cap('mn_3'), 'top');
            const recLine = page.locator('.view-lines .view-line', { hasText: 'engine.recordSnapshot' }).first();
            await driver.clickLocator(recLine, { offsetX: 160, button: 'right', duration: 450, after: 450 });

            const addNoteMenuItem = page.locator('.monaco-menu .action-label', { hasText: nlsRe('chronex.command.chronex.marginNotes.addAtCursor.title') }).first();
            await addNoteMenuItem.waitFor({ state: 'visible', timeout: 10000 });
            const menuBox = await addNoteMenuItem.boundingBox();
            if (menuBox) {
                await driver.smoothMove(menuBox.x + menuBox.width / 2, menuBox.y + menuBox.height / 2, 420);
                await sleep(600);
                await driver.smoothClick(menuBox.x + menuBox.width / 2, menuBox.y + menuBox.height / 2, { duration: 100, after: 400 });
            } else {
                await driver.clickLocator(addNoteMenuItem, { duration: 420, after: 400 });
            }

            const quickInput = page.locator('.quick-input-widget input.input').first();
            await quickInput.waitFor({ state: 'visible', timeout: 10000 });
            await driver.setCaption(cap('mn_3b'), 'bottom');
            await driver.smoothType(cap('note_2'), 26);
            await sleep(350);
            await page.keyboard.press('Enter');
            await sleep(1000);

            // 4. Insert header comments above — both collapsed & expanded notes shift automatically
            await driver.setCaption(cap('mn_4'), 'bottom');
            const line1 = page.locator('.view-lines .view-line', { hasText: 'import { TimeEngine }' }).first();
            await driver.clickLocator(line1, { offsetX: 6, duration: 420, after: 200 });
            await page.keyboard.press('Home');
            await sleep(180);
            await page.keyboard.press('Enter');
            await page.keyboard.press('Enter');
            await page.keyboard.press('ArrowUp');
            await page.keyboard.press('ArrowUp');
            await sleep(180);
            await driver.smoothType(cap('hdr_c1'), 24);
            await page.keyboard.press('ArrowDown');
            await driver.smoothType(cap('hdr_c2'), 24);
            await sleep(900);

            // 5. Click the first note in the compact Comments panel to jump & reopen it
            await driver.setCaption(cap('mn_5'), 'top');
            const firstPanelNote = page.locator('.part.panel .monaco-list-row', { hasText: cap('note_1').slice(0, 10) }).first();
            if (await firstPanelNote.isVisible()) {
                await driver.clickLocator(firstPanelNote, { duration: 480, after: 1100 });
            }

            await driver.setCaption(cap('mn_done'), 'top');
            await sleep(900);
        }
    },

    pro_explorer_links: {
        async setup(page, driver) {
            const { nlsRe } = driver.loc;
            const chronexTab = page.locator('.activitybar .action-item a[aria-label*="Chronex"]').first();
            await chronexTab.waitFor({ state: 'visible', timeout: 15000 });
            await chronexTab.click();
            await sleep(700);

            await driver.setPaneExpanded(nlsRe('chronex.views.chronex.workshop.name'), false);
            await driver.setPaneExpanded(nlsRe('chronex.views.chronex.chronicle.name'), false);
            await driver.setPaneExpanded(nlsRe('chronex.views.chronex.name'), true);
            await driver.dismissToasts();
            await sleep(300);
        },
        async run(page, driver) {
            const { cap, nlsRe } = driver.loc;
            await driver.setCaption(cap('pel_intro'));
            await sleep(450);

            const srcRow = page.locator('.pane-body .monaco-list-row', { hasText: 'src' }).first();
            await driver.clickLocator(srcRow, { after: 600 });

            await driver.setCaption(cap('pel_1'));
            const appRow = page.locator('.pane-body .monaco-list-row', { hasText: 'app.ts' }).first();
            await driver.clickLocator(appRow, { after: 950 });

            await driver.setCaption(cap('pel_2'));
            await driver.clickLocator(appRow, { button: 'right', duration: 420, after: 450 });

            const collectMenuItem = page.locator('.monaco-menu .action-label', { hasText: nlsRe('chronex.command.chronex.collectLinks.title') }).first();
            await driver.clickLocator(collectMenuItem, { duration: 380, after: 850 });

            await driver.setCaption(cap('pel_3'));
            const linksFolder = page.locator('.pane-body .monaco-list-row', { hasText: 'app.ts.' }).first();
            await driver.clickLocator(linksFolder, { after: 800 });

            const linkedEngine = page.locator('.pane-body .monaco-list-row', { hasText: 'engine.ts' }).first();
            await driver.clickLocator(linkedEngine, { after: 1100 });

            await driver.setCaption(cap('pel_4'));
            await driver.clickLocator(linksFolder, { button: 'right', duration: 450, after: 450 });

            const removeMenuItem = page.locator('.monaco-menu .action-label', { hasText: nlsRe('chronex.command.chronex.removeLinks.title') }).first();
            await driver.clickLocator(removeMenuItem, { duration: 380, after: 1100 });

            await driver.setCaption(cap('pel_done'));
            await sleep(800);
        }
    },

    notes_and_workshop: {
        async setup(page, driver) {
            const { nlsRe } = driver.loc;
            const chronexTab = page.locator('.activitybar .action-item a[aria-label*="Chronex"]').first();
            await chronexTab.waitFor({ state: 'visible', timeout: 15000 });
            await chronexTab.click();
            await sleep(700);
            await driver.setPaneExpanded(nlsRe('chronex.views.chronex.chronicle.name'), false);
            await driver.setPaneExpanded(nlsRe('chronex.views.chronex.workshop.name'), true);
            await driver.setPaneExpanded(nlsRe('chronex.views.chronex.name'), true);
            const srcRow = page.locator('.pane-body .monaco-list-row', { hasText: 'src' }).first();
            if (await srcRow.isVisible()) {
                await srcRow.click();
                await sleep(350);
            }
            const appRow = page.locator('.pane-body .monaco-list-row', { hasText: 'app.ts' }).first();
            if (await appRow.isVisible()) {
                await appRow.click();
                await sleep(450);
            }
            await driver.dismissToasts();
        },
        async run(page, driver) {
            const { cap, nlsRe, nlsAttrSelector } = driver.loc;
            await driver.setCaption(cap('nw_intro'));
            await sleep(450);

            await driver.setCaption(cap('nw_1'));
            const wsHeader = page.locator('.pane-header', { hasText: nlsRe('chronex.views.chronex.workshop.name') }).first();
            const wsBox = await wsHeader.boundingBox();
            if (wsBox) {
                await driver.smoothMove(wsBox.x + wsBox.width / 2, wsBox.y + wsBox.height / 2, 420);
                await sleep(250);
            }
            const newWbBtn = wsHeader.locator(nlsAttrSelector('.actions-container a', 'chronex.command.chronex.newWorkbench.title')).first();
            await driver.clickLocator(newWbBtn, { duration: 350, after: 400 });

            const quickInput = page.locator('.quick-input-widget input.input').first();
            await quickInput.waitFor({ state: 'visible', timeout: 10000 });
            await driver.smoothType(cap('wb_name'), 28);
            await sleep(300);
            await page.keyboard.press('Enter');
            await sleep(700);

            await driver.setCaption(cap('nw_2'));
            const appRow = page.locator('.pane-body .monaco-list-row', { hasText: 'app.ts' }).first();
            await driver.clickLocator(appRow, { button: 'right', duration: 420, after: 420 });
            const addWsItem = page.locator('.monaco-menu .action-label', { hasText: nlsRe('chronex.command.chronex.addToWorkshop.title') }).first();
            await driver.clickLocator(addWsItem, { duration: 380, after: 450 });
            if (await quickInput.isVisible()) {
                await sleep(300);
                await page.keyboard.press('Enter');
                await sleep(500);
            }

            await driver.setCaption(cap('nw_3'));
            if (wsBox) {
                await driver.smoothMove(wsBox.x + wsBox.width / 2, wsBox.y + wsBox.height / 2, 380);
                await sleep(250);
            }
            const newNoteBtn = wsHeader.locator(nlsAttrSelector('.actions-container a', 'chronex.command.chronex.notes.addNote.title')).first();
            await driver.clickLocator(newNoteBtn, { duration: 350, after: 400 });
            await quickInput.waitFor({ state: 'visible', timeout: 10000 });
            await driver.smoothType(cap('note_title'), 28);
            await sleep(280);
            await page.keyboard.press('Enter');
            await sleep(500);
            if (await quickInput.isVisible()) {
                await sleep(250);
                await page.keyboard.press('Enter');
                await sleep(500);
            }

            const wbRow = page.locator('.pane-body .monaco-list-row', { hasText: cap('wb_name') }).first();
            if (await wbRow.isVisible()) {
                const expanded = await wbRow.getAttribute('aria-expanded');
                if (expanded === 'false') {
                    await driver.clickLocator(wbRow, { duration: 350, after: 450 });
                }
            }
            const noteRow = page.locator('.pane-body .monaco-list-row', { hasText: cap('note_title') }).first();
            await driver.clickLocator(noteRow, { duration: 400, after: 900 });

            await driver.clickInWebview('#editor-container .view-lines', { duration: 420, after: 250 });
            await driver.smoothType(`# ${cap('note_title')}`, 26);
            await page.keyboard.press('Enter');
            await driver.smoothType(cap('chk_1'), 26);
            await page.keyboard.press('Enter');
            await driver.smoothType(cap('chk_2'), 26);
            await sleep(900);

            await driver.setCaption(cap('nw_4'));
            await driver.clickLocator(noteRow, { button: 'right', duration: 450, after: 450 });
            const openMainItem = page.locator('.monaco-menu .action-label', { hasText: nlsRe('chronex.command.chronex.notes.openInMainEditor.title') }).first();
            await driver.clickLocator(openMainItem, { duration: 380, after: 1200 });

            await driver.setCaption(cap('nw_done'));
            await sleep(800);
        }
    },

    time_machine_diff: {
        async setup(page, driver) {
            const { nlsRe, nlsAttrSelector } = driver.loc;
            const chronexTab = page.locator('.activitybar .action-item a[aria-label*="Chronex"]').first();
            await chronexTab.waitFor({ state: 'visible', timeout: 15000 });
            await chronexTab.click();
            await sleep(700);
            await driver.setPaneExpanded(nlsRe('chronex.views.chronex.workshop.name'), false);
            await driver.setPaneExpanded(nlsRe('chronex.views.chronex.name'), true);
            await driver.setPaneExpanded(nlsRe('chronex.views.chronex.chronicle.name'), true);

            const chrHeader = page.locator('.pane-header', { hasText: nlsRe('chronex.views.chronex.chronicle.name') }).first();
            const chrBox = await chrHeader.boundingBox();
            if (chrBox) {
                await page.mouse.move(chrBox.x + chrBox.width / 2, chrBox.y + chrBox.height / 2);
                await sleep(250);
            }
            const startBtn = chrHeader.locator(nlsAttrSelector('.actions-container a', 'chronex.command.chronex.chronicle.startTracking.title')).first();
            if (await startBtn.isVisible()) {
                await startBtn.click();
                await sleep(1400);
            }

            await driver.openFile('src/app.ts');
            await sleep(500);

            await page.keyboard.press('Control+a');
            await page.keyboard.press('Backspace');
            await page.keyboard.insertText([
                "import { TimeEngine } from '@core/engine';",
                "import { formatDuration } from '@utils/format';",
                "",
                "const SCALE_FACTOR = 2.0;",
                "",
                "export function runSimulation(steps: number): string {",
                "    const engine = new TimeEngine({ precision: 'ms' });",
                "    const start = Date.now();",
                "",
                "    for (let i = 0; i < steps; i++) {",
                "        engine.recordSnapshot(`step-${i}`, { value: i * SCALE_FACTOR });",
                "    }",
                "",
                "    const elapsed = Date.now() - start;",
                "    return `Completed ${steps} snapshots in ${formatDuration(elapsed)}`;",
                "}"
            ].join('\n'));
            await page.keyboard.press('Control+s');
            await sleep(1100);

            await page.keyboard.press('Control+a');
            await page.keyboard.press('Backspace');
            await page.keyboard.insertText([
                "import { TimeEngine } from '@core/engine';",
                "import { formatDuration } from '@utils/format';",
                "",
                "const SCALE_FACTOR = 2.5;",
                "const MAX_STEPS = 50_000;",
                "",
                "export function runSimulation(steps: number): string {",
                "    const safeSteps = Math.min(steps, MAX_STEPS);",
                "    const engine = new TimeEngine({ precision: 'ms' });",
                "    const start = Date.now();",
                "",
                "    for (let i = 0; i < safeSteps; i++) {",
                "        engine.recordSnapshot(`step-${i}`, { value: i * SCALE_FACTOR, ok: true });",
                "    }",
                "",
                "    const elapsed = Date.now() - start;",
                "    return `[Chronex] ${safeSteps} snapshots in ${formatDuration(elapsed)}`;",
                "}"
            ].join('\n'));
            await page.keyboard.press('Control+s');
            await sleep(1100);

            await driver.setPaneExpanded(nlsRe('chronex.views.chronex.chronicle.name'), false);
            const srcRow = page.locator('.pane-body .monaco-list-row', { hasText: 'src' }).first();
            if (await srcRow.isVisible()) {
                await srcRow.click();
                await sleep(350);
            }
            await driver.dismissToasts();
        },
        async run(page, driver) {
            const { cap, nlsRe } = driver.loc;
            await driver.setCaption(cap('tm_intro'));
            await sleep(450);

            await driver.setCaption(cap('tm_1'));
            const appRow = page.locator('.pane-body .monaco-list-row', { hasText: 'app.ts' }).first();
            await driver.clickLocator(appRow, { button: 'right', duration: 420, after: 450 });
            const historyItem = page.locator('.monaco-menu .action-label', { hasText: nlsRe('chronex.command.chronex.chronicle.showFileCurrentHistory.title') }).first();
            await driver.clickLocator(historyItem, { duration: 380, after: 1400 });

            await driver.findWebviewFrame('#diff-header', 15000);
            await sleep(900);

            await driver.setCaption(cap('tm_2'));
            await driver.clickInWebview('#prev-commit', { duration: 450, after: 1100 });
            await driver.clickInWebview('#next-commit', { duration: 380, after: 1100 });

            await driver.setCaption(cap('tm_3'));
            await driver.clickInWebview('#diff-mode-hint', { duration: 450, after: 1300 });

            await driver.setCaption(cap('tm_4'));
            await driver.clickInWebview('#diff-mode-hint', { duration: 380, after: 1100 });

            await driver.setCaption(cap('tm_5'));
            await driver.clickInWebview('#diff-mode-hint', { duration: 380, after: 1100 });
        }
    },

    ai_mode_evolution_map: {
        async setup(page, driver, workspaceDir) {
            const { nlsRe, nlsAttrSelector } = driver.loc;
            const chronexTab = page.locator('.activitybar .action-item a[aria-label*="Chronex"]').first();
            await chronexTab.waitFor({ state: 'visible', timeout: 15000 });
            await chronexTab.click();
            await sleep(700);
            await driver.setPaneExpanded(nlsRe('chronex.views.chronex.workshop.name'), false);
            await driver.setPaneExpanded(nlsRe('chronex.views.chronex.name'), false);
            await driver.setPaneExpanded(nlsRe('chronex.views.chronex.chronicle.name'), true);

            const chrHeader = page.locator('.pane-header', { hasText: nlsRe('chronex.views.chronex.chronicle.name') }).first();
            const chrBox = await chrHeader.boundingBox();
            if (chrBox) {
                await page.mouse.move(chrBox.x + chrBox.width / 2, chrBox.y + chrBox.height / 2);
                await sleep(250);
            }
            const startBtn = chrHeader.locator(nlsAttrSelector('.actions-container a', 'chronex.command.chronex.chronicle.startTracking.title')).first();
            if (await startBtn.isVisible()) {
                await startBtn.click();
                await sleep(1600);
            }

            // Record baseline Episode 1 for BOTH src/app.ts & src/core/engine.ts so the AI edit creates Episode 2 (MODIFIED with real inline diffs!)
            fs.writeFileSync(path.join(workspaceDir, 'src', 'app.ts'), [
                "import { TimeEngine } from '@core/engine';",
                "import { formatDuration } from '@utils/format';",
                "",
                "export function runSimulation(steps: number): string {",
                "    const engine = new TimeEngine({ precision: 'ms' });",
                "    const start = Date.now();",
                "",
                "    for (let i = 0; i < steps; i++) {",
                "        engine.recordSnapshot(`step-${i}`, { value: i * 1.5 });",
                "    }",
                "",
                "    const elapsed = Date.now() - start;",
                "    return `Completed ${steps} snapshots in ${formatDuration(elapsed)}`;",
                "}"
            ].join('\n'), 'utf8');

            fs.writeFileSync(path.join(workspaceDir, 'src', 'core', 'engine.ts'), [
                "export interface EngineOptions {",
                "    precision: 'ms' | 'sec';",
                "}",
                "",
                "export class TimeEngine {",
                "    private snapshots = new Map<string, unknown>();",
                "",
                "    constructor(private readonly options: EngineOptions) {}",
                "",
                "    public recordSnapshot(id: string, payload: unknown): void {",
                "        this.snapshots.set(id, payload);",
                "    }",
                "",
                "    public getSnapshotCount(): number {",
                "        return this.snapshots.size;",
                "    }",
                "}"
            ].join('\n'), 'utf8');
            // Wait for AI debounce (400ms) + episodeEndDelay (800ms) so Episode 1 closes cleanly before recording starts
            await sleep(2000);

            // Open src/app.ts and WAIT until its code is visibly rendered in the editor (never blank!)
            await driver.openFile('src/app.ts');
            try {
                await page.locator('.view-lines', { hasText: 'runSimulation' }).first().waitFor({ state: 'visible', timeout: 10000 });
            } catch {
                await driver.openFile('src/app.ts');
                await page.locator('.view-lines', { hasText: 'runSimulation' }).first().waitFor({ state: 'visible', timeout: 10000 });
            }
            await sleep(450);
            await driver.dismissToasts();
        },
        async run(page, driver, workspaceDir) {
            const { cap, nlsRe, nlsAttrSelector } = driver.loc;
            await driver.setCaption(cap('ai_intro'));
            await sleep(600);

            await driver.setCaption(cap('ai_1'));
            const chrHeader = page.locator('.pane-header', { hasText: nlsRe('chronex.views.chronex.chronicle.name') }).first();
            const chrBox = await chrHeader.boundingBox();
            if (chrBox) {
                await driver.smoothMove(chrBox.x + chrBox.width / 2, chrBox.y + chrBox.height / 2, 420);
                await sleep(250);
            }
            // AI Mode is enabled by default in v0.1.3+; click enable only if currently disabled, otherwise highlight active AI icon
            const aiEnableBtn = chrHeader.locator(nlsAttrSelector('.actions-container a', 'chronex.command.chronex.aiMode.enable.title')).first();
            if (await aiEnableBtn.isVisible().catch(() => false)) {
                await driver.clickLocator(aiEnableBtn, { duration: 380, after: 650 });
            } else {
                const aiActiveBtn = chrHeader.locator(nlsAttrSelector('.actions-container a', 'chronex.command.chronex.aiMode.disable.title')).first();
                if (await aiActiveBtn.isVisible().catch(() => false)) {
                    const ab = await aiActiveBtn.boundingBox();
                    if (ab) await driver.smoothMove(ab.x + ab.width / 2, ab.y + ab.height / 2, 380);
                }
                await sleep(650);
            }
            await driver.dismissToasts();

            await driver.setCaption(cap('ai_2'));
            await sleep(350);
            fs.writeFileSync(path.join(workspaceDir, 'src', 'app.ts'), [
                "import { TimeEngine } from '@core/engine';",
                "import { formatDuration } from '@utils/format';",
                "",
                cap('ai_comment'),
                "export function runSimulation(steps: number): string {",
                "    const engine = new TimeEngine({ precision: 'ms' });",
                "    const start = performance.now();",
                "",
                "    for (let i = 0; i < steps; i++) {",
                "        engine.recordSnapshot(`step-${i}`, { value: i * 2.5, aiOptimized: true });",
                "    }",
                "",
                "    const elapsed = Math.round(performance.now() - start);",
                "    return `[AI Batch] Completed ${steps} snapshots in ${formatDuration(elapsed)}`;",
                "}"
            ].join('\n'), 'utf8');

            fs.writeFileSync(path.join(workspaceDir, 'src', 'core', 'engine.ts'), [
                "export interface EngineOptions {",
                "    precision: 'ms' | 'sec';",
                "    maxCacheSize?: number;",
                "}",
                "",
                "export class TimeEngine {",
                "    private snapshots = new Map<string, unknown>();",
                "",
                "    constructor(private readonly options: EngineOptions) {}",
                "",
                "    public recordSnapshot(id: string, payload: unknown): void {",
                "        if (this.options.maxCacheSize && this.snapshots.size >= this.options.maxCacheSize) {",
                "            this.snapshots.clear();",
                "        }",
                "        this.snapshots.set(id, payload);",
                "    }",
                "",
                "    public getSnapshotCount(): number {",
                "        return this.snapshots.size;",
                "    }",
                "}"
            ].join('\n'), 'utf8');
            // Wait for AI debounce (400ms) + episodeEndDelay (800ms) + visible live editor update
            await sleep(2000);

            await driver.setCaption(cap('ai_3'));
            if (chrBox) {
                await driver.smoothMove(chrBox.x + chrBox.width / 2, chrBox.y + chrBox.height / 2, 380);
                await sleep(180);
            }
            const mapBtn = chrHeader.locator(nlsAttrSelector('.actions-container a', 'chronex.command.chronex.showEvolutionMap.title')).first();
            await driver.clickLocator(mapBtn, { duration: 350, after: 1200 });

            const { frame: evoFrame } = await driver.findWebviewFrame('#metro-map-container, #main-canvas', 15000);
            await sleep(500);

            // Wait until Episode 2 (MODIFIED) exists in the metro navigator; click refresh if needed
            let epCount = 0;
            const epDeadline = Date.now() + 10000;
            while (Date.now() < epDeadline) {
                epCount = await evoFrame.locator('.metro-node.EPISODE_START').count();
                if (epCount >= 2) break;
                const refBtn = evoFrame.locator('#refresh-btn').first();
                if (await refBtn.isVisible().catch(() => false)) {
                    await refBtn.click().catch(() => {});
                }
                await sleep(650);
            }

            if (epCount > 0) {
                const lastEp = evoFrame.locator('.metro-node.EPISODE_START').nth(epCount - 1);
                const lastBox = await lastEp.boundingBox();
                if (lastBox) {
                    await driver.smoothClick(lastBox.x + lastBox.width / 2, lastBox.y + lastBox.height / 2, { duration: 420, after: 1100 });
                }
            }

            // Expand both modified file cards to reveal collapsible TimeEngine class + modified runSimulation with diff icon
            const fileTitles = evoFrame.locator('.canvas-layer.active .file-group .file-title');
            try {
                await fileTitles.first().waitFor({ state: 'visible', timeout: 8000 });
                await sleep(450);
                const count = Math.min(2, await fileTitles.count());
                for (let i = 0; i < count; i++) {
                    const box = await fileTitles.nth(i).boundingBox();
                    if (box) {
                        await driver.smoothClick(box.x + Math.min(40, box.width / 2), box.y + box.height / 2, { duration: 450, after: 750 });
                    }
                }
            } catch {}

            // Click the inline diff button on modified runSimulation / recordSnapshot to showcase crisp red/green inline diff!
            const diffBtn = evoFrame.locator('.canvas-layer.active .entity-diff-btn').first();
            if (await diffBtn.isVisible().catch(() => false)) {
                const db = await diffBtn.boundingBox();
                if (db) {
                    await driver.setCaption(cap('ai_4'));
                    await driver.smoothClick(db.x + db.width / 2, db.y + db.height / 2, { duration: 420, after: 1100 });
                    const diffView = evoFrame.locator('.canvas-layer.active .diff-view').first();
                    const diffBox = await diffView.boundingBox().catch(() => null);
                    if (diffBox) {
                        await driver.smoothMove(diffBox.x + diffBox.width / 2, diffBox.y + diffBox.height / 2, 320);
                        await page.keyboard.down('Control');
                        await page.mouse.wheel(0, 120);
                        await sleep(350);
                        await page.mouse.wheel(0, -120);
                        await page.keyboard.up('Control');
                        await sleep(600);
                    }
                }
            }

            await driver.setCaption(cap('ai_done'));
            await driver.smoothMove(720, 360, 480);
            await sleep(700);
        }
    },

    call_flow_focus: {
        async setup(page, driver, workspaceDir) {
            const { nlsRe, nlsAttrSelector } = driver.loc;
            const chronexTab = page.locator('.activitybar .action-item a[aria-label*="Chronex"]').first();
            await chronexTab.waitFor({ state: 'visible', timeout: 15000 });
            await chronexTab.click();
            await sleep(700);
            await driver.setPaneExpanded(nlsRe('chronex.views.chronex.workshop.name'), false);
            await driver.setPaneExpanded(nlsRe('chronex.views.chronex.name'), false);
            await driver.setPaneExpanded(nlsRe('chronex.views.chronex.chronicle.name'), true);

            const chrHeader = page.locator('.pane-header', { hasText: nlsRe('chronex.views.chronex.chronicle.name') }).first();
            const chrBox = await chrHeader.boundingBox();
            if (chrBox) {
                await page.mouse.move(chrBox.x + chrBox.width / 2, chrBox.y + chrBox.height / 2);
                await sleep(250);
            }
            const startBtn = chrHeader.locator(nlsAttrSelector('.actions-container a', 'chronex.command.chronex.chronicle.startTracking.title')).first();
            if (await startBtn.isVisible()) {
                await startBtn.click();
                await sleep(1600);
            }

            // Write ALL multi-folder files AFTER tracking starts so AI Mode captures every folder in Episode 1:
            // bootstrapApp -> runSimulation -> (TimeEngine.recordSnapshot -> evictOldest), formatDuration, buildSummary
            // plus unrelated analytics & docs folders to showcase collapsed folders staying collapsed in Overlay!
            fs.writeFileSync(path.join(workspaceDir, 'src', 'utils', 'format.ts'), [
                "export function formatDuration(ms: number): string {",
                "    if (ms < 1000) {",
                "        return `${ms}ms`;",
                "    }",
                "    return `${(ms / 1000).toFixed(2)}s`;",
                "}",
                "",
                "export function buildSummary(steps: number, elapsedMs: number): string {",
                "    return `Completed ${steps} snapshots in ${formatDuration(elapsedMs)}`;",
                "}"
            ].join('\n'), 'utf8');

            fs.writeFileSync(path.join(workspaceDir, 'src', 'core', 'engine.ts'), [
                "export interface EngineOptions {",
                "    precision: 'ms' | 'sec';",
                "    maxCacheSize?: number;",
                "}",
                "",
                "export class TimeEngine {",
                "    private snapshots = new Map<string, unknown>();",
                "",
                "    constructor(private readonly options: EngineOptions) {}",
                "",
                "    public recordSnapshot(id: string, payload: unknown): void {",
                "        if (this.options.maxCacheSize && this.snapshots.size >= this.options.maxCacheSize) {",
                "            this.evictOldest();",
                "        }",
                "        this.snapshots.set(id, payload);",
                "    }",
                "",
                "    public evictOldest(): void {",
                "        const firstKey = this.snapshots.keys().next().value;",
                "        if (firstKey !== undefined) {",
                "            this.snapshots.delete(firstKey);",
                "        }",
                "    }",
                "",
                "    public getSnapshotCount(): number {",
                "        return this.snapshots.size;",
                "    }",
                "}"
            ].join('\n'), 'utf8');

            fs.writeFileSync(path.join(workspaceDir, 'src', 'app.ts'), [
                "import { TimeEngine } from '@core/engine';",
                "import { buildSummary, formatDuration } from '@utils/format';",
                "",
                "export function bootstrapApp(): string {",
                "    return runSimulation(500);",
                "}",
                "",
                "export function runSimulation(steps: number): string {",
                "    const engine = new TimeEngine({ precision: 'ms', maxCacheSize: 1000 });",
                "    const start = performance.now();",
                "",
                "    for (let i = 0; i < steps; i++) {",
                "        engine.recordSnapshot(`step-${i}`, { value: i * 2.5, tracked: true });",
                "    }",
                "",
                "    const elapsed = Math.round(performance.now() - start);",
                "    const label = formatDuration(elapsed);",
                "    return `${label} · ${buildSummary(steps, elapsed)}`;",
                "}"
            ].join('\n'), 'utf8');

            fs.writeFileSync(path.join(workspaceDir, 'analytics', 'pipeline.py'), [
                "def load_metrics(path: str) -> list:",
                "    return [path]",
                "",
                "def summarize_batch(items: list) -> int:",
                "    return len(items)"
            ].join('\n'), 'utf8');

            fs.writeFileSync(path.join(workspaceDir, 'docs', 'architecture.md'), [
                "# Chronex Demo Architecture",
                "",
                "Tracks, Checkpoints, and Evolution Map Call Flow."
            ].join('\n'), 'utf8');

            await sleep(2000);

            // Open Evolution Map & close sidebar for full widescreen Focus showcase
            const mapBtn = chrHeader.locator(nlsAttrSelector('.actions-container a', 'chronex.command.chronex.showEvolutionMap.title')).first();
            await mapBtn.click();
            await sleep(1200);
            await page.keyboard.press('Control+b');
            await sleep(500);

            const { frame: evoFrame } = await driver.findWebviewFrame('#metro-map-container, #main-canvas', 15000);
            let nodeCount = 0;
            const epDeadline = Date.now() + 9000;
            while (Date.now() < epDeadline) {
                nodeCount = await evoFrame.locator('.metro-node.EPISODE_START').count();
                if (nodeCount >= 1) break;
                const refBtn = evoFrame.locator('#refresh-btn').first();
                if (await refBtn.isVisible().catch(() => false)) {
                    await refBtn.click().catch(() => {});
                }
                await sleep(600);
            }
            if (nodeCount > 0) {
                await evoFrame.locator('.metro-node.EPISODE_START').nth(nodeCount - 1).click();
                await sleep(1000);
            }

            // Collapse non-flow folders (analytics, docs) AND one flow folder (src/utils) so Overlay shows:
            // - unrelated collapsed folders stay collapsed & dimmed
            // - flow-linked collapsed folder (src/utils) auto-expands cleanly with zero overlaps!
            for (const folderName of ['analytics', 'docs', 'src/utils']) {
                const collapseBtn = evoFrame.locator(`.canvas-layer.active .folder-container[data-folder-path="${folderName}"] .folder-collapse-btn`).first();
                if (await collapseBtn.isVisible().catch(() => false)) {
                    await collapseBtn.click().catch(() => {});
                    await sleep(150);
                }
            }
            // Expand src/app.ts card so runSimulation's ◎ Focus button is immediately visible
            const appHeader = evoFrame.locator('.canvas-layer.active .file-group[data-file-path="src/app.ts"] .file-header').first();
            if (await appHeader.isVisible().catch(() => false)) {
                await appHeader.click().catch(() => {});
                await sleep(450);
            }
            // Refit view cleanly
            const fitBtn = evoFrame.locator('#fit-view').first();
            if (await fitBtn.isVisible().catch(() => false)) {
                await fitBtn.click().catch(() => {});
                await sleep(450);
            }
            await driver.dismissToasts();
        },
        async run(page, driver) {
            const { cap } = driver.loc;
            const { frame: evoFrame } = await driver.findWebviewFrame('#main-canvas', 15000);

            await driver.setCaption(cap('cf_intro'));
            await sleep(900);

            // 1. Click ◎ Focus Call Flow on runSimulation -> Overlay auto-zooms to flow elements across src, src/core & src/utils!
            await driver.setCaption(cap('cf_1'));
            const focusBtn = evoFrame.locator('.canvas-layer.active .entity-focus-btn[data-entity-label="runSimulation"]').first();
            await focusBtn.waitFor({ state: 'visible', timeout: 8000 });
            const fBox = await focusBtn.boundingBox();
            if (fBox) {
                await driver.smoothClick(fBox.x + fBox.width / 2, fBox.y + fBox.height / 2, { duration: 480, after: 1700 });
            }

            // 2. Switch to Isolate Flow -> clean 3-column Callers (bootstrapApp) -> Focus (runSimulation) -> Callees (recordSnapshot, formatDuration, buildSummary)
            await driver.setCaption(cap('cf_2'));
            const isoBtn = evoFrame.locator('#call-flow-bar [data-flow-mode="isolate"]').first();
            await isoBtn.waitFor({ state: 'visible', timeout: 8000 });
            const isoBox = await isoBtn.boundingBox();
            if (isoBox) {
                await driver.smoothClick(isoBox.x + isoBox.width / 2, isoBox.y + isoBox.height / 2, { duration: 450, after: 1500 });
            }

            // 3. Switch to Chain (depth 3 -> adds evictOldest L2!) & click a callee card to expand full highlighted code
            await driver.setCaption(cap('cf_3'));
            const chainBtn = evoFrame.locator('#call-flow-bar [data-flow-depth="3"]').first();
            const chBox = await chainBtn.boundingBox();
            if (chBox) {
                await driver.smoothClick(chBox.x + chBox.width / 2, chBox.y + chBox.height / 2, { duration: 420, after: 1100 });
            }
            const calleeCard = evoFrame.locator('.canvas-layer.active .entity-item.flow-callee').first();
            if (await calleeCard.isVisible().catch(() => false)) {
                const cBox = await calleeCard.boundingBox();
                if (cBox) {
                    await driver.smoothClick(cBox.x + Math.min(80, cBox.width / 2), cBox.y + Math.min(28, cBox.height / 2), { duration: 420, after: 1200 });
                    await driver.smoothClick(cBox.x + Math.min(80, cBox.width / 2), cBox.y + Math.min(28, cBox.height / 2), { duration: 280, after: 400 });
                }
            }

            // 4. Switch back to Overlay, drag the Focus Bar & resize narrow (3 rows) <-> wide (1 row)
            await driver.setCaption(cap('cf_4'));
            const ovBtn = evoFrame.locator('#call-flow-bar [data-flow-mode="overlay"]').first();
            const ovBox = await ovBtn.boundingBox();
            if (ovBox) {
                await driver.smoothClick(ovBox.x + ovBox.width / 2, ovBox.y + ovBox.height / 2, { duration: 420, after: 1200 });
            }

            const dragHandle = evoFrame.locator('#call-flow-bar .flow-bar-drag-handle').first();
            const dBox = await dragHandle.boundingBox();
            if (dBox) {
                await driver.smoothDrag(dBox.x + dBox.width / 2, dBox.y + dBox.height / 2, Math.max(310, dBox.x - 40), dBox.y + 42, { moveDuration: 340, dragDuration: 480, after: 300 });
            }

            const eResize = evoFrame.locator('#call-flow-bar .flow-bar-resize-handle.resize-e').first();
            const rBox = await eResize.boundingBox();
            if (rBox) {
                await driver.smoothDrag(rBox.x + rBox.width / 2, rBox.y + rBox.height / 2, rBox.x - 520, rBox.y + rBox.height / 2, { moveDuration: 300, dragDuration: 550, after: 700 });
                const rBox2 = await eResize.boundingBox();
                if (rBox2) {
                    await driver.smoothMove(rBox2.x + rBox2.width / 2, rBox2.y + rBox2.height / 2, 260);
                    await page.mouse.dblclick(rBox2.x + rBox2.width / 2, rBox2.y + rBox2.height / 2);
                    await sleep(750);
                }
            }

            // 5. Exit Flow -> clean restore to user's saved folder layout & collapsed states
            await driver.setCaption(cap('cf_done'));
            const clearBtn = evoFrame.locator('#flow-clear-btn').first();
            const clBox = await clearBtn.boundingBox();
            if (clBox) {
                await driver.smoothClick(clBox.x + clBox.width / 2, clBox.y + clBox.height / 2, { duration: 420, after: 1200 });
            }
        }
    },

    tracks_and_checkpoints: {
        async setup(page, driver) {
            const { nlsRe, nlsAttrSelector } = driver.loc;
            const chronexTab = page.locator('.activitybar .action-item a[aria-label*="Chronex"]').first();
            await chronexTab.waitFor({ state: 'visible', timeout: 15000 });
            await chronexTab.click();
            await sleep(700);
            await driver.setPaneExpanded(nlsRe('chronex.views.chronex.workshop.name'), false);
            await driver.setPaneExpanded(nlsRe('chronex.views.chronex.name'), false);
            await driver.setPaneExpanded(nlsRe('chronex.views.chronex.chronicle.name'), true);

            const chrHeader = page.locator('.pane-header', { hasText: nlsRe('chronex.views.chronex.chronicle.name') }).first();
            const chrBox = await chrHeader.boundingBox();
            if (chrBox) {
                await page.mouse.move(chrBox.x + chrBox.width / 2, chrBox.y + chrBox.height / 2);
                await sleep(250);
            }
            const startBtn = chrHeader.locator(nlsAttrSelector('.actions-container a', 'chronex.command.chronex.chronicle.startTracking.title')).first();
            if (await startBtn.isVisible()) {
                await startBtn.click();
                await sleep(1400);
            }
            await driver.openFile('src/core/engine.ts');
            await sleep(500);
            await page.keyboard.press('End');
            await page.keyboard.press('Space');
            await page.keyboard.press('Backspace');
            await page.keyboard.press('Control+s');
            await sleep(1200);
            await driver.dismissToasts();
        },
        async run(page, driver) {
            const { cap, nlsRe, nlsAttrSelector } = driver.loc;
            await driver.setCaption(cap('tc_intro'));
            await sleep(450);

            await driver.setCaption(cap('tc_1'));
            const chrHeader = page.locator('.pane-header', { hasText: nlsRe('chronex.views.chronex.chronicle.name') }).first();
            const chrBox = await chrHeader.boundingBox();
            if (chrBox) {
                await driver.smoothMove(chrBox.x + chrBox.width / 2, chrBox.y + chrBox.height / 2, 420);
                await sleep(250);
            }
            const newTrackBtn = chrHeader.locator(nlsAttrSelector('.actions-container a', 'chronex.command.chronex.chronicle.createTrack.title')).first();
            await driver.clickLocator(newTrackBtn, { duration: 380, after: 450 });

            const quickInput = page.locator('.quick-input-widget input.input').first();
            await quickInput.waitFor({ state: 'visible', timeout: 10000 });
            await driver.smoothType('exp/fast-algorithm', 28);
            await sleep(300);
            await page.keyboard.press('Enter');
            await sleep(900);
            if (await quickInput.isVisible()) {
                await page.keyboard.press('Enter');
                await sleep(700);
            }

            await driver.setCaption(cap('tc_2'));
            const snapLine = page.locator('.view-lines .view-line', { hasText: 'this.snapshots.set' }).first();
            await driver.clickLocator(snapLine, { offsetX: 40, duration: 420, after: 200 });
            await page.keyboard.press('End');
            await page.keyboard.press('Enter');
            await driver.smoothType(cap('exp_comment'), 24);
            await page.keyboard.press('Control+s');
            await sleep(1000);

            await driver.setCaption(cap('tc_3'));
            if (chrBox) {
                await driver.smoothMove(chrBox.x + chrBox.width / 2, chrBox.y + chrBox.height / 2, 400);
                await sleep(250);
            }
            const cpBtn = chrHeader.locator(nlsAttrSelector('.actions-container a', 'chronex.command.chronex.createCheckpoint.title')).first();
            await driver.clickLocator(cpBtn, { duration: 380, after: 450 });
            if (await quickInput.isVisible()) {
                await driver.smoothType(cap('cp_name'), 26);
                await sleep(250);
                await page.keyboard.press('Enter');
                await sleep(500);
                if (await quickInput.isVisible()) {
                    await page.keyboard.press('Enter');
                    await sleep(600);
                }
            }

            await driver.setCaption(cap('tc_4'));
            const mainRow = page.locator('.pane-body .monaco-list-row', { hasText: /^main\b/i }).first();
            await driver.clickLocator(mainRow, { button: 'right', duration: 450, after: 450 });
            const switchItem = page.locator('.monaco-menu .action-label', { hasText: nlsRe('chronex.command.chronex.track.switchTrack.title') }).first();
            await driver.clickLocator(switchItem, { duration: 380, after: 1400 });

            await driver.setCaption(cap('tc_done'));
            await sleep(900);
        }
    }
};

async function main() {
    const args = process.argv.slice(2);
    let target = 'all';
    let format = 'gif';
    let langArg = 'en';
    let skipExisting = false;
    let port = CDP_PORT;

    for (const a of args) {
        if (a.startsWith('--format=')) format = a.slice('--format='.length);
        else if (a.startsWith('--lang=')) langArg = a.slice('--lang='.length);
        else if (a.startsWith('--port=')) port = parseInt(a.slice('--port='.length), 10) || CDP_PORT;
        else if (a === '--skip-existing') skipExisting = true;
        else if (!a.startsWith('--')) target = a;
    }

    const names = target === 'all' ? Object.keys(SCENARIOS) : target.split(',');
    const langs = langArg === 'all' ? Object.keys(LANG_TO_VSCODE_LOCALE) : langArg.split(',');

    for (const lang of langs) {
        if (!LANG_TO_VSCODE_LOCALE[lang]) {
            console.error(`Unknown lang: ${lang}. Available: ${Object.keys(LANG_TO_VSCODE_LOCALE).join(', ')}`);
            process.exit(1);
        }
        for (const name of names) {
            if (!SCENARIOS[name]) {
                console.error(`Unknown scenario: ${name}. Available: ${Object.keys(SCENARIOS).join(', ')}`);
                process.exit(1);
            }
            let lastErr = null;
            for (let attempt = 1; attempt <= 2; attempt++) {
                try {
                    await runScenario(name, SCENARIOS[name], { format, lang, skipExisting, port });
                    lastErr = null;
                    break;
                } catch (err) {
                    lastErr = err;
                    console.warn(`[Record] Attempt ${attempt} failed for ${lang}/${name}: ${err.message}`);
                    await sleep(1500);
                }
            }
            if (lastErr) throw lastErr;
        }
    }
}

main().catch(err => {
    console.error(err);
    process.exit(1);
});
