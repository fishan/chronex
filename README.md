# Chronex: The Code Time Machine for VS Code

> **🛡️ Stable Storage Format Guarantee**
> While Chronex continues to evolve with new features and UI improvements, the core **`.chronicles` delta (`@fishan/cdiff`) and episode formats are locked and backward-compatible** — your recorded history will never break across future updates.

<p align="center">
  <img src="media/promo_banner.jpg" alt="Chronex — The Code Time Machine" width="100%" />
</p>

<p align="center">
  <a href="https://chronexplorer.dev" target="_blank">
    <img src="https://img.shields.io/badge/website-chronexplorer.dev-007ACC.svg" alt="Website" />
  </a>
  <a href="https://marketplace.visualstudio.com/items?itemName=fishan.chronex" target="_blank">
    <img src="https://img.shields.io/badge/VS_Code_Marketplace-0.1.5-007ACC.svg" alt="VS Code Marketplace" />
  </a>
  <a href="https://open-vsx.org/extension/fishan/chronex" target="_blank">
    <img src="https://img.shields.io/badge/Open_VSX-Cursor_%2F_Windsurf-6f42c1.svg" alt="Open VSX" />
  </a>
  <img src="https://img.shields.io/badge/100%25_Local-Zero_Telemetry_%C2%B7_Air--Gapped-3fb950.svg" alt="100% Local" />
  <img src="https://img.shields.io/badge/engine-cdiff_%2B_myers--core--diff-8957e5.svg" alt="Powered by cdiff" />
  <img src="https://img.shields.io/badge/license-Free_Personal_%7C_Paid_Commercial-orange.svg" alt="License" />
  <img src="https://img.shields.io/badge/languages-10_UI_Languages-2f6feb.svg" alt="10 Languages" />
</p>

---

<p align="center">
  <a href="https://buymeacoffee.com/fishan" target="_blank">
    <img src="https://img.shields.io/badge/Buy_Me_A_Coffee-FFDD00?style=for-the-badge&logo=buy-me-a-coffee&logoColor=black" alt="Buy Me A Coffee" />
  </a>
  <a href="https://www.patreon.com/AleksFishan" target="_blank">
    <img src="https://img.shields.io/badge/Patreon-F96854?style=for-the-badge&logo=patreon&logoColor=white" alt="Patreon" />
  </a>
  <a href="https://github.com/sponsors/fishan" target="_blank">
    <img src="https://img.shields.io/badge/GitHub_Sponsors-EA4C89?style=for-the-badge&logo=github-sponsors&logoColor=white" alt="GitHub Sponsors" />
  </a>
  <a href="https://www.paypal.com/paypalme/aleksfishan" target="_blank">
    <img src="https://img.shields.io/badge/PayPal-00457C?style=for-the-badge&logo=paypal&logoColor=white" alt="PayPal" />
  </a>
</p>

# ⏳ The Time Machine at the Heart of Your Workspace

You know the feeling. You wrote a brilliant function three days ago, deleted it, and now you need it back. An AI agent rewrote 10 files before you committed to Git. You want to try a bold architecture, run an experiment, or rewrite a chapter — without risking what already works.

**Chronex** is a **local Time Machine for your files**, powered by custom-built **`@fishan/cdiff`** and **`@fishan/myers-core-diff`** engines designed specifically for ultra-compact delta patches and ultra-fast native rollback. It never touches your `.git` repository, runs 100% locally with zero telemetry, and turns VS Code into a workspace where **nothing is ever lost**.

### 🌍 Built for More Than Just Coding
* **🤖 Fearless AI Coding & Rapid Prototyping:** Spin up isolated **Tracks** (idea sandboxes), pin **Checkpoints**, and let AI agents iterate freely with automatic **AI Mode** recording and instant one-click rollback.
* **🎓 Education, Mentoring & Collaboration:** Export and share entire tracks or work episodes with teammates or students, and replay the exact thought process step by step.
* **🔬 Scientific Experiments & Creative Writing:** Branch hypotheses, compare iterations of scripts, datasets, research notes, or book chapters side-by-side without Git overhead.
* **🧩 Modular by Design:** The **Time Machine (Chronicle)** is tightly integrated with **The Workshop** (workbenches & a built-in **Sidebar Notes Editor** that also opens in the main editor, kept cleanly outside Git) and **Pro Explorer** (independent sorting, color zones, multi-language link collection) — yet every module can be used independently alongside the standard VS Code Explorer.
* **🌐 Multilingual Interface (10 Languages Built-in):** Chronex automatically adapts its UI, commands, dialogs, and interactive Walkthrough to your VS Code display language — supporting **English**, **Русский**, **简体中文**, **日本語**, **हिन्दी**, **Français**, **Deutsch**, **Español**, **Português (BR)**, and **Italiano**.

---

## 🏛️ The Workshop: Your Focus Sanctuary

The standard File Explorer is dumb. It shows you the file system. **The Workshop** shows you your *mindset*.

