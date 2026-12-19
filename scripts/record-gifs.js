#!/usr/bin/env node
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
const { spawn, execFileSync } = require('child_process');
const { chromium } = require('playwright-core');
const ffmpegPath = require('ffmpeg-static');

const REPO_ROOT = path.resolve(__dirname, '..');
const DEMO_SRC = path.join(REPO_ROOT, 'examples', 'demo-project');
const OUT_DIR = path.join(REPO_ROOT, 'media', 'gifs');
const WIDTH = 1280;
const HEIGHT = 720;
const CDP_PORT = 9333;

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
        for (const ch of text) {
            await page.keyboard.type(ch);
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
        await page.keyboard.press('Control+p');
        await sleep(260);
        await page.keyboard.type(relPath);
        await sleep(450);
        await page.keyboard.press('Enter');
        await sleep(650);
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

    return { setCaption, smoothMove, smoothClick, clickLocator, smoothType, runCommand, openFile, findWebviewFrame, clickInWebview, setPaneExpanded, dismissToasts };
}

function buildGifFromFrames(frames, framesDir, gifPath) {
    if (frames.length === 0) {
        throw new Error('No frames captured!');
    }
    fs.mkdirSync(path.dirname(gifPath), { recursive: true });
    // Build ffmpeg concat list with real frame durations for smooth timing
    const concatLines = [];
    for (let i = 0; i < frames.length; i++) {
        const file = frames[i].file.replace(/\\/g, '/');
        const nextTs = i < frames.length - 1 ? frames[i + 1].ts : frames[i].ts + 120;
        const durSec = Math.max(0.05, Math.min(1.2, (nextTs - frames[i].ts) / 1000));
        concatLines.push(`file '${file}'`);
        concatLines.push(`duration ${durSec.toFixed(3)}`);
    }
    concatLines.push(`file '${frames[frames.length - 1].file.replace(/\\/g, '/')}'`);
    const listPath = path.join(framesDir, 'frames.txt');
    fs.writeFileSync(listPath, concatLines.join('\n'), 'utf8');

    const palettePath = path.join(framesDir, 'palette.png');
    const vf = 'fps=15,scale=1120:-1:flags=lanczos';

    execFileSync(ffmpegPath, [
        '-y', '-f', 'concat', '-safe', '0', '-i', listPath,
        '-vf', `${vf},palettegen=stats_mode=diff`,
        palettePath
    ], { stdio: 'inherit' });

    execFileSync(ffmpegPath, [
        '-y', '-f', 'concat', '-safe', '0', '-i', listPath, '-i', palettePath,
        '-lavfi', `${vf} [x]; [x][1:v] paletteuse=dither=bayer:bayer_scale=3:diff_mode=rectangle`,
        gifPath
    ], { stdio: 'inherit' });
}

