// Lightweight interactive animated feature demos for chronexplorer.dev
(function () {
  const stage = document.getElementById('demo-stage');
  const tabs = Array.from(document.querySelectorAll('.demo-tab'));
  if (!stage || tabs.length === 0) return;

  let activeDemo = 'diff';
  let step = 0;
  let timer = null;

  function renderDiff(s) {
    const commits = [
      { id: 'Commit 1/3 · 14:02', mode: '50%', lines: [
        { ln: 1, cls: '', text: 'export function computeScore(items: number[]) {' },
        { ln: 2, cls: 'add', text: '+   return items.reduce((a, b) => a + b, 0);' },
        { ln: 3, cls: '', text: '}' }
      ]},
      { id: 'Commit 2/3 · 14:15', mode: '50% → 100%', lines: [
        { ln: 1, cls: '', text: 'export function computeScore(items: number[]) {' },
        { ln: 2, cls: 'del', text: '-   return items.reduce((a, b) => a + b, 0);' },
        { ln: 2, cls: 'add', text: '+   if (!items.length) return 0;' },
        { ln: 3, cls: 'add', text: '+   return items.reduce((a, b) => a + b, 0) / items.length;' },
        { ln: 4, cls: '', text: '}' }
      ]},
      { id: 'Commit 3/3 · 14:28 · cdiff delta: 94 bytes', mode: '100% Full Height', lines: [
        { ln: 1, cls: '', text: 'export function computeScore(items: number[]) {' },
        { ln: 2, cls: '', text: '    if (!items.length) return 0;' },
        { ln: 3, cls: 'del', text: '-   return items.reduce((a, b) => a + b, 0) / items.length;' },
        { ln: 3, cls: 'add', text: '+   const avg = items.reduce((a, b) => a + b, 0) / items.length;' },
        { ln: 4, cls: 'add', text: '+   return Math.round(avg * 100) / 100;' },
        { ln: 5, cls: '', text: '}' }
      ]}
    ];
    const frame = commits[s % commits.length];
    stage.innerHTML = `
      <div class="demo-bar">
        <span>⏳ File History · <strong>${frame.id}</strong></span>
        <span class="demo-badge cyan">Diff: ${frame.mode}</span>
      </div>
      <div class="demo-code">
        ${frame.lines.map(l => `<div class="demo-line ${l.cls}"><span class="demo-ln">${l.ln}</span><span>${l.text}</span></div>`).join('')}
      </div>
    `;
  }

  function renderMarginNotes(s) {
    const phase = s % 3;
    const inserted = phase >= 1;
    const lineNum = inserted ? 4 : 2;
    stage.innerHTML = `
      <div class="demo-bar">
        <span>📝 src/app.ts · <strong>Margin Note anchored to line ${lineNum}</strong></span>
        <span class="demo-badge">git status: clean</span>
      </div>
      <div class="demo-code">
        <div class="demo-line"><span class="demo-ln">1</span><span>import { TimeEngine } from '@core/engine';</span></div>
        ${inserted ? `
          <div class="demo-line add"><span class="demo-ln">2</span><span>+ // Inserted 2 new lines above — note shifts automatically!</span></div>
          <div class="demo-line add"><span class="demo-ln">3</span><span>+ const DEFAULT_STEPS = 1000;</span></div>
        ` : ''}
        <div class="demo-line hi"><span class="demo-ln">${lineNum}</span><span>export function runSimulation(steps = DEFAULT_STEPS) {</span></div>
        <div class="demo-note-card">
          <div class="demo-note-meta">Chronex Margin Note · stored in .workshop/margin-notes.json (never in Git)</div>
          ${phase === 2
            ? '🤖 Added by AI via <code>chronex_margin_note_add</code>: Verified O(n) complexity; safe to merge.'
            : '💡 Remember to benchmark with 50k snapshots before release.'}
        </div>
        <div class="demo-line"><span class="demo-ln">${lineNum + 1}</span><span>    const engine = new TimeEngine({ precision: 'ms' });</span></div>
        <div class="demo-line"><span class="demo-ln">${lineNum + 2}</span><span>    return engine.run(steps);</span></div>
      </div>
    `;
  }

  function renderAiMode(s) {
    const phase = s % 3;
    stage.innerHTML = `
      <div class="demo-bar">
        <span>🤖 AI Mode: <strong>Active</strong> · 34 MCP Tools</span>
        <span class="demo-badge violet">${phase === 0 ? 'Watching disk...' : phase === 1 ? 'Batch commit (source: "ai")' : 'Inline review note attached'}</span>
      </div>
      <div class="demo-code">
        <div class="demo-line"><span class="demo-ln">$</span><span>claude-code: refactoring auth.ts, token.ts, session.ts...</span></div>
        ${phase >= 1 ? `<div class="demo-line add"><span class="demo-ln">✓</span><span>[Chronex AI Mode] Silent batch commit: 3 files saved (no modal dialogs)</span></div>` : ''}
        ${phase >= 2 ? `<div class="demo-line hi"><span class="demo-ln">⚡</span><span>[MCP] chronex_margin_note_add("src/auth.ts", line: 42) → rendered in VS Code</span></div>` : ''}
        <div class="demo-line"><span class="demo-ln">↺</span><span>One-click rollback ready in Track: ai/auth-refactor</span></div>
      </div>
    `;
  }

  function renderExplorer(s) {
    const phase = s % 3;
    const sortLabel = phase === 0 ? 'Sort: By Name' : 'Sort: By Activity';
    stage.innerHTML = `
      <div class="demo-bar">
        <span>🧭 Pro Explorer · <strong>Multi-Language Collect Links</strong></span>
        <span class="demo-badge cyan">${sortLabel}</span>
      </div>
      <div class="demo-code" style="padding: 8px 6px;">
        <div class="demo-tree-row folder-green">📁 <strong>src/</strong> <span style="color:#8b949e;font-size:11px;">(Green zone · inherited)</span></div>
        <div class="demo-tree-row" style="padding-left:18px;">📄 app.ts ⭐</div>
        ${phase >= 1 ? `
          <div class="demo-tree-row child">↳ 🔗 @core/engine.ts (tsconfig alias)</div>
          <div class="demo-tree-row child">↳ 🔗 @utils/format.ts</div>
        ` : ''}
        <div class="demo-tree-row folder-violet" style="margin-top:4px;">📁 <strong>analytics/</strong> <span style="color:#8b949e;font-size:11px;">(Purple zone)</span></div>
        <div class="demo-tree-row" style="padding-left:18px;">🐍 pipeline.py</div>
        ${phase >= 2 ? `<div class="demo-tree-row child">↳ 🔗 ./metrics.py (Python relative import)</div>` : ''}
        <div class="demo-tree-row" style="padding-left:18px;">🎨 styles/theme.scss</div>
        ${phase >= 2 ? `<div class="demo-tree-row child">↳ 🔗 ./_palette.scss (SCSS partial)</div>` : ''}
      </div>
    `;
  }

  function render() {
    if (activeDemo === 'diff') renderDiff(step);
    else if (activeDemo === 'notes') renderMarginNotes(step);
    else if (activeDemo === 'ai') renderAiMode(step);
    else renderExplorer(step);
  }

  function startLoop() {
    if (timer) clearInterval(timer);
    render();
    timer = setInterval(() => {
      step++;
      render();
    }, 2400);
  }

  tabs.forEach(btn => {
    btn.addEventListener('click', () => {
      activeDemo = btn.getAttribute('data-demo') || 'diff';
      step = 0;
      tabs.forEach(t => t.classList.toggle('active', t === btn));
      startLoop();
    });
  });

  startLoop();
})();