* **✨ Contextual Workbenches:** Forget rigid folder structures. Group files by *feature*, *task*, or *idea*. Drag & drop files from anywhere into your personal Workbench. Whether the files live in `/src`, `/tests`, or `/legacy` — in the Workshop, they sit side-by-side, exactly where you need them.
* **📊 Rich Workbench Telemetry:** Hover over any Workbench, Note, or File Link to see its creation timestamp, associated Track (`[main]`, `[feature/...]`), last modification time, file/note counts, and live checklist completion progress (`checked / total (%)`).
* **🧹 Clean Up Files, Keep the Knowledge:** Since switching tracks reconstructs workspace files to that track's state, once a task is finished you can run **"Clear Workbench Files (Keep Notes)"** in one click — removing temporary file links from the workbench while preserving all architectural notes and checklists inside it.
* **🎨 Independent Coloring:** Paint your collections (`Green`, `Blue`, `Purple`, `Orange`, `Red`, `Grey`) with optional color inheritance to nested items.
* **📓 Sidebar & Editor Notebook:** A built-in Markdown & interactive Checklist (`- [ ]` / `- [x]`) notes editor right inside the Workshop sidebar — write ideas, code snippets, or task plans right beside your code without leaving your workspace, or open any note in the main editor via the context menu (stored locally in `.workshop`, never polluting Git).
* **📝 Private Margin Notes on Any Code Line:** Hover the editor gutter and click **`+`** (or right-click any line → **Add Margin Note at Cursor**) to attach private Markdown notes directly to code lines. Stored locally in `.workshop/margin-notes.json` (never modifying source code or Git), they automatically track line shifts as you edit above, collapse to a clean gutter icon, and jump straight to the anchored line from the VS Code Comments panel.

> **Native Integration:** Love the native VS Code explorer? Chronex can inject its Workshop and Chronicle views directly into it with one click.

#### Workshop & Built-in Sidebar Notes
Create a focused Workbench, attach project files without moving them on disk, write checklist notes right beside your code, and open any note full-screen in the main editor:

<p align="center">
  <img src="media/gifs/notes_and_workshop.gif" alt="Chronex Workshop & Sidebar Notes Editor" width="100%" />
</p>

#### Private Margin Notes (Zero Git Noise)
Attach notes to exact lines via the gutter **`+`** or right-click menu, collapse them anytime, watch them shift automatically as you edit code above, and jump back from the Comments panel:

<p align="center">
  <img src="media/gifs/margin_notes.gif" alt="Chronex Private Margin Notes" width="100%" />
</p>

---

## 🧭 Pro Explorer: File Navigation Evolved

We didn't just replace the standard file tree — we gave every folder and file local intelligence stored cleanly in `.chronex`.

* **⇅ Independent Folder & File Sorting (`Toggle Folder Sort` / `Toggle File Sort`):** Every directory has its own independent sorting mode for **subfolders** and **files** — switch between **Alphabetical (By Name)** and **Activity (By Last Modified Time)** on a per-folder basis. Keep your active `/src` files sorted by recent activity at the very top while keeping `/docs` or `/configs` sorted alphabetically.
* **🎨 Visual Color Zones & Inheritance (`Set Color`):** Highlight critical architectural folders (`Core`, `API`, `Experimental`, `Legacy`) in `Green`, `Blue`, `Purple`, `Orange`, `Red`, or `Grey`. Choose whether to color **only the folder itself** or **inherit the color across all nested subfolders and files**.
* **⭐ Live Workshop Badges:** Files that belong to one or more Workshop Workbenches are automatically badged with `⭐` right in Pro Explorer, with a hover card listing every Workbench they belong to.
* **🔗 Multi-Language Live Link Collector (`Collect Links` / `Remove Links`):** Right-click any source file and select **Explorer: Collect Links**. Chronex resolves local dependencies across **JS/TS/JSX/TSX** (including `tsconfig.json` aliases and `index.*`), **Python**, **C/C++**, **CSS/SCSS/Less** (including partials), **Rust**, **Go** (`go.mod`), **PHP** (PSR-4), **Java/Kotlin/C#**, **HTML**, and **Markdown** — attaching a virtual dependency folder directly underneath the file. Clean it up anytime with **Explorer: Remove Links** without touching your original files.
* **📁 Dynamic Root Switching & Fast Scoped Search:** Temporarily re-root the Explorer into any deep sub-package (`Change Root Folder`) to eliminate visual noise, or filter the tree in real time with `Find in Chronicle Explorer`.

<p align="center">
  <img src="media/gifs/pro_explorer_links.gif" alt="Chronex Pro Explorer — Collect and Remove Links" width="100%" />
</p>

---

## 🧬 The Chronicle: Zero Data Loss & Visual Time Travel

Chronex solves the ultimate developer fear: **"I broke it, and I don't remember how to fix it."**  
Every save is recorded as a compact delta in `.chronicles`, powering **four specialized visual laboratories**:

### 1. 🗺️ The Evolution Map
This is not a flat Git log. It is a living **Architectural Canvas of Your Project's Life** across work episodes and tracks — engineered for instant startup (<200 ms Welcome Screen with **Resume Last Viewed**) and 20× faster episode replay with live progress feedback.
* **◎ Interactive Call & Dependency Flow (Focus Mode):** Click **`◎`** on any function, class, or method to trace its exact AST callers and callees across files and folders with GPU-accelerated curved `<canvas>` arrows and numbered call-sequence badges (`#1`, `#2`, `#3`…):
  * **Overlay Mode:** Automatically zooms to frame all focused elements, auto-expands only folders participating in the flow while keeping unrelated folders collapsed, temporarily spreads any overlapping folders without overwriting your saved layout, and cleanly restores both your exact coordinates and collapsed states on **Exit Flow**.
  * **Isolate Flow Mode:** Switches to a distraction-free 3-column stage (`← Callers` → `◎ Focus Target` → `Callees →`) with syntax-highlighted call-site snippets, bright target/callee highlights, and one-click readable card expansion.
  * **Direction, Depth & Floating Focus Control Bar:** Filter by **Both / Callers / Callees**, expand from **1 hop → 2 hops → Chain**, step back through focus history, and drag or horizontally resize the floating Focus Bar cleanly from compact 3-row mode to a single-row bar (double-click edge handle to toggle).
* **Skyline Masonry Folders, Persistent Layout & Collapsible Classes:** Multi-column folder cards pack compactly with zero overlaps, remember per-episode positions so collapsing/expanding never re-shuffles the canvas, collapse in `<5 ms`, and render classes with methods as pure folder-like collapsible headers with member counts and per-method diffs.
* **Interactive Metro Navigator Canvas:** Drag to pan and zoom the left track/episode metro graph (`Ctrl + Wheel`, `−`/`100%`/`+`/`◎`), with automatic horizontal glide along deep branches and a localized control legend in all 10 UI languages.
* **Episode-by-Episode Visual State & Cross-Track History:**
  * 🟢 **Green (`added`):** Files and functions introduced in the selected episode.
  * 🟠 **Orange (`modified`):** Files and functions edited in the selected episode, with built-in inline diffs (`contentBefore` ↔ `contentAfter`) and smooth `Ctrl + Wheel` scrolling.
  * 🟣 **Purple (`renamed`):** Renamed symbols tracked across episodes.
  * **Cross-Track Element Version Collector:** Right-click any function or class on the canvas to collect and compare **all historical versions of that single element** across every track in the project.

#### Interactive Call & Dependency Flow (Overlay, Isolate Flow, Chain Depth & Resizable Focus Bar)
<p align="center">
  <img src="media/gifs/call_flow_focus.gif" alt="Chronex Evolution Map — Interactive Call and Dependency Flow" width="100%" />
</p>

#### AI Mode & Visual Evolution Map
<p align="center">
  <img src="media/gifs/ai_mode_evolution_map.gif" alt="Chronex AI Mode and Evolution Map" width="100%" />
</p>

---

### 2. 🕸️ Structure of History (Project Graph)
A bird's-eye interactive network graph of your entire repository's branching evolution.
* **Dynamic Container-Based Track Layout:** Each track and its files/events/labels are measured as an exact asymmetric container and packed horizontally with clean, uniform spacing—zero overlaps and no wasted gaps while keeping vertical timeline coordinates intact.
* **Tracks, Checkpoints & Branched Files:** Visualize how idea tracks fork from `main`, where checkpoints were pinned, and which files belong to each branch.
* **★ Mainstream Lineage Path:** Clearly highlights the accepted **Mainstream** path (`main → ...`) from the root track to the current Mainstream tip, both on the graph nodes and in the interactive header bar.
* **Direct Graph Context Menu:** Right-click any track or file node directly on the graph to switch tracks, open a track's timeline, clone/rename/archive a branch, or compare a historical file against your current workspace.

---

### 3. ⏱️ Track History (Track Timeline)
Dive inside any single Track to inspect its chronological rhythm and activity sessions.
* **Activity Heat-Bars & Idle Gap Compression:** Automatically compresses long idle breaks (e.g. overnight or weekend gaps) so active coding sessions sit side-by-side on an interactive 2D timeline.
* **Interactive Time Ruler:** Drag the vertical time cursor to any moment in the track's life, inspect the exact state of files at the start or end of an activity block, or **branch a brand-new Track from any exact timestamp**.

---

### 4. 📜 File History (File History & Diff Time-Machine)
A dedicated Monaco-powered time machine for any individual file (in the current track or across its entire lineage).
* **Commit & Change Stepping:** Step backward and forward through every micro-save and checkpoint with colored Monaco Diff highlights, and click the Diff header to cycle smoothly between **50% → 100% full screen → hidden → 50%**.
* **Arbitrary Two-Point Comparison:** Select any historical version (`Select for Compare`) and compare it side-by-side against any other commit or checkpoint on the timeline.
* **Custom Syntax Highlighting & Instant Restore:** Includes custom syntax palettes (`Chronex`, `Monokai`, `VS Dark`, `VS Light`), one-click file export (`Save As`), and instant **Create Track from This Version**.

<p align="center">
  <img src="media/gifs/time_machine_diff.gif" alt="Chronex File History and 3-Mode Monaco Diff" width="100%" />
</p>

---