async function runScenario(name, scenarioDef) {
    const scenarioFn = typeof scenarioDef === 'function' ? scenarioDef : scenarioDef.run;
    const setupFn = typeof scenarioDef === 'object' && scenarioDef.setup ? scenarioDef.setup : null;
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `chronex-gif-${name}-`));
    const workspaceDir = path.join(tmpRoot, 'workspace');
    const framesDir = path.join(tmpRoot, 'frames');
    const extDir = path.join(tmpRoot, 'extensions');
    fs.mkdirSync(framesDir, { recursive: true });
    fs.mkdirSync(extDir, { recursive: true });
    copyDirClean(DEMO_SRC, workspaceDir);
    const userDataDir = createTempUserData(tmpRoot, workspaceDir);
    const codeExe = findVsCodeExecutable();

    const cleanEnv = {};
    for (const [k, v] of Object.entries(process.env)) {
        if (!k.startsWith('VSCODE_') && !k.startsWith('ELECTRON_') && k !== 'NODE_OPTIONS') {
            cleanEnv[k] = v;
        }
    }

    console.log(`\n[Record] Launching native VS Code for "${name}"...`);
    const child = spawn(codeExe, [
        workspaceDir,
        `--extensionDevelopmentPath=${REPO_ROOT}`,
        `--user-data-dir=${userDataDir}`,
        `--extensions-dir=${extDir}`,
        `--remote-debugging-port=${CDP_PORT}`,
        '--disable-workspace-trust',
        '--skip-welcome',
        '--skip-release-notes',
        '--disable-updates',
        '--new-window'
    ], { env: cleanEnv, stdio: 'ignore' });

    let browser = null;
    const frames = [];

    try {
        await waitForCdpReady(CDP_PORT, 30000);
        console.log('[Record] CDP ready, connecting Playwright...');
        browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);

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
        console.log('[Record] Workbench ready, sizing window and activating Chronex...');
        const cdp = await page.context().newCDPSession(page);

        // Resize OS window to exact 1280x720 via CDP Browser.setWindowBounds
        try {
            const { windowId } = await cdp.send('Browser.getWindowForTarget');
            await cdp.send('Browser.setWindowBounds', {
                windowId,
                bounds: { width: WIDTH, height: HEIGHT, windowState: 'normal' }
            });
        } catch (e) {
            console.warn('[Record] Could not setWindowBounds:', e.message);
        }

        await sleep(3000);
        await page.keyboard.press('Escape');
        await sleep(300);
        await installOverlay(page);
        const driver = createDriver(page);

        // Optional pre-recording setup (not captured in GIF)
        if (setupFn) {
            console.log(`[Record] Running pre-recording setup for "${name}"...`);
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

        console.log(`[Record] Running scenario "${name}"...`);
        await scenarioFn(page, driver, workspaceDir);
        await sleep(900);

        await cdp.send('Page.stopScreencast');
        console.log(`[Record] Captured ${frames.length} PNG frames.`);

        await page.keyboard.press('Control+s');
        await sleep(300);
    } finally {
        try { if (browser) await browser.close(); } catch {}
        try { child.kill(); } catch {}
        // Ensure child Code.exe tree on Windows is terminated cleanly
        if (child.pid) {
            try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
        }
        await sleep(600);
    }

    const outGif = path.join(OUT_DIR, `${name}.gif`);
    console.log(`[Record] Building optimized GIF -> ${outGif}...`);
    buildGifFromFrames(frames, framesDir, outGif);
    const sizeKb = (fs.statSync(outGif).size / 1024).toFixed(0);
    console.log(`[Record] SUCCESS: ${outGif} (${sizeKb} KB)`);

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
            await driver.setCaption('Chronex Margin Notes — Private notes on code lines (never in Git)');
            await sleep(600);

            // 1. Add Margin Note by clicking the "+" glyph in the editor gutter
            await driver.setCaption('1. Hover the gutter and click "+" to add a Margin Note on any line');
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
            await driver.smoothType('Benchmark 50k snapshots — keep O(n) memory', 26);
            await sleep(350);

            const saveBtn = reviewWidget.locator('.form-actions a.monaco-button, .form-actions button').first();
            await driver.clickLocator(saveBtn, { duration: 380, after: 850 });

            // 2. Collapse the note widget to keep the editor clean
            await driver.setCaption('2. Collapse notes anytime — a clean icon stays in the gutter');
            const collapseBtn = reviewWidget.locator('.head .action-label.codicon-chevron-up, .head a[aria-label*="Collapse"]').first();
            await driver.clickLocator(collapseBtn, { duration: 420, after: 800 });

            // 3. Add a second Margin Note via right-click context menu (move caption to top so menu is 100% visible)
            await driver.setCaption('3. Or right-click any line → "Add Margin Note at Cursor"', 'top');
            const recLine = page.locator('.view-lines .view-line', { hasText: 'engine.recordSnapshot' }).first();
            await driver.clickLocator(recLine, { offsetX: 160, button: 'right', duration: 450, after: 450 });

            const addNoteMenuItem = page.locator('.monaco-menu .action-label', { hasText: /Add Margin Note/i }).first();
            await addNoteMenuItem.waitFor({ state: 'visible', timeout: 10000 });
            const menuBox = await addNoteMenuItem.boundingBox();
            if (menuBox) {
                // Hover clearly on the menu item first so its highlight is unmistakably visible
                await driver.smoothMove(menuBox.x + menuBox.width / 2, menuBox.y + menuBox.height / 2, 420);
                await sleep(600);
                await driver.smoothClick(menuBox.x + menuBox.width / 2, menuBox.y + menuBox.height / 2, { duration: 100, after: 400 });
            } else {
                await driver.clickLocator(addNoteMenuItem, { duration: 420, after: 400 });
            }

            const quickInput = page.locator('.quick-input-widget input.input').first();
            await quickInput.waitFor({ state: 'visible', timeout: 10000 });
            await driver.setCaption('3. Type the note and press Enter', 'bottom');
            await driver.smoothType('Verify cdiff compression ratio here', 26);
            await sleep(350);
            await page.keyboard.press('Enter');
            await sleep(1000);

            // 4. Insert lines above — both collapsed & expanded notes shift automatically
            await driver.setCaption('4. Edit code above — Margin Notes shift automatically with their lines', 'bottom');
            const line1 = page.locator('.view-lines .view-line', { hasText: 'import { TimeEngine }' }).first();
            await driver.clickLocator(line1, { offsetX: 6, duration: 420, after: 200 });
            await page.keyboard.press('Home');
            await sleep(180);
            // Push imports down 2 lines first so typing comments never auto-comments the import line
            await page.keyboard.press('Enter');
            await page.keyboard.press('Enter');
            await page.keyboard.press('ArrowUp');
            await page.keyboard.press('ArrowUp');
            await sleep(180);
            await driver.smoothType('// Simulation entry point', 24);
            await page.keyboard.press('ArrowDown');
            await driver.smoothType('// Benchmarks snapshot performance', 24);
            await sleep(900);

            // 5. Click the first note in the compact Comments panel to jump & reopen it
            await driver.setCaption('5. Click any note in the Comments panel to jump straight to it', 'top');
            const firstPanelNote = page.locator('.part.panel .monaco-list-row', { hasText: 'Benchmark 50k snapshots' }).first();
            if (await firstPanelNote.isVisible()) {
                await driver.clickLocator(firstPanelNote, { duration: 480, after: 1100 });
            }

            await driver.setCaption('✓ Stored in .workshop — source code & Git stay 100% clean', 'top');
            await sleep(900);
        }
    },

    pro_explorer_links: {
        async setup(page, driver) {
            // Switch to Chronex sidebar and collapse Workshop & Chronicle BEFORE recording starts
            const chronexTab = page.locator('.activitybar .action-item a[aria-label*="Chronex"]').first();
            await chronexTab.waitFor({ state: 'visible', timeout: 15000 });
            await chronexTab.click();
            await sleep(700);

            for (const headerName of ['WORKSHOP', 'CHRONICLE']) {
                const hdr = page.locator('.pane-header', { hasText: new RegExp(headerName, 'i') }).first();
                if (await hdr.isVisible()) {
                    const expanded = await hdr.getAttribute('aria-expanded');
                    if (expanded === 'true') {
                        await hdr.click();
                        await sleep(250);
                    }
                }
            }
            // Dismiss any startup toast notification before recording starts
            await page.keyboard.press('Escape');
            await sleep(200);
            const closeToast = page.locator('.notifications-toasts .codicon-notifications-clear').first();
            if (await closeToast.isVisible()) {
                await closeToast.click();
                await sleep(200);
            }
            // Ensure Explorer pane is expanded
            const expHdr = page.locator('.pane-header', { hasText: /^EXPLORER/i }).first();
            if (await expHdr.isVisible()) {
                const expanded = await expHdr.getAttribute('aria-expanded');
                if (expanded === 'false') {
                    await expHdr.click();
                    await sleep(250);
                }
            }
            await sleep(300);
        },
        async run(page, driver) {
            await driver.setCaption('Chronex Pro Explorer — Multi-Language Collect & Remove Links');
            await sleep(450);

            // Expand src folder
            const srcRow = page.locator('.pane-body .monaco-list-row', { hasText: 'src' }).first();
            await driver.clickLocator(srcRow, { after: 600 });

            // 1. Click app.ts first so its imports are clearly visible in the editor
            await driver.setCaption('1. Open app.ts — notice its TypeScript @core/* and @utils/* imports');
            const appRow = page.locator('.pane-body .monaco-list-row', { hasText: 'app.ts' }).first();
            await driver.clickLocator(appRow, { after: 950 });

            // 2. Right-click app.ts -> Collect Links
            await driver.setCaption('2. Right-click → "Explorer: Collect Links" to gather all dependencies');
            await driver.clickLocator(appRow, { button: 'right', duration: 420, after: 450 });

            const collectMenuItem = page.locator('.monaco-menu .action-label', { hasText: /Collect Links|Собрать ссылки/i }).first();
            await driver.clickLocator(collectMenuItem, { duration: 380, after: 850 });

            // 3. Expand virtual links folder and click a resolved link file to open it
            await driver.setCaption('3. Expand app.ts. and click any linked file to jump straight to it');
            const linksFolder = page.locator('.pane-body .monaco-list-row', { hasText: 'app.ts.' }).first();
            await driver.clickLocator(linksFolder, { after: 800 });

            const linkedEngine = page.locator('.pane-body .monaco-list-row', { hasText: 'engine.ts' }).first();
            await driver.clickLocator(linkedEngine, { after: 1100 });

            // 4. Right-click the virtual links folder -> Remove Links
            await driver.setCaption('4. Clean up anytime: Right-click links folder → "Explorer: Remove Links"');
            await driver.clickLocator(linksFolder, { button: 'right', duration: 450, after: 450 });

            const removeMenuItem = page.locator('.monaco-menu .action-label', { hasText: /Remove Links|Удалить ссылки/i }).first();
            await driver.clickLocator(removeMenuItem, { duration: 380, after: 1100 });

            await driver.setCaption('✓ Virtual links removed — original files untouched');
            await sleep(800);
        }
    },

    notes_and_workshop: {
        async setup(page, driver) {
            const chronexTab = page.locator('.activitybar .action-item a[aria-label*="Chronex"]').first();
            await chronexTab.waitFor({ state: 'visible', timeout: 15000 });
            await chronexTab.click();
            await sleep(700);
            await driver.setPaneExpanded(/CHRONICLE/i, false);
            await driver.setPaneExpanded(/WORKSHOP/i, true);
            await driver.setPaneExpanded(/EXPLORER/i, true);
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
            await driver.setCaption('Chronex Workshop — Virtual Workbenches & Built-in Sidebar Notes');
            await sleep(450);

            // 1. Create a new Workbench in Workshop
            await driver.setCaption('1. Create a focused Workbench for your current feature');
            const wsHeader = page.locator('.pane-header', { hasText: /WORKSHOP/i }).first();
            const wsBox = await wsHeader.boundingBox();
            if (wsBox) {
                await driver.smoothMove(wsBox.x + wsBox.width / 2, wsBox.y + wsBox.height / 2, 420);
                await sleep(250);
            }
            const newWbBtn = wsHeader.locator('.actions-container a[aria-label*="New Workbench"], .actions-container a[aria-label*="Новый верстак"]').first();
            await driver.clickLocator(newWbBtn, { duration: 350, after: 400 });

            const quickInput = page.locator('.quick-input-widget input.input').first();
            await quickInput.waitFor({ state: 'visible', timeout: 10000 });
            await driver.smoothType('Simulation Feature', 28);
            await sleep(300);
            await page.keyboard.press('Enter');
            await sleep(700);

            // 2. Add app.ts to the Workbench from Explorer
            await driver.setCaption('2. Add files to your Workbench without moving them on disk');
            const appRow = page.locator('.pane-body .monaco-list-row', { hasText: 'app.ts' }).first();
            await driver.clickLocator(appRow, { button: 'right', duration: 420, after: 420 });
            const addWsItem = page.locator('.monaco-menu .action-label', { hasText: /Add\/Remove from Workshop|Добавить в Мастерскую/i }).first();
            await driver.clickLocator(addWsItem, { duration: 380, after: 450 });
            // If a QuickPick asks which workbench to add to, confirm the first one
            if (await quickInput.isVisible()) {
                await sleep(300);
                await page.keyboard.press('Enter');
                await sleep(500);
            }

            // 3. Create a Note inside the Workbench
            await driver.setCaption('3. Create a private Workshop Note and edit it right in the sidebar');
            if (wsBox) {
                await driver.smoothMove(wsBox.x + wsBox.width / 2, wsBox.y + wsBox.height / 2, 380);
                await sleep(250);
            }
            const newNoteBtn = wsHeader.locator('.actions-container a[aria-label*="New Note"], .actions-container a[aria-label*="Новая заметка"]').first();
            await driver.clickLocator(newNoteBtn, { duration: 350, after: 400 });
            await quickInput.waitFor({ state: 'visible', timeout: 10000 });
            await driver.smoothType('Release Checklist', 28);
            await sleep(280);
            await page.keyboard.press('Enter');
            await sleep(500);
            if (await quickInput.isVisible()) {
                await sleep(250);
                await page.keyboard.press('Enter');
                await sleep(500);
            }

            // Expand Simulation Feature if collapsed, then click Release Checklist
            const wbRow = page.locator('.pane-body .monaco-list-row', { hasText: 'Simulation Feature' }).first();
            if (await wbRow.isVisible()) {
                const expanded = await wbRow.getAttribute('aria-expanded');
                if (expanded === 'false') {
                    await driver.clickLocator(wbRow, { duration: 350, after: 450 });
                }
            }
            const noteRow = page.locator('.pane-body .monaco-list-row', { hasText: 'Release Checklist' }).first();
            await driver.clickLocator(noteRow, { duration: 400, after: 900 });

            // Type directly into the sidebar Note webview editor (Monaco inside #editor-container)
            await driver.clickInWebview('#editor-container .view-lines', { duration: 420, after: 250 });
            await driver.smoothType('# Release Checklist', 26);
            await page.keyboard.press('Enter');
            await driver.smoothType('- [x] Profile 50k snapshots', 26);
            await page.keyboard.press('Enter');
            await driver.smoothType('- [ ] Benchmark cdiff speed', 26);
            await sleep(900);

            // 4. Right-click the note -> Open in Main Editor
            await driver.setCaption('4. Right-click any note → "Open in Main Editor" for full-screen editing');
            await driver.clickLocator(noteRow, { button: 'right', duration: 450, after: 450 });
            const openMainItem = page.locator('.monaco-menu .action-label', { hasText: /Open in Main Editor|Открыть в основном редакторе/i }).first();
            await driver.clickLocator(openMainItem, { duration: 380, after: 1200 });

            await driver.setCaption('✓ Code, files, and notes stay organized side-by-side');
            await sleep(800);
        }
    },

    time_machine_diff: {
        async setup(page, driver) {
            const chronexTab = page.locator('.activitybar .action-item a[aria-label*="Chronex"]').first();
            await chronexTab.waitFor({ state: 'visible', timeout: 15000 });
            await chronexTab.click();
            await sleep(700);
            await driver.setPaneExpanded(/WORKSHOP/i, false);
            await driver.setPaneExpanded(/EXPLORER/i, true);
            await driver.setPaneExpanded(/CHRONICLE/i, true);

            // Start Chronicle tracking before recording so we can seed 3 real commits
            const chrHeader = page.locator('.pane-header', { hasText: /CHRONICLE/i }).first();
            const chrBox = await chrHeader.boundingBox();
            if (chrBox) {
                await page.mouse.move(chrBox.x + chrBox.width / 2, chrBox.y + chrBox.height / 2);
                await sleep(250);
            }
            const startBtn = chrHeader.locator('.actions-container a[aria-label*="Start Chronicle Tracking"]').first();
            if (await startBtn.isVisible()) {
                await startBtn.click();
                await sleep(1400);
            }

            // Seed 3 real edits to src/app.ts so File History has rich colored diffs
            const wsSrcApp = path.join(path.dirname(await page.evaluate(() => '')), '');
            // Open src/app.ts and make 3 saved edits via VS Code editor
            await driver.openFile('src/app.ts');
            await sleep(500);

            // Edit 1: add a helper constant & change multiplier 1.5 -> 2.0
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

            // Edit 2: add batch logging and change return format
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

            // Expand src in Explorer and collapse Chronicle for a clean view
            await driver.setPaneExpanded(/CHRONICLE/i, false);
            const srcRow = page.locator('.pane-body .monaco-list-row', { hasText: 'src' }).first();
            if (await srcRow.isVisible()) {
                await srcRow.click();
                await sleep(350);
            }
            await driver.dismissToasts();
        },
        async run(page, driver) {
            await driver.setCaption('Chronex Time Machine — File History & 3-Mode Monaco Diff');
            await sleep(450);

            // 1. Open File History from Explorer context menu
            await driver.setCaption('1. Right-click any file → "Show file history"');
            const appRow = page.locator('.pane-body .monaco-list-row', { hasText: 'app.ts' }).first();
            await driver.clickLocator(appRow, { button: 'right', duration: 420, after: 450 });
            const historyItem = page.locator('.monaco-menu .action-label', { hasText: /Show file history|Показать историю файла/i }).first();
            await driver.clickLocator(historyItem, { duration: 380, after: 1400 });

            // Wait for File History webview to finish rendering Monaco Diff
            await driver.findWebviewFrame('#diff-header', 15000);
            await sleep(900);

            // 2. Step backward and forward through commits on the timeline
            await driver.setCaption('2. Travel through micro-commits with colored Monaco Diff highlights');
            await driver.clickInWebview('#prev-commit', { duration: 450, after: 1100 });
            await driver.clickInWebview('#next-commit', { duration: 380, after: 1100 });

            // 3. Cycle Diff panel size: 50% -> 100% -> hidden -> 50%
            // Click #diff-mode-hint on the right of #diff-header (avoiding #diff-nav-buttons in the center)
            await driver.setCaption('3. Click the Diff header to cycle view: 50% → 100% full screen');
            await driver.clickInWebview('#diff-mode-hint', { duration: 450, after: 1300 });

            await driver.setCaption('4. Click again to collapse Diff and inspect full file content');
            await driver.clickInWebview('#diff-mode-hint', { duration: 380, after: 1100 });

            await driver.setCaption('5. One more click brings Diff right back to 50%');
            await driver.clickInWebview('#diff-mode-hint', { duration: 380, after: 1100 });
        }
    },

    ai_mode_evolution_map: {
        async setup(page, driver, workspaceDir) {
            const chronexTab = page.locator('.activitybar .action-item a[aria-label*="Chronex"]').first();
            await chronexTab.waitFor({ state: 'visible', timeout: 15000 });
            await chronexTab.click();
            await sleep(700);
            await driver.setPaneExpanded(/WORKSHOP/i, false);
            await driver.setPaneExpanded(/EXPLORER/i, false);
            await driver.setPaneExpanded(/CHRONICLE/i, true);

            // Start Chronicle tracking before recording
            const chrHeader = page.locator('.pane-header', { hasText: /CHRONICLE/i }).first();
            const chrBox = await chrHeader.boundingBox();
            if (chrBox) {
                await page.mouse.move(chrBox.x + chrBox.width / 2, chrBox.y + chrBox.height / 2);
                await sleep(250);
            }
            const startBtn = chrHeader.locator('.actions-container a[aria-label*="Start Chronicle Tracking"]').first();
            if (await startBtn.isVisible()) {
                await startBtn.click();
                await sleep(1400);
            }
            // Seed initial baseline commit in main so AI edits produce a rich diff episode
            await driver.openFile('src/app.ts');
            await sleep(400);
            await page.keyboard.press('End');
            await page.keyboard.press('Space');
            await page.keyboard.press('Backspace');
            await page.keyboard.press('Control+s');
            await sleep(1400);
            await driver.dismissToasts();
        },
        async run(page, driver, workspaceDir) {
            await driver.setCaption('Chronex AI Mode & Evolution Map — Track AI Agent Edits Automatically');
            await sleep(450);

            // 1. Enable AI Mode (robot button in Chronicle header)
            await driver.setCaption('1. Toggle AI Mode — watches disk changes from AI agents with zero dialogs');
            const chrHeader = page.locator('.pane-header', { hasText: /CHRONICLE/i }).first();
            const chrBox = await chrHeader.boundingBox();
            if (chrBox) {
                await driver.smoothMove(chrBox.x + chrBox.width / 2, chrBox.y + chrBox.height / 2, 420);
                await sleep(250);
            }
            const aiBtn = chrHeader.locator('.actions-container a[aria-label*="Turn On AI Mode"], .actions-container a[aria-label*="Включить режим ИИ"]').first();
            await driver.clickLocator(aiBtn, { duration: 380, after: 700 });
            await driver.dismissToasts();

            // 2. Simulate an external AI agent editing 2 files directly on disk
            await driver.setCaption('2. External AI agent edits src/app.ts & src/core/engine.ts on disk...');
            await sleep(400);
            fs.writeFileSync(path.join(workspaceDir, 'src', 'app.ts'), [
                "import { TimeEngine } from '@core/engine';",
                "import { formatDuration } from '@utils/format';",
                "",
                "// AI-optimized batch simulation",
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
            // Wait for AI debounce (400ms) + episodeEndDelay (800ms) so the AI episode is finalized
            await sleep(2200);

            // 3. Open Evolution Map
            await driver.setCaption('3. Open Evolution Map to inspect every AI-committed episode visually');
            if (chrBox) {
                await driver.smoothMove(chrBox.x + chrBox.width / 2, chrBox.y + chrBox.height / 2, 420);
                await sleep(250);
            }
            const mapBtn = chrHeader.locator('.actions-container a[aria-label*="Show Evolution Map"], .actions-container a[aria-label*="Показать карту эволюции"]').first();
            await driver.clickLocator(mapBtn, { duration: 380, after: 1600 });

            // Wait for Evolution Map canvas/navigator to render
            await driver.findWebviewFrame('#metro-map-container, #main-canvas', 15000);
            await sleep(1200);

            // Click the latest episode node on the metro map
            try {
                const { frame } = await driver.findWebviewFrame('.metro-node', 8000);
                const nodes = frame.locator('.metro-node');
                const cnt = await nodes.count();
                if (cnt > 0) {
                    const lastBox = await nodes.nth(cnt - 1).boundingBox();
                    if (lastBox) {
                        await driver.smoothClick(lastBox.x + lastBox.width / 2, lastBox.y + lastBox.height / 2, { duration: 450, after: 1200 });
                    }
                }
            } catch {}

            // Click a diff button on a modified entity card and scroll its diff with Ctrl+Wheel
            try {
                await driver.clickInWebview('.entity-diff-btn', { duration: 450, after: 800, timeout: 5000 });
                const { locator: diffLoc } = await driver.findWebviewFrame('.diff-view', 4000);
                const diffBox = await diffLoc.boundingBox();
                if (diffBox) {
                    await driver.setCaption('4. Hold Ctrl + Wheel over any diff card to scroll smoothly');
                    await driver.smoothMove(diffBox.x + diffBox.width / 2, diffBox.y + diffBox.height / 2, 350);
                    await page.keyboard.down('Control');
                    await page.mouse.wheel(0, 140);
                    await sleep(350);
                    await page.mouse.wheel(0, -140);
                    await page.keyboard.up('Control');
                    await sleep(700);
                }
            } catch {
                await sleep(1200);
            }

            await driver.setCaption('✓ Every AI change is safely captured and inspectable');
            await sleep(800);
        }
    },

    tracks_and_checkpoints: {
        async setup(page, driver) {
            const chronexTab = page.locator('.activitybar .action-item a[aria-label*="Chronex"]').first();
            await chronexTab.waitFor({ state: 'visible', timeout: 15000 });
            await chronexTab.click();
            await sleep(700);
            await driver.setPaneExpanded(/WORKSHOP/i, false);
            await driver.setPaneExpanded(/EXPLORER/i, false);
            await driver.setPaneExpanded(/CHRONICLE/i, true);

            const chrHeader = page.locator('.pane-header', { hasText: /CHRONICLE/i }).first();
            const chrBox = await chrHeader.boundingBox();
            if (chrBox) {
                await page.mouse.move(chrBox.x + chrBox.width / 2, chrBox.y + chrBox.height / 2);
                await sleep(250);
            }
            const startBtn = chrHeader.locator('.actions-container a[aria-label*="Start Chronicle Tracking"]').first();
            if (await startBtn.isVisible()) {
                await startBtn.click();
                await sleep(1400);
            }
            await driver.openFile('src/core/engine.ts');
            await sleep(500);
            // Seed baseline commit in main so creating a branched track works immediately
            await page.keyboard.press('End');
            await page.keyboard.press('Space');
            await page.keyboard.press('Backspace');
            await page.keyboard.press('Control+s');
            await sleep(1200);
            await driver.dismissToasts();
        },
        async run(page, driver) {
            await driver.setCaption('Chronex Tracks & Checkpoints — Zero-Risk Experimentation');
            await sleep(450);

            // 1. Create a new experimental Track
            await driver.setCaption('1. Create an isolated Track "exp/fast-algorithm" without touching Git');
            const chrHeader = page.locator('.pane-header', { hasText: /CHRONICLE/i }).first();
            const chrBox = await chrHeader.boundingBox();
            if (chrBox) {
                await driver.smoothMove(chrBox.x + chrBox.width / 2, chrBox.y + chrBox.height / 2, 420);
                await sleep(250);
            }
            const newTrackBtn = chrHeader.locator('.actions-container a[aria-label*="Create New Track"], .actions-container a[aria-label*="Создать новый трек"]').first();
            await driver.clickLocator(newTrackBtn, { duration: 380, after: 450 });

            const quickInput = page.locator('.quick-input-widget input.input').first();
            await quickInput.waitFor({ state: 'visible', timeout: 10000 });
            await driver.smoothType('exp/fast-algorithm', 28);
            await sleep(300);
            await page.keyboard.press('Enter');
            await sleep(900);
            // If an optional description input pops up, press Enter
            if (await quickInput.isVisible()) {
                await page.keyboard.press('Enter');
                await sleep(700);
            }

            // 2. Edit src/core/engine.ts in the experimental track
            await driver.setCaption('2. Experiment freely in src/core/engine.ts');
            const snapLine = page.locator('.view-lines .view-line', { hasText: 'this.snapshots.set' }).first();
            await driver.clickLocator(snapLine, { offsetX: 40, duration: 420, after: 200 });
            await page.keyboard.press('End');
            await page.keyboard.press('Enter');
            await driver.smoothType('// Experimental O(1) fast-path cache', 24);
            await page.keyboard.press('Control+s');
            await sleep(1000);

            // 3. Create a Checkpoint
            await driver.setCaption('3. Save a Checkpoint on your experimental track');
            if (chrBox) {
                await driver.smoothMove(chrBox.x + chrBox.width / 2, chrBox.y + chrBox.height / 2, 400);
                await sleep(250);
            }
            const cpBtn = chrHeader.locator('.actions-container a[aria-label*="Create Checkpoint"], .actions-container a[aria-label*="Создать чекпоинт"]').first();
            await driver.clickLocator(cpBtn, { duration: 380, after: 450 });
            if (await quickInput.isVisible()) {
                await driver.smoothType('Fast cache prototype', 26);
                await sleep(250);
                await page.keyboard.press('Enter');
                await sleep(500);
                if (await quickInput.isVisible()) {
                    await page.keyboard.press('Enter');
                    await sleep(600);
                }
            }

            // 4. Switch back to main in 1 click -> code instantly reverts!
            await driver.setCaption('4. Switch back to "main" — workspace restores instantaneously');
            const mainRow = page.locator('.pane-body .monaco-list-row', { hasText: /^main\b/i }).first();
            await driver.clickLocator(mainRow, { button: 'right', duration: 450, after: 450 });
            const switchItem = page.locator('.monaco-menu .action-label', { hasText: /Switch to this Track|Переключиться на этот трек/i }).first();
            await driver.clickLocator(switchItem, { duration: 380, after: 1400 });

            await driver.setCaption('✓ Original code is back — your experiment stays safe on its track');
            await sleep(900);
        }
    }
};

async function main() {
    const target = process.argv[2] || 'all';
    const names = target === 'all' ? Object.keys(SCENARIOS) : [target];
    for (const name of names) {
        if (!SCENARIOS[name]) {
            console.error(`Unknown scenario: ${name}. Available: ${Object.keys(SCENARIOS).join(', ')}`);
            process.exit(1);
        }
        await runScenario(name, SCENARIOS[name]);
    }
}

main().catch(err => {
    console.error(err);
    process.exit(1);
});
