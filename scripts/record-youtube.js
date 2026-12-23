#!/usr/bin/env node
// scripts/record-youtube.js
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */
/**
 * Automated YouTube 1080p (16:9) + YouTube Shorts (9:16) recorder for Chronex.
 * Outputs to E:\chronex_youtube\:
 *   - 16x9/<id>.mp4       (1920x1080, 30fps, high-quality H.264)
 *   - shorts/<id>_short.mp4 (1080x1920, 30fps, vertical Short with title/CTA frame)
 *   - previews/<id>_sheet.png (2x2 keyframe sheet for visual QA)
 *
 * Uses larger VS Code fonts (window.zoomLevel: 1.2, editor.fontSize: 20, lineHeight: 30)
 * so UI elements and code are crisp and readable even on mobile screens.
 *
 * Usage:
 *   node scripts/record-youtube.js all
 *   node scripts/record-youtube.js 01_token_savings_context_health,02_ai_safety_net_rollback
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
const OUT_ROOT = 'E:\\chronex_youtube';
const OUT_16X9 = path.join(OUT_ROOT, '16x9');
const OUT_SHORTS = path.join(OUT_ROOT, 'shorts');
const OUT_PREVIEWS = path.join(OUT_ROOT, 'previews');
const LOGO_DATA_URI = 'data:image/png;base64,' + fs.readFileSync(path.join(REPO_ROOT, 'media', 'chronex_logo_clear.png')).toString('base64');

const CAPTURE_W = 1280;
const CAPTURE_H = 720;
const CDP_PORT = 9344;

function sleep(ms) {
    return new Promise(r => setTimeout(r, ms));
}

function findVsCodeExecutable() {
    const base = path.join(REPO_ROOT, '.vscode-test');
    const dirs = fs.readdirSync(base).filter(d => d.startsWith('vscode-win32')).sort().reverse();
    for (const d of dirs) {
        const exe = path.join(base, d, 'Code.exe');
        if (fs.existsSync(exe)) return exe;
    }
    throw new Error('VS Code test executable not found in .vscode-test');
}

function copyDirClean(src, dst) {
    fs.mkdirSync(dst, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
        if (['.chronicles', '.workshop', '.chronex', '.git', 'RECORDING_GUIDE.md'].includes(entry.name)) continue;
        const s = path.join(src, entry.name);
        const d = path.join(dst, entry.name);
        if (entry.isDirectory()) copyDirClean(s, d);
        else fs.copyFileSync(s, d);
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
        // Larger fonts & UI zoom specifically for YouTube / mobile readability
        'window.zoomLevel': 1.2,
        'editor.fontSize': 20,
        'editor.lineHeight': 30,
        'terminal.integrated.fontSize': 18,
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
    fs.writeFileSync(path.join(userDataDir, 'argv.json'), JSON.stringify({ locale: 'en' }, null, 2), 'utf8');
    return userDataDir;
}

async function waitForCdpReady(port, timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const ok = await new Promise((resolve) => {
            const req = http.get(`http://127.0.0.1:${port}/json/version`, res => {
                res.resume();
                resolve(res.statusCode === 200);
            });
            req.on('error', () => resolve(false));
            req.setTimeout(1000, () => { req.destroy(); resolve(false); });
        });
        if (ok) return;
        await sleep(300);
    }
    throw new Error(`CDP endpoint on port ${port} did not become ready`);
}

async function installYouTubeOverlay(page) {
    await page.evaluate((logoUri) => {
        if (document.getElementById('chx-yt-style')) return;
        const style = document.createElement('style');
        style.id = 'chx-yt-style';
        style.textContent = `
            #chx-yt-cursor {
                position: fixed; left: -100px; top: -100px; width: 28px; height: 28px;
                z-index: 999999; pointer-events: none;
                filter: drop-shadow(0 3px 6px rgba(0,0,0,0.85));
            }
            .chx-yt-ripple {
                position: fixed; width: 16px; height: 16px; border-radius: 50%;
                border: 3px solid #f59e0b; background: rgba(245, 158, 11, 0.30);
                transform: translate(-50%, -50%) scale(0.4);
                z-index: 999998; pointer-events: none;
                animation: chxYtRipple 0.55s ease-out forwards;
            }
            @keyframes chxYtRipple {
                0% { opacity: 1; transform: translate(-50%, -50%) scale(0.4); }
                100% { opacity: 0; transform: translate(-50%, -50%) scale(3.4); }
            }
            #chx-yt-caption {
                position: fixed; left: 50%; bottom: 26px; transform: translateX(-50%);
                max-width: 92%;
                padding: 12px 26px; border-radius: 6px;
                background: rgba(13, 17, 23, 0.94);
                border: 1.5px solid rgba(245, 158, 11, 0.78);
                color: #f8fafc;
                font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
                font-size: 20px; font-weight: 700; letter-spacing: 0.01em;
                box-shadow: 0 12px 36px rgba(0,0,0,0.75);
                z-index: 999997; pointer-events: none;
                opacity: 0; transition: opacity 0.22s ease;
                text-align: center;
            }
            #chx-yt-caption.visible { opacity: 1; }
            #chx-yt-caption.top { bottom: auto; top: 38px; }
            #chx-yt-card {
                position: fixed; inset: 0; z-index: 999996;
                background: radial-gradient(circle at 50% 30%, #1c212b 0%, #0d1117 75%);
                display: flex; flex-direction: column; align-items: center; justify-content: center;
                padding: 48px; text-align: center;
                font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
                opacity: 0; pointer-events: none; transition: opacity 0.3s ease;
            }
            #chx-yt-card.visible { opacity: 1; }
            #chx-yt-card .eyebrow {
                display: inline-block; padding: 6px 14px; border-radius: 4px;
                border: 1px solid rgba(245, 158, 11, 0.6);
                background: rgba(245, 158, 11, 0.14);
                color: #fbbf24; font-size: 16px; font-weight: 700;
                letter-spacing: 0.08em; text-transform: uppercase; margin-bottom: 22px;
            }
            #chx-yt-card h1 {
                margin: 0 0 18px; color: #f8fafc; font-size: 46px; font-weight: 800;
                line-height: 1.15; max-width: 980px;
            }
            #chx-yt-card p {
                margin: 0; color: #94a3b8; font-size: 22px; font-weight: 500; max-width: 820px; line-height: 1.45;
            }
            #chx-yt-card .brand-row {
                display: flex; align-items: center; gap: 16px; margin-bottom: 26px;
            }
            #chx-yt-card .brand-row img { width: 58px; height: 58px; object-fit: contain; }
            #chx-yt-card .brand-row span { color: #f8fafc; font-size: 30px; font-weight: 800; letter-spacing: 0.02em; }
            #chx-yt-card .cta-pill {
                margin-top: 28px; padding: 12px 28px; border-radius: 4px;
                background: #f59e0b; color: #0d1117; font-size: 22px; font-weight: 800;
            }
        `;
        document.head.appendChild(style);

        const cursor = document.createElement('div');
        cursor.id = 'chx-yt-cursor';
        const svgNS = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(svgNS, 'svg');
        svg.setAttribute('width', '28');
        svg.setAttribute('height', '28');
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
        caption.id = 'chx-yt-caption';
        document.body.appendChild(caption);

        const card = document.createElement('div');
        card.id = 'chx-yt-card';
        card.dataset.logo = logoUri;
        document.body.appendChild(card);
    }, LOGO_DATA_URI);
}

function createDriver(page) {
    let curX = 640;
    let curY = 360;

    async function showCard({ eyebrow = '', title = '', subtitle = '', cta = '', showBrand = false }) {
        await page.evaluate(([ey, ti, sub, c, sb]) => {
            const el = document.getElementById('chx-yt-card');
            if (!el) return;
            const logo = el.dataset.logo || '';
            el.replaceChildren();
            if (sb) {
                const br = document.createElement('div');
                br.className = 'brand-row';
                const img = document.createElement('img');
                img.src = logo;
                const sp = document.createElement('span');
                sp.textContent = 'Chronex';
                br.append(img, sp);
                el.appendChild(br);
            }
            if (ey) {
                const d = document.createElement('div');
                d.className = 'eyebrow';
                d.textContent = ey;
                el.appendChild(d);
            }
            if (ti) {
                const h = document.createElement('h1');
                const lines = ti.split(/<br\s*\/?>/i);
                lines.forEach((line, idx) => {
                    if (idx > 0) h.appendChild(document.createElement('br'));
                    h.appendChild(document.createTextNode(line));
                });
                el.appendChild(h);
            }
            if (sub) {
                const p = document.createElement('p');
                p.textContent = sub;
                el.appendChild(p);
            }
            if (c) {
                const pill = document.createElement('div');
                pill.className = 'cta-pill';
                pill.textContent = c;
                el.appendChild(pill);
            }
            el.classList.add('visible');
        }, [eyebrow, title, subtitle, cta, showBrand]);
    }

    async function hideCard() {
        await page.evaluate(() => {
            const el = document.getElementById('chx-yt-card');
            if (el) el.classList.remove('visible');
        });
    }

    async function setCaption(text, pos = 'bottom') {
        await page.evaluate(([t, p]) => {
            const el = document.getElementById('chx-yt-caption');
            if (!el) return;
            el.classList.toggle('top', p === 'top');
            if (!t) el.classList.remove('visible');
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
                const c = document.getElementById('chx-yt-cursor');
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
            r.className = 'chx-yt-ripple';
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
        await sleep(opts.after || 300);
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

    async function smoothType(text, delayMs = 30) {
        for (const ch of Array.from(text)) {
            await page.keyboard.insertText(ch);
            await sleep(delayMs);
        }
    }

    async function openFile(relPath) {
        await page.keyboard.press('Control+p');
        await sleep(320);
        await page.keyboard.type(relPath, { delay: 12 });
        await sleep(450);
        await page.keyboard.press('Enter');
        await sleep(800);
    }

    async function setPaneExpanded(titleRe, wantExpanded) {
        const header = page.locator('.pane-header', { hasText: titleRe }).first();
        if (!(await header.isVisible())) return;
        const expanded = (await header.getAttribute('aria-expanded')) === 'true';
        if (expanded !== wantExpanded) {
            await header.click();
            await sleep(350);
        }
    }

    async function dismissToasts() {
        await page.evaluate(() => {
            document.querySelectorAll('.notifications-toasts .codicon-notifications-clear, .notification-toast .codicon-close')
                .forEach(btn => btn.click());
        });
        await sleep(200);
    }

    async function findWebviewFrame(selector, timeoutMs = 15000) {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            for (const f of page.frames()) {
                try {
                    const loc = f.locator(selector).first();
                    if (await loc.isVisible()) return { frame: f, locator: loc };
                } catch {}
            }
            await sleep(250);
        }
        throw new Error(`Selector "${selector}" not found in webview frames`);
    }

    async function clickInWebview(selector, opts = {}) {
        const { frame, locator } = await findWebviewFrame(selector, opts.timeout || 15000);
        const box = await locator.boundingBox();
        if (!box) throw new Error(`Webview element "${selector}" has no bounding box`);
        const x = box.x + (opts.offsetX !== undefined ? opts.offsetX : box.width / 2);
        const y = box.y + (opts.offsetY !== undefined ? opts.offsetY : box.height / 2);
        await smoothClick(x, y, opts);
        return { frame, locator, box };
    }

    return {
        showCard, hideCard, setCaption, smoothMove, smoothClick, clickLocator,
        smoothType, openFile, setPaneExpanded, dismissToasts, findWebviewFrame, clickInWebview
    };
}

function writeFramesConcatList(frames, framesDir) {
    if (frames.length === 0) throw new Error('No frames captured!');
    const concatLines = [];
    for (let i = 0; i < frames.length; i++) {
        const file = frames[i].file.replace(/\\/g, '/');
        const nextTs = i < frames.length - 1 ? frames[i + 1].ts : frames[i].ts + 400;
        const durSec = Math.max(0.04, Math.min(3.5, (nextTs - frames[i].ts) / 1000));
        concatLines.push(`file '${file}'`);
        concatLines.push(`duration ${durSec.toFixed(3)}`);
    }
    concatLines.push(`file '${frames[frames.length - 1].file.replace(/\\/g, '/')}'`);
    const listPath = path.join(framesDir, 'frames.txt');
    fs.writeFileSync(listPath, concatLines.join('\n'), 'utf8');
    return listPath;
}

function encodeOutputs(id, frames, framesDir, shortTitle) {
    fs.mkdirSync(OUT_16X9, { recursive: true });
    fs.mkdirSync(OUT_SHORTS, { recursive: true });
    fs.mkdirSync(OUT_PREVIEWS, { recursive: true });

    const listPath = writeFramesConcatList(frames, framesDir);
    const mp416x9 = path.join(OUT_16X9, `${id}.mp4`);
    const mp4Short = path.join(OUT_SHORTS, `${id}_short.mp4`);
    const sheetPng = path.join(OUT_PREVIEWS, `${id}_sheet.png`);

    // 1. Crisp 1920x1080 16:9 YouTube video
    execFileSync(ffmpegPath, [
        '-y', '-f', 'concat', '-safe', '0', '-i', listPath,
        '-vf', 'fps=30,scale=1920:1080:flags=lanczos:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2:color=#0d1117',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '17', '-preset', 'medium',
        '-movflags', '+faststart',
        mp416x9
    ], { stdio: 'pipe' });

    // 2. Vertical 1080x1920 YouTube Short (clean dark canvas with centered high-res 16:9 capture + subtle top/bottom branding)
    // Scale input cleanly to 1080px width (1080x608) centered on 1080x1920 dark #0d1117 canvas with subtle amber accent lines
    execFileSync(ffmpegPath, [
        '-y', '-i', mp416x9,
        '-vf', 'scale=1080:608:flags=lanczos,pad=1080:1920:0:656:color=#0d1117,drawbox=x=0:y=652:w=1080:h=4:color=#f59e0b@0.85:t=fill,drawbox=x=0:y=1264:w=1080:h=4:color=#f59e0b@0.85:t=fill',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '18', '-preset', 'medium',
        '-movflags', '+faststart',
        mp4Short
    ], { stdio: 'pipe' });

    // 3. Generate 2x2 visual QA contact sheet (4 keyframes: 10%, 35%, 65%, 90%)
    const pick = [0.08, 0.35, 0.65, 0.92].map(p => frames[Math.min(frames.length - 1, Math.floor(frames.length * p))].file);
    execFileSync(ffmpegPath, [
        '-y',
        '-i', pick[0], '-i', pick[1], '-i', pick[2], '-i', pick[3],
        '-filter_complex', '[0:v]scale=640:360[a];[1:v]scale=640:360[b];[2:v]scale=640:360[c];[3:v]scale=640:360[d];[a][b]hstack=inputs=2[top];[c][d]hstack=inputs=2[bot];[top][bot]vstack=inputs=2',
        sheetPng
    ], { stdio: 'pipe' });

    const kb16 = (fs.statSync(mp416x9).size / 1024).toFixed(0);
    const kbSh = (fs.statSync(mp4Short).size / 1024).toFixed(0);
    console.log(`[YouTube] DONE ${id}: 16x9=${kb16} KB | short=${kbSh} KB | preview=${sheetPng}`);
}

async function runBrowserVideo(id, runFn) {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `chx-yt-web-${id}-`));
    const framesDir = path.join(tmpRoot, 'frames');
    fs.mkdirSync(framesDir, { recursive: true });
    const frames = [];

    console.log(`\n[YouTube] Recording browser video "${id}"...`);
    const browser = await chromium.launch({
        headless: true,
        args: ['--no-sandbox']
    });
    try {
        const context = await browser.newContext({ viewport: { width: CAPTURE_W, height: CAPTURE_H }, deviceScaleFactor: 1.5 });
        const page = await context.newPage();
        const cdp = await context.newCDPSession(page);

        let frameIdx = 0;
        cdp.on('Page.screencastFrame', async (evt) => {
            const file = path.join(framesDir, `frame_${String(frameIdx++).padStart(5, '0')}.png`);
            fs.writeFileSync(file, Buffer.from(evt.data, 'base64'));
            frames.push({ file, ts: Date.now() });
            try { await cdp.send('Page.screencastFrameAck', { sessionId: evt.sessionId }); } catch {}
        });

        await cdp.send('Page.startScreencast', { format: 'png', maxWidth: 1920, maxHeight: 1080, everyNthFrame: 1 });
        await runFn(page);
        await sleep(500);
        await cdp.send('Page.stopScreencast');
        console.log(`[YouTube] Captured ${frames.length} frames for "${id}".`);
    } finally {
        await browser.close();
    }

    encodeOutputs(id, frames, framesDir);
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
}

async function runVsCodeVideo(id, def) {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `chx-yt-vsc-${id}-`));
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
        if (!k.startsWith('VSCODE_') && !k.startsWith('ELECTRON_') && k !== 'NODE_OPTIONS') cleanEnv[k] = v;
    }

    console.log(`\n[YouTube] Launching VS Code (zoomLevel=1.2, fontSize=20) for "${id}"...`);
    const child = spawn(codeExe, [
        workspaceDir,
        `--extensionDevelopmentPath=${REPO_ROOT}`,
        `--user-data-dir=${userDataDir}`,
        `--extensions-dir=${extDir}`,
        `--remote-debugging-port=${CDP_PORT}`,
        '--locale=en',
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
        browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
        let page = null;
        const deadline = Date.now() + 25000;
        while (!page && Date.now() < deadline) {
            for (const ctx of browser.contexts()) {
                for (const p of ctx.pages()) {
                    if ((p.url() || '').includes('workbench')) { page = p; break; }
                }
                if (page) break;
            }
            if (!page) await sleep(250);
        }
        if (!page) throw new Error('VS Code workbench page not found');
        await page.waitForSelector('.monaco-workbench', { timeout: 25000 });
        const cdp = await page.context().newCDPSession(page);

        await sleep(3200);
        await page.keyboard.press('Escape');
        await sleep(300);
        await installYouTubeOverlay(page);
        const driver = createDriver(page);

        if (def.setup) {
            await def.setup(page, driver, workspaceDir);
            await sleep(500);
        }

        let frameIdx = 0;
        cdp.on('Page.screencastFrame', async (evt) => {
            const file = path.join(framesDir, `frame_${String(frameIdx++).padStart(5, '0')}.png`);
            fs.writeFileSync(file, Buffer.from(evt.data, 'base64'));
            frames.push({ file, ts: Date.now() });
            try { await cdp.send('Page.screencastFrameAck', { sessionId: evt.sessionId }); } catch {}
        });

        await cdp.send('Page.startScreencast', { format: 'png', maxWidth: CAPTURE_W, maxHeight: CAPTURE_H, everyNthFrame: 1 });
        await def.run(page, driver, workspaceDir);
        await sleep(700);
        await cdp.send('Page.stopScreencast');
        console.log(`[YouTube] Captured ${frames.length} frames for "${id}".`);
    } finally {
        try { if (browser) await browser.close(); } catch {}
        try { child.kill(); } catch {}
        if (child.pid) {
            try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
        }
        await sleep(600);
    }

    encodeOutputs(id, frames, framesDir);
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
}

// ============================================================================
// VIDEO DEFINITIONS (6 Production Videos: 4 Tier-1 Viral Hooks + 2 Deep Dives)
// ============================================================================

const VIDEOS = {
    '01_token_savings_context_health': {
        type: 'browser',
        async run(page) {
            // Self-contained high-impact animated comparison + live chronexplorer.dev 1-prompt CTA
            const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { background: #0d1117; color: #f8fafc; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; width: 1280px; height: 720px; overflow: hidden; }
  .stage { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 48px; opacity: 0; transition: opacity 0.4s ease; }
  .stage.active { opacity: 1; }
  .eyebrow { display: inline-block; padding: 6px 14px; border-radius: 4px; border: 1px solid rgba(245,158,11,0.65); background: rgba(245,158,11,0.14); color: #fbbf24; font-size: 16px; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; margin-bottom: 18px; }
  h1 { font-size: 48px; font-weight: 800; text-align: center; line-height: 1.15; max-width: 1000px; }
  .sub { font-size: 23px; color: #94a3b8; margin-top: 16px; text-align: center; max-width: 820px; }
  .split { display: grid; grid-template-columns: 1fr 1fr; gap: 28px; width: 100%; max-width: 1140px; margin-top: 26px; }
  .panel { background: #161b22; border: 2px solid #30363d; border-radius: 6px; padding: 26px; display: flex; flex-direction: column; gap: 16px; }
  .panel.bad { border-color: rgba(239,68,68,0.65); }
  .panel.good { border-color: rgba(34,197,94,0.75); }
  .panel-head { display: flex; justify-content: space-between; align-items: center; font-size: 20px; font-weight: 800; }
  .badge-bad { color: #f87171; background: rgba(239,68,68,0.15); padding: 4px 12px; border-radius: 4px; font-size: 15px; }
  .badge-good { color: #4ade80; background: rgba(34,197,94,0.15); padding: 4px 12px; border-radius: 4px; font-size: 15px; }
  .log { background: #0d1117; border: 1px solid #262c36; border-radius: 4px; padding: 14px 16px; font-family: Consolas, monospace; font-size: 15px; line-height: 1.55; color: #cbd5e1; min-height: 175px; }
  .log .dim { color: #64748b; }
  .log .red { color: #f87171; font-weight: 700; }
  .log .green { color: #4ade80; font-weight: 700; }
  .log .amber { color: #fbbf24; font-weight: 700; }
  .meter-label { display: flex; justify-content: space-between; font-size: 16px; font-weight: 700; margin-bottom: 6px; }
  .bar-bg { height: 20px; background: #0d1117; border-radius: 4px; overflow: hidden; border: 1px solid #30363d; }
  .bar-fill { height: 100%; width: 0%; transition: width 1.1s cubic-bezier(0.22, 1, 0.36, 1); }
  .bar-fill.bad { background: linear-gradient(90deg, #f59e0b, #ef4444); }
  .bar-fill.good { background: #22c55e; }
  .big-num { font-size: 40px; font-weight: 800; font-family: Consolas, monospace; }
  .big-num.bad { color: #f87171; }
  .big-num.good { color: #4ade80; }
  .caption-bar { position: fixed; bottom: 26px; left: 50%; transform: translateX(-50%); background: rgba(13,17,23,0.95); border: 1.5px solid #f59e0b; padding: 12px 26px; border-radius: 6px; font-size: 20px; font-weight: 700; }
  .cta { margin-top: 28px; padding: 14px 32px; background: #f59e0b; color: #0d1117; font-size: 24px; font-weight: 800; border-radius: 4px; }
  .brand { display: flex; align-items: center; gap: 16px; margin-bottom: 20px; }
  .brand img { width: 60px; height: 60px; }
  .brand span { font-size: 34px; font-weight: 800; }
</style></head><body>
  <div id="s1" class="stage active">
    <div class="eyebrow">AI Coding Reality · 2026</div>
    <h1>Why Your AI Agent Gets Dumb<br/>After 10 Messages</h1>
    <div class="sub">And the 1-prompt local Time Machine fix that cuts context bloat by 100×</div>
  </div>

  <div id="s2" class="stage">
    <div class="eyebrow">Real Benchmark · 330-File Repo (169 KB Source File)</div>
    <h1 style="font-size: 34px;">Task: Find 1 Function + Its 5 Historical Versions</h1>
    <div class="split">
      <div class="panel bad">
        <div class="panel-head"><span>Without Chronex</span><span class="badge-bad">CONTEXT ROT</span></div>
        <div class="log" id="log-bad"></div>
        <div>
          <div class="meter-label"><span>Context Window (200k limit)</span><span id="pct-bad" style="color:#f87171;">0%</span></div>
          <div class="bar-bg"><div id="bar-bad" class="bar-fill bad"></div></div>
        </div>
        <div id="num-bad" class="big-num bad">0 tokens</div>
      </div>
      <div class="panel good">
        <div class="panel-head"><span>With Chronex MCP</span><span class="badge-good">SHARDED AST + CDIFF</span></div>
        <div class="log" id="log-good"></div>
        <div>
          <div class="meter-label"><span>Context Window (200k limit)</span><span id="pct-good" style="color:#4ade80;">0%</span></div>
          <div class="bar-bg"><div id="bar-good" class="bar-fill good"></div></div>
        </div>
        <div id="num-good" class="big-num good">0 tokens</div>
      </div>
    </div>
    <div id="cap2" class="caption-bar">Standard agents re-read entire multi-thousand-line files…</div>
  </div>

  <div id="s3" class="stage">
    <div class="brand"><img src="${LOGO_DATA_URI}" /><span>Chronex</span></div>
    <div class="eyebrow">100% Local · Zero Telemetry · 34 MCP Tools</div>
    <h1>Cleaner Context.<br/>Smarter AI. Zero Lost Work.</h1>
    <div class="sub">Free forever for personal use · 1-Prompt Auto Setup · VS Code &amp; Cursor</div>
    <div class="cta">chronexplorer.dev</div>
  </div>
</body></html>`;

            await page.setContent(html);
            await sleep(2800);

            // Switch to split benchmark stage
            await page.evaluate(() => {
                document.getElementById('s1').classList.remove('active');
                document.getElementById('s2').classList.add('active');
            });
            await sleep(700);

            // Step 1: Without Chronex reads whole 169 KB file
            await page.evaluate(() => {
                document.getElementById('log-bad').innerHTML =
                    `<div class="dim">&gt; read_file("core/holo_link.py")</div>` +
                    `<div class="red">Loaded 4,200 lines (169 KB) → +43,251 tokens</div>`;
                document.getElementById('bar-bad').style.width = '24%';
                document.getElementById('pct-bad').textContent = '22% FULL';
                document.getElementById('num-bad').textContent = '43,251 tokens';
            });
            await sleep(1600);

            // Step 2: With Chronex calls chronex_find_entity
            await page.evaluate(() => {
                document.getElementById('cap2').textContent = 'Chronex MCP queries its local sharded AST index — ONLY the function!';
                document.getElementById('log-good').innerHTML =
                    `<div class="amber">&gt; chronex_find_entity("fee_manifest")</div>` +
                    `<div class="green">Exact function body returned → +376 tokens (115× smaller!)</div>`;
                document.getElementById('bar-good').style.width = '2%';
                document.getElementById('pct-good').textContent = '0.2% FULL';
                document.getElementById('num-good').textContent = '376 tokens';
            });
            await sleep(2000);

            // Step 3: Collect 5 historical versions
            await page.evaluate(() => {
                document.getElementById('cap2').textContent = 'Now check 5 past versions of that function…';
                document.getElementById('log-bad').innerHTML +=
                    `<div class="dim" style="margin-top:8px;">&gt; git show HEAD~1..HEAD~5 (5 full snapshots)</div>` +
                    `<div class="red">OVERFLOW! +216,254 tokens → COMPACTING CONTEXT…</div>`;
                document.getElementById('bar-bad').style.width = '100%';
                document.getElementById('pct-bad').textContent = '129% OVERFLOW!';
                document.getElementById('num-bad').textContent = '259,505 tokens';
            });
            await sleep(1900);

            await page.evaluate(() => {
                document.getElementById('log-good').innerHTML +=
                    `<div class="amber" style="margin-top:8px;">&gt; chronex_get_entity_history("fee_manifest")</div>` +
                    `<div class="green">5 versions from @fishan/cdiff deltas → +393 tokens (550× smaller!)</div>`;
                document.getElementById('bar-good').style.width = '3%';
                document.getElementById('pct-good').textContent = '0.4% FULL';
                document.getElementById('num-good').textContent = '769 tokens';
                document.getElementById('cap2').textContent = '769 tokens vs 259,505 — 99.7% saved (and 5×–15× on small files)!';
            });
            await sleep(3200);

            // Show live site Copy Prompt button
            await page.goto('https://chronexplorer.dev/#ai-agents', { waitUntil: 'networkidle' });
            await installYouTubeOverlay(page);
            const driver = createDriver(page);
            await driver.setCaption('Setup in 1 prompt: click Copy Prompt & paste to your AI agent');
            await sleep(900);
            const copyBtn = page.locator('#copy-agent-prompt-btn');
            if (await copyBtn.isVisible()) {
                await driver.clickLocator(copyBtn, { duration: 550, after: 1400 });
            }
            await driver.setCaption('');

            // Outro card
            await driver.showCard({
                showBrand: true,
                eyebrow: '100% Local · Zero Telemetry · 34 MCP Tools',
                title: 'Cleaner Context. Smarter AI.<br/>Zero Lost Work.',
                subtitle: 'Free forever for personal use · VS Code Marketplace: fishan.chronex',
                cta: 'chronexplorer.dev'
            });
            await sleep(3000);
        }
    },

    '02_ai_safety_net_rollback': {
        type: 'vscode',
        async setup(page, driver) {
            const chronexTab = page.locator('.activitybar .action-item a[aria-label*="Chronex"]').first();
            await chronexTab.waitFor({ state: 'visible', timeout: 15000 });
            await chronexTab.click();
            await sleep(800);
            await driver.setPaneExpanded(/Workshop/i, false);
            await driver.setPaneExpanded(/Explorer/i, false);
            await driver.setPaneExpanded(/Chronicle/i, true);

            const chrHeader = page.locator('.pane-header', { hasText: /Chronicle/i }).first();
            const chrBox = await chrHeader.boundingBox();
            if (chrBox) {
                await page.mouse.move(chrBox.x + chrBox.width / 2, chrBox.y + chrBox.height / 2);
                await sleep(250);
            }
            const startBtn = chrHeader.locator('.actions-container a[aria-label*="Start Chronicle Tracking"]').first();
            if (await startBtn.isVisible()) {
                await startBtn.click();
                await sleep(1800);
            }
            await driver.openFile('src/app.ts');
            await sleep(500);
            await page.keyboard.press('End');
            await page.keyboard.press('Space');
            await page.keyboard.press('Backspace');
            await page.keyboard.press('Control+s');
            await sleep(1200);
            await driver.dismissToasts();
        },
        async run(page, driver, workspaceDir) {
            await driver.showCard({
                eyebrow: 'AI Coding Safety Net',
                title: 'AI Agent Broke Your App?<br/>1-Click Time Machine Rollback',
                subtitle: '100% local · Never touches .git · Zero modal dialogs'
            });
            await sleep(2600);
            await driver.hideCard();
            await sleep(400);

            await driver.setCaption('1. Enable AI Mode (robot icon) in the Chronicle toolbar');
            const chrHeader = page.locator('.pane-header', { hasText: /Chronicle/i }).first();
            const chrBox = await chrHeader.boundingBox();
            if (chrBox) await driver.smoothMove(chrBox.x + chrBox.width / 2, chrBox.y + chrBox.height / 2, 420);
            await sleep(250);
            const aiBtn = chrHeader.locator('.actions-container a[aria-label*="AI Mode"]').first();
            if (await aiBtn.isVisible()) {
                await driver.clickLocator(aiBtn, { duration: 400, after: 700 });
            }

            await driver.setCaption('2. External AI agent rewrites files on disk — auto-committed silently!');
            const appFile = path.join(workspaceDir, 'src', 'app.ts');
            const origApp = fs.readFileSync(appFile, 'utf8');
            fs.writeFileSync(appFile, origApp + '\n// AI agent refactor: batch retry helper\nexport function aiRetryBatch(n: number) { return n * 2; }\n', 'utf8');
            const engFile = path.join(workspaceDir, 'src', 'core', 'engine.ts');
            const origEng = fs.readFileSync(engFile, 'utf8');
            fs.writeFileSync(engFile, origEng + '\n// AI agent helper\nexport const AI_MAX_RETRIES = 3;\n', 'utf8');
            await sleep(2000);
            await driver.dismissToasts();

            await driver.setCaption('3. Inspect every changed file & function on the Evolution Map');
            if (chrBox) await driver.smoothMove(chrBox.x + chrBox.width / 2, chrBox.y + chrBox.height / 2, 400);
            const evoBtn = chrHeader.locator('.actions-container a[aria-label*="Evolution Map"]').first();
            await driver.clickLocator(evoBtn, { duration: 420, after: 1400 });

            try {
                const { frame: evoFrame } = await driver.findWebviewFrame('#metro-map-container, #main-canvas', 15000);
                await sleep(500);
                let nodeCount = 0;
                const epDeadline = Date.now() + 9000;
                while (Date.now() < epDeadline) {
                    nodeCount = await evoFrame.locator('.metro-node').count();
                    if (nodeCount >= 2) break;
                    const refBtn = evoFrame.locator('#refresh-btn').first();
                    if (await refBtn.isVisible()) await refBtn.click().catch(() => {});
                    await sleep(600);
                }
                if (nodeCount > 0) {
                    const lastNode = evoFrame.locator('.metro-node').nth(nodeCount - 1);
                    const lastBox = await lastNode.boundingBox();
                    if (lastBox) {
                        await driver.smoothClick(lastBox.x + lastBox.width / 2, lastBox.y + lastBox.height / 2, { duration: 420, after: 1200 });
                    }
                }
                const fileTitles = evoFrame.locator('#main-canvas .file-group .file-title');
                await fileTitles.first().waitFor({ state: 'visible', timeout: 7000 });
                await sleep(500);
                const box = await fileTitles.first().boundingBox();
                if (box) {
                    await driver.smoothClick(box.x + Math.min(40, box.width / 2), box.y + box.height / 2, { duration: 480, after: 1100 });
                }
                if (await evoFrame.locator('.entity-diff-btn').count() > 0) {
                    await driver.clickInWebview('.entity-diff-btn', { duration: 400, after: 1200, timeout: 3000 });
                }
            } catch {}
            await sleep(1400);

            await driver.setCaption('');
            await driver.showCard({
                showBrand: true,
                eyebrow: 'AI Mode + Visual Evolution Map',
                title: 'Never Fear an AI Refactor Again',
                subtitle: 'Free forever for personal use · VS Code Marketplace: fishan.chronex',
                cta: 'chronexplorer.dev'
            });
            await sleep(2800);
        }
    },

    '03_fearless_tracks_experiments': {
        type: 'vscode',
        async setup(page, driver) {
            const chronexTab = page.locator('.activitybar .action-item a[aria-label*="Chronex"]').first();
            await chronexTab.waitFor({ state: 'visible', timeout: 15000 });
            await chronexTab.click();
            await sleep(800);
            await driver.setPaneExpanded(/Workshop/i, false);
            await driver.setPaneExpanded(/Explorer/i, false);
            await driver.setPaneExpanded(/Chronicle/i, true);

            const chrHeader = page.locator('.pane-header', { hasText: /Chronicle/i }).first();
            const chrBox = await chrHeader.boundingBox();
            if (chrBox) await page.mouse.move(chrBox.x + chrBox.width / 2, chrBox.y + chrBox.height / 2);
            await sleep(250);
            const startBtn = chrHeader.locator('.actions-container a[aria-label*="Start Chronicle Tracking"]').first();
            if (await startBtn.isVisible()) {
                await startBtn.click();
                await sleep(1800);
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
            await driver.showCard({
                eyebrow: 'Fearless Experimentation',
                title: 'Test Wild AI Ideas Without<br/>Ever Touching Git',
                subtitle: 'Isolated Tracks & instant 1-click workspace switching'
            });
            await sleep(2600);
            await driver.hideCard();
            await sleep(400);

            await driver.setCaption('1. Create an isolated Track for your experiment');
            const chrHeader = page.locator('.pane-header', { hasText: /Chronicle/i }).first();
            const chrBox = await chrHeader.boundingBox();
            if (chrBox) await driver.smoothMove(chrBox.x + chrBox.width / 2, chrBox.y + chrBox.height / 2, 420);
            await sleep(250);
            const newTrackBtn = chrHeader.locator('.actions-container a[aria-label*="Create New Track"]').first();
            await driver.clickLocator(newTrackBtn, { duration: 400, after: 450 });

            const quickInput = page.locator('.quick-input-widget input.input').first();
            await quickInput.waitFor({ state: 'visible', timeout: 10000 });
            await driver.smoothType('exp/bold-redesign', 32);
            await sleep(300);
            await page.keyboard.press('Enter');
            await sleep(900);
            if (await quickInput.isVisible()) { await page.keyboard.press('Enter'); await sleep(700); }

            await driver.setCaption('2. Edit freely — your main branch is 100% untouched');
            const snapLine = page.locator('.view-lines .view-line', { hasText: 'this.snapshots.set' }).first();
            await driver.clickLocator(snapLine, { offsetX: 40, duration: 420, after: 200 });
            await page.keyboard.press('End');
            await page.keyboard.press('Enter');
            await driver.smoothType('// Experimental fast-path v2', 28);
            await page.keyboard.press('Control+s');
            await sleep(1100);

            await driver.setCaption('3. Pin a named Checkpoint at any working milestone');
            if (chrBox) await driver.smoothMove(chrBox.x + chrBox.width / 2, chrBox.y + chrBox.height / 2, 400);
            await sleep(250);
            const cpBtn = chrHeader.locator('.actions-container a[aria-label*="Checkpoint"]').first();
            await driver.clickLocator(cpBtn, { duration: 400, after: 450 });
            if (await quickInput.isVisible()) {
                await driver.smoothType('Milestone: Fast Path Verified', 28);
                await sleep(300);
                await page.keyboard.press('Enter');
                await sleep(500);
                if (await quickInput.isVisible()) { await page.keyboard.press('Enter'); await sleep(600); }
            }

            await driver.setCaption('4. Switch entire workspace back to main in 1 click!');
            const mainRow = page.locator('.pane-body .monaco-list-row', { hasText: /^main\b/i }).first();
            await driver.clickLocator(mainRow, { button: 'right', duration: 450, after: 450 });
            const switchItem = page.locator('.monaco-menu .action-label', { hasText: /Switch to/i }).first();
            await driver.clickLocator(switchItem, { duration: 400, after: 1500 });

            await driver.setCaption('');
            await driver.showCard({
                showBrand: true,
                eyebrow: 'Tracks & Checkpoints',
                title: 'Parallel Realities for Your Code',
                subtitle: 'Zero git stash conflicts · 100% local · Free for personal use',
                cta: 'chronexplorer.dev'
            });
            await sleep(2800);
        }
    },

    '04_one_prompt_setup': {
        type: 'browser',
        async run(page) {
            await page.goto('https://chronexplorer.dev/#ai-agents', { waitUntil: 'networkidle' });
            await installYouTubeOverlay(page);
            const driver = createDriver(page);

            await driver.showCard({
                eyebrow: '10-Second AI Setup',
                title: 'Give Any AI Agent a Time Machine<br/>in Just 1 Prompt',
                subtitle: 'Works with Claude Code, Cursor, Antigravity, Windsurf & Cline'
            });
            await sleep(2500);
            await driver.hideCard();
            await sleep(400);

            await driver.setCaption('1. Open chronexplorer.dev and click "Copy Prompt"');
            const copyBtn = page.locator('#copy-agent-prompt-btn');
            await driver.clickLocator(copyBtn, { duration: 550, after: 1200 });

            await driver.setCaption('2. Explore ready-to-use AI Workflow Playbooks right below');
            const pb1 = page.locator('.playbook-item summary').first();
            await pb1.scrollIntoViewIfNeeded();
            await sleep(400);
            await driver.clickLocator(pb1, { duration: 500, after: 1100 });

            const pbCopy = page.locator('.playbook-item .pb-copy-btn').first();
            await driver.clickLocator(pbCopy, { duration: 450, after: 1200 });

            await driver.setCaption('3. Your agent reads setup.md, installs Chronex, MCP & SKILL.md');
            await page.goto('https://chronexplorer.dev/setup.md', { waitUntil: 'networkidle' });
            await installYouTubeOverlay(page);
            const d2 = createDriver(page);
            await d2.setCaption('https://chronexplorer.dev/setup.md — machine-readable 1-prompt guide');
            await sleep(2200);
            await d2.setCaption('');
            await d2.showCard({
                showBrand: true,
                eyebrow: 'npx skills add fishan/chronex',
                title: '1 Prompt. 34 MCP Tools.<br/>Zero Telemetry.',
                subtitle: 'Free forever for personal use · VS Code Marketplace: fishan.chronex',
                cta: 'chronexplorer.dev'
            });
            await sleep(2800);
        }
    },

    '05_timeline_replacement_diff': {
        type: 'vscode',
        async setup(page, driver) {
            const chronexTab = page.locator('.activitybar .action-item a[aria-label*="Chronex"]').first();
            await chronexTab.waitFor({ state: 'visible', timeout: 15000 });
            await chronexTab.click();
            await sleep(800);
            await driver.setPaneExpanded(/Workshop/i, false);
            await driver.setPaneExpanded(/Explorer/i, false);
            await driver.setPaneExpanded(/Chronicle/i, true);

            const chrHeader = page.locator('.pane-header', { hasText: /Chronicle/i }).first();
            const chrBox = await chrHeader.boundingBox();
            if (chrBox) await page.mouse.move(chrBox.x + chrBox.width / 2, chrBox.y + chrBox.height / 2);
            await sleep(250);
            const startBtn = chrHeader.locator('.actions-container a[aria-label*="Start Chronicle Tracking"]').first();
            if (await startBtn.isVisible()) { await startBtn.click(); await sleep(1800); }

            await driver.openFile('src/app.ts');
            await sleep(500);
            // Make 2 distinct edits so File History has colorful diffs to step through
            await page.keyboard.press('Control+End');
            await page.keyboard.press('Enter');
            await driver.smoothType('export const TIMELINE_V1 = true;\n', 15);
            await page.keyboard.press('Control+s');
            await sleep(1100);
            await driver.smoothType('export const TIMELINE_V2 = "Chronex Diff";\n', 15);
            await page.keyboard.press('Control+s');
            await sleep(1100);
            // Switch sidebar to Explorer and expand src so app.ts is ready to right-click
            await driver.setPaneExpanded(/Chronicle/i, false);
            await driver.setPaneExpanded(/Explorer/i, true);
            const srcRow = page.locator('.pane-body .monaco-list-row', { hasText: 'src' }).first();
            if (await srcRow.isVisible()) { await srcRow.click(); await sleep(500); }
            await driver.dismissToasts();
        },
        async run(page, driver) {
            await driver.showCard({
                eyebrow: 'Time Machine for Every File',
                title: "What VS Code's Built-in Timeline<br/>Should Have Been",
                subtitle: 'Compact @fishan/cdiff deltas · 3-Mode Full-Color Monaco Diff'
            });
            await sleep(2600);
            await driver.hideCard();
            await sleep(400);

            await driver.setCaption('1. Right-click any tracked file → Show File History');
            const appRow = page.locator('.pane-body .monaco-list-row', { hasText: 'app.ts' }).first();
            await driver.clickLocator(appRow, { button: 'right', duration: 450, after: 450 });
            const historyItem = page.locator('.monaco-menu .action-label', { hasText: /Show File History/i }).first();
            await driver.clickLocator(historyItem, { duration: 400, after: 1800 });

            try {
                await driver.findWebviewFrame('#diff-header', 15000);
                await sleep(900);

                await driver.setCaption('2. Step through every micro-save with full-color Monaco Diff');
                await driver.clickInWebview('#prev-commit', { duration: 450, after: 1200 });
                await driver.clickInWebview('#next-commit', { duration: 400, after: 1200 });

                await driver.setCaption('3. Click the Diff header to cycle: 50% → 100% fullscreen → hidden');
                await driver.clickInWebview('#diff-mode-hint', { duration: 450, after: 1300 });
                await driver.clickInWebview('#diff-mode-hint', { duration: 400, after: 1100 });
                await driver.clickInWebview('#diff-mode-hint', { duration: 400, after: 1100 });
            } catch {}

            await driver.setCaption('');
            await driver.showCard({
                showBrand: true,
                eyebrow: 'Powered by @fishan/cdiff',
                title: 'Never Lose a Single Line Again',
                subtitle: '100% local · Offline Ed25519 license · Free for personal use',
                cta: 'chronexplorer.dev'
            });
            await sleep(2800);
        }
    },

    '06_margin_notes_and_workshop': {
        type: 'vscode',
        async setup(page, driver) {
            const chronexTab = page.locator('.activitybar .action-item a[aria-label*="Chronex"]').first();
            await chronexTab.waitFor({ state: 'visible', timeout: 15000 });
            await chronexTab.click();
            await sleep(800);
            await driver.setPaneExpanded(/Workshop/i, false);
            await driver.setPaneExpanded(/Chronicle/i, false);
            await driver.setPaneExpanded(/Explorer/i, true);
            const srcRow = page.locator('.pane-body .monaco-list-row', { hasText: 'src' }).first();
            if (await srcRow.isVisible()) { await srcRow.click(); await sleep(500); }
            await driver.openFile('src/app.ts');
            await sleep(600);
            await driver.dismissToasts();
        },
        async run(page, driver) {
            await driver.showCard({
                eyebrow: 'Private Code Notes & Pro Explorer',
                title: 'Inline Margin Notes on Code Lines<br/>With Zero Git Noise',
                subtitle: 'Auto line-shift · Stored in .workshop · Multi-language Collect Links'
            });
            await sleep(2600);
            await driver.hideCard();
            await sleep(400);

            await driver.setCaption('1. Right-click any line → Add Private Margin Note');
            const targetLine = page.locator('.view-lines .view-line').nth(4);
            await driver.clickLocator(targetLine, { button: 'right', offsetX: 80, duration: 450, after: 450 });
            const addNoteItem = page.locator('.monaco-menu .action-label', { hasText: /Margin Note/i }).first();
            if (await addNoteItem.isVisible()) {
                await driver.clickLocator(addNoteItem, { duration: 400, after: 700 });
                await driver.smoothType('TODO: Benchmark caching before v1.0 release', 26);
                await sleep(400);
                await page.keyboard.press('Control+Enter');
                await sleep(1000);
            }

            await driver.setCaption('2. Edit code above — Margin Notes shift automatically!');
            const topLine = page.locator('.view-lines .view-line').first();
            await driver.clickLocator(topLine, { offsetX: 20, duration: 420, after: 200 });
            await page.keyboard.press('Home');
            await driver.smoothType('// Header comment added later\n\n', 28);
            await sleep(1200);

            await driver.setCaption('3. Pro Explorer: Collect local imports in 10+ languages in 1 click');
            const appRow = page.locator('.pane-body .monaco-list-row', { hasText: /app\.ts/i }).first();
            if (await appRow.isVisible()) {
                await driver.clickLocator(appRow, { button: 'right', duration: 450, after: 450 });
                const collectItem = page.locator('.monaco-menu .action-label', { hasText: /Collect Links/i }).first();
                if (await collectItem.isVisible()) {
                    await driver.clickLocator(collectItem, { duration: 400, after: 1400 });
                }
            }

            await driver.setCaption('');
            await driver.showCard({
                showBrand: true,
                eyebrow: 'Margin Notes · Workshop · Pro Explorer',
                title: 'Keep Knowledge Beside Code,<br/>Never Inside Git',
                subtitle: '10 languages built-in · Free for personal use',
                cta: 'chronexplorer.dev'
            });
            await sleep(2800);
        }
    }
};

async function main() {
    const arg = process.argv[2] || 'all';
    const ids = arg === 'all' ? Object.keys(VIDEOS) : arg.split(',').map(s => s.trim()).filter(Boolean);
    for (const id of ids) {
        const def = VIDEOS[id];
        if (!def) { console.error(`Unknown video ID: ${id}`); process.exit(1); }
        if (def.type === 'browser') {
            await runBrowserVideo(id, def.run);
        } else {
            await runVsCodeVideo(id, def);
        }
    }
    console.log('\n[YouTube] ALL REQUESTED VIDEOS COMPLETE! Output folder:', OUT_ROOT);
}

main().catch(err => {
    console.error('[YouTube] FATAL:', err);
    process.exit(1);
});