### 5. 🧪 Fearless Experimentation in Chronicle Explorer
* **Parallel Realities (Tracks):** Want to test a risky refactoring? Create a **Track**. Switching tracks automatically reconstructs your workspace files to the exact state of that track.
* **★ Mainstream Marker:** Mark the winning experimental branch as **Mainstream** (`Set as Mainstream`) right from the Chronicle Explorer context menu — no need to manually copy code back and forth between folders.
* **📌 Quick Access (Root Shortcuts):** Deeply nested experimental tracks can be pinned directly to the root of the explorer as shortcuts (`Pin to Quick Access`). They mirror the underlying track with full subfolders (`Files`, `Checkpoints`), custom display aliases, and rich lineage tooltips without messy physical branch merges.
* **🧰 Workshop Track Links:** Attach direct shortcuts to specific tracks into your Workshop workbenches for seamless cross-branch navigation while organizing research and tasks.

<p align="center">
  <img src="media/gifs/tracks_and_checkpoints.gif" alt="Chronex Tracks and Checkpoints" width="100%" />
</p>

---

## 📦 Chronex Transfer: The Educational Standard

Chronex features a proprietary **Patching Engine** designed for extreme efficiency and education.

* **🚀 Compact Compression:** Our custom compressor generates the smallest possible patch files in the industry. Share entire project histories in kilobytes.
* **Full Context Export:** Don't just send the final code; send the *journey*. Export a Track and send it to a colleague.
* **🔄 Track Merge & Sync on Import:** When importing an exported `.chronex` track file where the track already exists in your workspace, choose **Merge (Update Track)**. Chronex calculates the full delta between the local state and the imported state (`generateDeltaBetweenStates`), merges the changes, updates your workspace, and records a synthetic merge episode in the track's evolution log.
* **⚖️ Cross-Track & Workspace File Diffs:** Select any file via **Select for Compare** (`chronex.selectForCompare` / `chronex.trackfile.selectForCompare`) and compare it side-by-side with another file or version using **Compare with Selected**. Right-click any historical track file in Chronicle Explorer to run **Compare with Current Workspace** using native VS Code diff views.
* **👨‍🏫 The "Replay" Mode:** Perfect for Education and Code Review. Teachers can import a student's track and **replay their thought process step-by-step**. Verify authentic work, see how the solution evolved, and grade the *logic*, not just the result.

---

## 🤖 Chronex for AI Agents (Model Context Protocol)

As autonomous AI coding assistants (such as **Claude Code**, **Gemini Antigravity**, **Cursor**, **Roo-Code**, and **Cline**) become central to software development, **Chronex serves as the ultimate local safety net and experimentation workspace**.

### 🌟 Why Chronex is the Ideal Companion for AI Agents

* **🧪 Fearless Micro-Iterations without Git Clutter:** AI agents frequently test aggressive hypotheses and touch dozens of files. Standard Git branches are too heavy, risk dirty working trees, and create stash conflicts. Chronex provides instant, zero-overhead **Tracks** (idea sandboxes) where agents can experiment freely without touching Git branches.
* **🔀 Instant Multi-Branch Explorations:** Prompt an agent to generate multiple alternative solutions (e.g. `ai/fast-fix` vs. `ai/clean-architecture`). The agent can spawn both tracks independently, allowing you to switch between them in one click.
* **⏪ One-Shot Instant Rollback:** If an agent's code breaks unit tests or produces regressions, a single tool call (`chronex_switch_track` or checkpoint restore) reverts the workspace to an exact known good state in milliseconds.
* **⭐ Dynamic Mainstream Lineage:** In the Chronicle Explorer, you can mark any track as the accepted **Mainstream** (`main → ...`). When the accepted direction of the project forks into an experimental branch, there is no need to manually copy files between branches — simply mark that track as Mainstream. Both the UI (Chronicle Explorer, Evolution Map, Structure of History) and AI agents automatically trace the full Mainstream path from root to tip.
* **⚡ Token-Efficient Entity & Caller Search:** Instead of opening and reading hundreds of lines across whole files, agents can query functions, classes, and methods directly (`chronex_find_entity`), locate all functions that call a given symbol (`chronex_find_callers`), compare an entity's implementation across `mainstream`, `active`, or all tracks (`chronex_compare_entity_across_tracks`), and inspect every historical version of an element (`chronex_get_entity_history`).
* **🏛️ Shared Workshop & Live Notes for Human-AI Collaboration:** Agents can create task **Workbenches** (`chronex_workshop_create_workbench`), populate them with the files under active work (`chronex_workshop_manage_files`), create, update and delete live Markdown notes and interactive checklists (`- [ ]` / `- [x]`) for the user (`chronex_workshop_create_note`, `chronex_workshop_create_or_update_note`, `chronex_workshop_delete_note`), and clean up file links from the workbench once work is finished while preserving the notes (`action: "clear_files"`).
* **🤖 AI Mode — History Without Extra Calls:** Turn on AI mode and every change an agent writes to disk (console, scripts, any tool) lands in the Chronicle automatically, marked `ai`, without the "modified outside of VS Code" dialog. See [AI Mode](#-ai-mode-automatic-history-for-agent-edits) below.
* **🗺️ Human-in-the-Loop Visual Evolution:** While the agent runs, you can watch changes evolve live in the **Evolution Map** and trace how functions migrate across the project over time.

---

### 📊 Healthy Context & Token Savings (Real-World Benchmark)

Beyond continuous local history and instant rollback, Chronex solves a hidden bottleneck of AI coding: **Context Rot** — bloating the LLM's context window by repeatedly reading and re-reading entire multi-thousand-line files just to inspect one function, trace its callers, or check how it evolved.

**How Chronex achieves this:**
1. **Sharded Local AST Index (`.chronicles/indices/shards/`):** Every tracked edit updates a lightweight local index of functions, methods, classes, and imports across tracks.
2. **Targeted Extraction (`chronex_find_entity`, `chronex_find_callers`, `chronex_get_entity_history`):** Instead of dumping entire files into the prompt, an agent (or a cheap/fast sub-model) fetches only the exact function body, its call sites, or its historical versions reconstructed from compact `@fishan/cdiff` deltas.

**Measured on a real tracked repository** (`330` files, `27` tracks, `96` checkpoints, `49,684` indexed entities — inspecting function `fee_manifest` inside a `169 KB` source file, estimated at `chars / 4`):

| Agent Task | Standard File Reading | Chronex MCP | Context Saved |
|---|---:|---:|---:|
| Find & read target function body (`chronex_find_entity`) | ~43,251 tokens | **~376 tokens** | **99.1% (115× smaller)** |
| Find callers across project (`chronex_find_callers`) | ~43,251 tokens | **~24 tokens** | **99.9%** |
| Collect 5 historical versions of one function (`chronex_get_entity_history`) | ~216,254 tokens *(overflows 200k window)* | **~393 tokens** | **99.8% (550× smaller)** |

> *Fairness note:* On small files (100–300 lines), typical savings are **5×–15×**. The larger the file or the deeper the historical comparison across commits/tracks, the more dramatic the reduction — keeping the context window clean, fast, and focused for the main reasoning model.

<details>
<summary><strong>🧭 Ready-to-Use AI Workflow Prompts (Playbooks) — Click to expand</strong></summary>

#### 1. Disciplined Task Workflow (Workbench → TODO → Track → Checkpoints)
```text
Work on this task using the Chronex disciplined workflow:
1. Create a Workshop Workbench for this task (`chronex_workshop_create_workbench`) and a Markdown TODO checklist note inside it (`chronex_workshop_create_note`).
2. Before editing any files, create an isolated Track (`chronex_create_track`) and pin a baseline Checkpoint (`chronex_create_checkpoint`, e.g. "Start: <task>").
3. Use `chronex_find_entity` and `chronex_find_callers` to locate code instead of reading whole large files.
4. Wrap disk edits with `chronex_begin_external_edit` / `chronex_end_external_edit` (or `chronex_commit_changes`).
5. As each step finishes, check off items `- [x]` in the Workshop TODO note and pin a named Checkpoint for every completed milestone.
6. Leave concise review explanations on tricky lines using `chronex_margin_note_add` (never leave temporary AI comments in source code).
7. When the task is verified, mark the Track as Mainstream (`chronex_set_mainstream`) and clear temporary file links from the Workbench while keeping our notes.
```

#### 2. Safe A/B Experiment (Test 2 Approaches Without Touching Git)
```text
I want to test two alternative approaches without risking our current working state:
1. Pin a safety Checkpoint on the current track (`chronex_create_checkpoint`: "Before A/B experiment").
2. Create Track A (`exp/approach-a`), implement the first solution, and commit via Chronex.
3. Switch back to the baseline track (`chronex_switch_track`), create Track B (`exp/approach-b`), and implement the second solution.
4. Compare the key changed functions across both tracks using `chronex_compare_entity_across_tracks` and summarize pros/cons so I can pick the winner as Mainstream.
```

#### 3. Anti-Context-Rot & Token Savings (For Long Sessions)
```text
Keep our context window clean and minimize token usage using Chronex MCP:
- Never read entire large files when you only need one function or its callers—call `chronex_find_entity`, `chronex_find_callers`, and `chronex_get_recent_episodes` first.
- If we need to understand why a function changed previously, call `chronex_get_entity_history` instead of reading multiple full file versions.
- Summarize our current progress into a Workshop note so even a fresh chat session can resume instantly.
```

#### 4. AI Code Review via Private Margin Notes (Zero Git Noise)
```text
Review all changes from our recent Chronex episodes (`chronex_get_recent_episodes`).
For every potential bug, edge case, or architectural trade-off, attach a private inline Margin Note directly on that line using `chronex_margin_note_add`—do NOT edit source files or pollute Git. Then create a summary checklist in our Workshop note.
```

</details>

---

### 🤖 AI Mode: Automatic History for Agent Edits

Agents usually edit files from the console, not in the VS Code editor. Without AI mode Chronex sees such changes only when you open the file, and then asks what to do with them in a modal dialog. AI mode removes that step.

**How to use it.** AI Mode is **enabled by default** once Chronicle tracking starts. You can toggle it anytime via the **robot button** in the Chronicle panel toolbar. The state is stored in `chronex.aiMode.enabled`, so it survives restarts. Internal Chronex metadata (`.chronex`, `.chronicles`, `.workshop`) and secret files (`.env`, `*.pem`, `*.key`) are always excluded by default.

**What it does while on:**
* Watches the workspace on disk. 1.5 s after the last change (and at least every 10 s during continuous writes) it makes **one commit for all changed files**, marked `source: "ai"`.
* Deleting a file or a folder is recorded as a deletion, so the file can be restored from history.
* No "modified outside of VS Code" dialog: a changed file you open is committed silently.
* **Your own editing works exactly as before.** Typing in the editor is still batched by the debounce / interval timers and manual save, and is not marked `ai`. Files saved by VS Code (including auto-save) are left to that normal flow. Files with unsaved editor changes are skipped by AI mode.
* Track switches, reverts and restores made by Chronex itself are not mistaken for agent edits.

**Filters (Settings → Chronex):**

| Setting | Default | Meaning |
|---|---|---|
| `chronex.exclude` | dependencies, VCS and IDE folders, build output, caches, `*.log`, `*.tmp`, `*.lock`, `.env*`, keys | Glob patterns Chronex never tracks. A project's own list replaces the default one. |
| `chronex.aiMode.enabled` | `true` | AI mode on/off (enabled by default; toggleable from the Chronicle toolbar). |
| `chronex.aiMode.exclude` | `_backup_deleted_*`, `_wip_*`, `_check`, `graphify-out`, `__pycache__`, `holo_data` | Glob patterns AI mode ignores, in addition to `chronex.exclude`. |
| `chronex.aiMode.include` | `[]` | If not empty, only matching paths are watched (e.g. `src/**`). Empty = whole workspace. |
| `chronex.aiMode.debounce` | `1500` | Milliseconds of quiet before the batch commit. |
| `chronex.aiMode.burstThreshold` | `10` | Pause AI Mode and offer to exclude a folder when this many new files appear at once (or cycle create → quick delete). `0` = disabled. |

Binary files and files over 5 MB are skipped, and exclusion patterns match dot-folders and dot-files inside excluded directories (e.g. `node_modules/.cache/**`, `dist/.htaccess`). A rename on disk is recorded as delete + create. Changes made while AI mode was off are not scanned; they are picked up on the next change or when the file is opened. `chronex_status` reports `aiModeActive`, so an agent can check whether it still needs `chronex_commit_changes`.

---

### 🔌 Connecting via Model Context Protocol (MCP)

Chronex includes a built-in **Model Context Protocol (MCP)** server over standard I/O (`stdio`). It features a hybrid dual-layer engine:
* **Live VS Code Bridge:** When VS Code is open, agent actions (creating tracks, switching branches, creating checkpoints, managing Workshop workbenches and notes) update workspace files, editor tabs, and UI graphs in real time.
* **Headless Disk Fallback:** When VS Code is closed, the MCP server reads `.chronicles` and `.chronex` directly from disk so agents can inspect history, tracks, code entities, workbenches, and notes offline.

#### 1-Prompt AI Agent Auto-Setup & Agent Skill (`SKILL.md`)
Tell any AI coding agent (Claude Code, Cursor, Antigravity, Codex, Cline):
> `Fetch and follow https://chronexplorer.dev/setup.md to install and configure Chronex (extension, MCP server, and SKILL.md) for me.`

Or install the official Agent Skill directly so your agents automatically use token-saving function/caller search (`chronex_find_entity`, `chronex_find_callers`), create safety checkpoints before refactors, and leave inline Margin Notes:
```bash
npx skills add fishan/chronex
```

#### Connect an Agent with a Copied Prompt
Press **Start Chronicle Tracking** (`▶`) and choose **Copy Prompt for AI Agent** in the window that opens, or click the plug button in the Chronicle panel at any time. Paste the prompt into the chat of Claude Code, Antigravity, Cursor or another agent opened in the same project.

The prompt already contains the path to the server and to your project. The agent connects Chronex for this project only, adds a short Chronex block to its project instruction file so that it keeps using the tools in later sessions, and checks the connection with `chronex_status`.

#### One-Click Configuration in VS Code
Inside VS Code, open the Command Palette (`Ctrl+Shift+P` / `Cmd+Shift+P`) and run:  
**`Chronex: Copy MCP Server Config for AI Agents`**  
This automatically copies the ready-to-use JSON configuration snippet to your clipboard.

#### 1. Claude Code (CLI)
Add Chronex to your Claude Code setup:
```bash
claude mcp add chronex -- node <path-to-chronex>/out/mcp/server.js --workspace <path-to-your-project>
```

#### 2. Gemini Antigravity / Cursor / Claude Desktop
Add Chronex to your `mcp.json` or `claude_desktop_config.json`:
```json
{
  "mcpServers": {
    "chronex": {
      "command": "node",
      "args": [
        "<path-to-chronex>/out/mcp/server.js",
        "--workspace",
        "${workspaceFolder}"
      ]
    }
  }
}
```

#### Available MCP Tools for Agents (35 Tools)

##### 1. Tracks, Mainstream & History
| Tool | Parameters | Description |
|---|---|---|
| `chronex_status` | *(none)* | Get active track, Mainstream track & lineage path (`main → ...`), workspace root, tracking summary, and whether AI mode is on (`aiModeActive`). |
| `chronex_list_tracks` | *(none)* | List all tracks (idea branches) with hierarchy, status, `isMainstream`, `inMainstreamLineage`, and creation timestamps. |
| `chronex_create_track` | `name` (required) | Create a new isolated track for an agent experiment or feature branch. |
| `chronex_switch_track` | `trackId` (required) | Switch workspace files to an existing track (reconstructing file state for that track). |
| `chronex_set_mainstream` | `trackId` (required) | Mark an existing track as the accepted Mainstream (by ID or name), updating the accepted project direction path (`main → ...`). |
| `chronex_create_checkpoint` | `name` (required), `comment` | Save a milestone snapshot with a title and optional comment. |
| `chronex_list_checkpoints` | *(none)* | List checkpoints across project tracks. |
| `chronex_get_file_history` | `filePath` (or `path`) | Read granular commit deltas and historical versions for a file or the whole workspace. |
| `chronex_get_recent_episodes` | `limit`, `offset`, `pathPrefix`, `scope` (`active`/`mainstream`/`track`/`all`), `trackId` | Get grouped editing episodes with added/modified/deleted files and element-level changes, supporting pagination and path filtering. |

##### 2. Quick Access & Pinned Track Shortcuts
| Tool | Parameters | Description |
|---|---|---|
| `chronex_pin_track` | `trackId` (required), `aliasName` | Pin a track to Quick Access (root shortcuts) for immediate one-click visibility and access from the root tree, without restructuring or merging physical track history. |
| `chronex_unpin_track` | `trackId` (required) | Remove a pinned track shortcut from Quick Access. |
| `chronex_list_pinned_tracks` | *(none)* | List all tracks currently pinned in Quick Access (root shortcuts). |

##### 3. Code Entities & Cross-Track Intelligence (Token-Saving AST Search)
| Tool | Parameters | Description |
|---|---|---|
| `chronex_find_entity` | `query` (required), `type`, `filePath`, `scope` (`active`/`mainstream`/`track`/`all`), `trackId`, `includeContent` | Fast search for functions, methods, classes, interfaces, or variables. Returns exact code bodies and line ranges without opening entire files. |
| `chronex_find_callers` | `symbol` (required), `filePath`, `scope` (`active`/`mainstream`/`track`/`all`), `trackId`, `includeCallerContent` | Find all functions/methods that call or reference a target symbol, returning the caller function signature, call lines, or full caller body. |
| `chronex_compare_entity_across_tracks` | `entityName` (required), `filePath`, `baseTrackId`, `targetTrackId` | Compare an entity (function/class) across tracks (defaults to Mainstream vs target or all), grouping identical implementations by normalized hash. |
| `chronex_get_entity_history` | `filePath` (required), `entityName` (required), `occurrenceIndex` | Collect all historical versions of a code element across commits and tracks (equivalent to *"Show Element Versions"* in the Evolution Map). |
| `chronex_read_track_file_or_entity` | `filePath` (required), `entityName`, `scope` (`mainstream`/`active`/`track`), `trackId` | Read a file or a specific function/class from any track without switching workspace files on disk. |

##### 4. Workshop & Notes (Human-AI Collaboration)
| Tool | Parameters | Description |
|---|---|---|
| `chronex_workshop_list` | *(none)* | List all Workbenches, attached project files, creation/track metadata, and Markdown notes with checklist progress (`checked / total`). |
| `chronex_workshop_create_workbench` | `name` (required), `parentWorkbenchId`, `description`, `color`, `trackId`, `filePaths` | Create a new Workbench in the Workshop (optionally at root or nested, recording the track and attaching project files). |
| `chronex_workshop_manage_files` | `action` (`add`/`remove`/`set`/`clear_files`) (required), `workbenchId`, `workbenchName`, `filePaths` | Add, remove, replace (`set`), or clear (`clear_files`) project file links in a Workbench while keeping all notes inside intact. |
| `chronex_workshop_create_note` | `title` (required), `content`, `workbenchId`, `workbenchName` | Create a **new** Markdown note (always new, even if a note with the same title exists) at the Workshop root or in a Workbench. Returns its `noteId`. |
| `chronex_workshop_create_or_update_note` | `title`, `noteId`, `workbenchId`, `workbenchName`, `content`, `mode` (`replace`/`append`/`toggle_checklist`), `checklistItemText`, `checked` | Create or update a Markdown note inside a Workbench (`replace`, `append`, or `toggle_checklist` to check/uncheck `- [ ]` task items). |
| `chronex_workshop_read_note` | `noteId`, `title`, `workbenchId` | Read the full Markdown content and parsed checklist items of any Workshop note. |
| `chronex_workshop_delete_note` | `noteId` or `title`, `workbenchId` | Delete a note: removes it from its Workbench and moves its `.md` file to the system trash. By title it deletes only when exactly one note matches; otherwise the error lists the matching IDs. |
| `chronex_margin_note_add` | `filePath` (required), `line` (required, 1-based), `body` (required), `anchorText` | Attach a private Markdown **Margin Note** to a specific line of a workspace file (stored in `.workshop/margin-notes.json`, never in source code or Git). Renders inline in VS Code and tracks line shifts automatically. |
| `chronex_margin_note_list` | `filePath` | List all Margin Notes in the workspace, optionally filtered by file path. |
| `chronex_margin_note_delete` | `noteId` (required) | Delete a Margin Note by ID (closes its inline thread in VS Code immediately). |

##### 5. File Tracking, Workspace Discovery & Storage Integrity
| Tool | Parameters | Description |
|---|---|---|
| `chronex_list_untracked` | `limit`, `offset`, `pathPrefix` | Find modified or newly created files in the workspace that are currently untracked by Chronex, with pagination and path prefix filtering. |
| `chronex_create_file` | `path` (required), `content` (required) | Create a new file in the workspace and immediately place it under Chronex tracking and versioning. |
| `chronex_track_files` | `paths` (required) | Explicitly bring existing untracked workspace files under Chronex tracking. Automatically reconstructs baseline from parent lineage or main if present. |
| `chronex_untrack` | `paths` (required) | Remove files from Chronex active track monitoring without deleting them from the filesystem. |
| `chronex_verify_storage` | *(none)* | Verify integrity of local Chronex storage (`.chronexed` index, daily `logs/*.json`, and all delta chunk offsets/lengths) and report any corruption or missing references. |

##### 6. AI Agent Editing & Atomic Commits
| Tool | Parameters | Description |
|---|---|---|
| `chronex_commit_changes` | `paths`, `message`, `source` (`ai`/`human`) | Immediately reads modified tracked files from disk and creates an atomic Chronex commit without debounce delay or UI modal prompts. Recommended after AI agents finish file edits when [AI mode](#-ai-mode-automatic-history-for-agent-edits) is off (with AI mode on, commits happen automatically). |
| `chronex_begin_external_edit` | `paths` | Activates external edit mode to suppress VS Code modal dialogs ("file modified outside VS Code") while an AI agent edits files via console or scripts. Auto-expires after 30 minutes. |
| `chronex_end_external_edit` | *(none)* | Deactivates external edit mode and automatically creates a commit for all modified tracked files. |

---

## 🛠️ Building from Source

If you are compiling Chronex from the source code, you need to manually configure the editor core:

1.  **Download Monaco Editor:** Download the Monaco Editor package.
2.  **Place in Root:** Extract the files and place them in a folder named `monaco-editor` in the root directory of this project.
    * Structure should look like: `project_root/monaco-editor/...`
3.  **Compile:** Run the standard build commands.

---

## 🔧 Debugging and testing Chronex

1.  Clone the repository and follow the **Building from Source** instructions above.
2.  Press `F5` to launch the extension in a new VS Code window.
3.  **Start tracking.** Chronex will start watching and recording the history of changes. 
4.  **Just write code.** Chronex will catch you if you fall.

---

## ⚖️ License & Source Availability

**Chronex is Source Available (dual-licensed under `PolyForm-Noncommercial-1.0.0` and a Commercial License).**

Required Notice: Copyright (c) 2025-present Aleks Fishan (https://chronexplorer.dev)

We believe in trust through transparency. You can inspect the full source code in this repository to verify security and data privacy.

### ✅ Free for Noncommercial Use (`PolyForm-Noncommercial-1.0.0`)
* Personal projects, hobbies, research, and self-education.
* Non-commercial Open Source development.
* **Students, Teachers & Nonprofits:** Free for educational institutions, charities, and noncommercial organizations.

### 💼 Commercial Use
Use in a commercial environment (companies, agencies, paid freelance work, business products) requires a **Paid Commercial License** ([chronexplorer.dev](https://chronexplorer.dev)).

> See [LICENSE.md](LICENSE.md) for the full PolyForm Noncommercial License 1.0.0 terms and [COMMERCIAL_LICENSE.md](COMMERCIAL_LICENSE.md) for commercial licensing details.

---

## 📄 Third-Party Notices

This software includes components licensed under open-source licenses. 
For full details, credits, and license texts, please refer to [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt).

---


## 🔧 Getting Started

1. Install **Chronex** from the VS Code Marketplace.
2. Click the **Chronex** icon in the Activity Bar.
3. Click **Start Chronicle Tracking** (`▶`) in the **Chronicle** panel. On the very first launch in a workspace, Chronex runs a quick **Initialization Wizard** where you choose where to store `.chronicles` (inside the project or in an external folder) and confirm exclusion rules.
4. **Just write code.** Chronex records compact deltas in the background and catches you if you fall.

---

## 🤝 Feedback & Support

* **Contact:** chronexplorer@gmail.com
* **Issues:** Report on [GitHub](https://github.com/fishan/chronex/issues).

<p align="center">
  Made with ❤️ by Aleks Fishan
</p>