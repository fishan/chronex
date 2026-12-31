// test/suite/deleted_files.test.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { TestHarness } from './harness';
import { ChronexDiskReader } from '../../mcp/disk-reader';
import { ChronicleTreeItem } from '../../models/chronicle.models';
import { ChroniclesProvider } from '../../providers/ChronicleProvider';
import { ReadOnlyContentProvider } from '../../providers/ReadOnlyContentProvider';
import { registerDeletedFileCommands } from '../../providers/deletedFileActions';
import { matchesExclude, resolveDeletedFileLocation } from '../../utils';

const testTimeout = 90000;

suite('Chronicle: deleted files and default exclusions', () => {
    let harness: TestHarness;
    let provider: ChroniclesProvider;
    let trackId: string;
    let clipboardText = ''; // stands in for the system clipboard, so that tests do not overwrite it
    // Handlers are captured, not registered: the installed extension may already own these command ids.
    const handlers = new Map<string, (item?: unknown) => Promise<unknown>>();

    const deletedItem = async (relativePath: string): Promise<ChronicleTreeItem> => {
        const folder = new ChronicleTreeItem('Deleted', vscode.TreeItemCollapsibleState.Collapsed, 'deleted-files-folder', trackId);
        const items = await provider.getChildren(folder) as ChronicleTreeItem[];
        const item = items.find(i => i.relativePath === relativePath);
        assert.ok(item, `${relativePath} must be listed among deleted files`);
        return item!;
    };
    const hover = async (item: ChronicleTreeItem): Promise<string> => {
        const treeItem = provider.getTreeItem(item) as vscode.TreeItem;
        assert.strictEqual(treeItem.tooltip, undefined, 'The tooltip must be left for resolveTreeItem');
        const resolved = await provider.resolveTreeItem(treeItem, item, new vscode.CancellationTokenSource().token);
        return (resolved.tooltip as vscode.MarkdownString).value;
    };

    suiteSetup(async function () {
        this.timeout(testTimeout);
        harness = new TestHarness();
        await harness.setup();
        const trackService = harness.getService('trackService');
        const historyService = harness.getService('historyService');
        const chronicleService = harness.getService('chronicleService');
        await chronicleService.startTracking();
        trackId = trackService.getActiveTrackId()!;
        provider = new ChroniclesProvider(chronicleService, trackService, historyService);

        const stub = sinon.stub(vscode.commands, 'registerCommand').callsFake((id: string, handler: any) => {
            handlers.set(id, handler);
            return new vscode.Disposable(() => undefined);
        });
        registerDeletedFileCommands({ subscriptions: [] } as any, trackService, historyService, {
            readText: async () => clipboardText,
            writeText: async text => { clipboardText = text; }
        });
        stub.restore();

        await harness.writeFile('docs/old/guide.txt', 'first\nsecond\n');
        await harness.deleteFile('docs/old/guide.txt');
        await chronicleService.waitForCommitCompletion();
    });

    suiteTeardown(async () => { await harness.cleanup(); });

    test('Tooltip shows deletion time, location, track, and safe MarkdownString with ThemeIcons', async () => {
        const item = await deletedItem('docs/old/guide.txt');
        const treeItem = provider.getTreeItem(item) as vscode.TreeItem;
        assert.strictEqual(treeItem.tooltip, undefined, 'The tooltip must be left for resolveTreeItem');
        assert.strictEqual(treeItem.contextValue, 'trackfile-deleted-active');
        assert.strictEqual(treeItem.command?.command, 'chronex.track.openTrackFile');

        const resolved = await provider.resolveTreeItem(treeItem, item, new vscode.CancellationTokenSource().token);
        const md = resolved.tooltip as vscode.MarkdownString;
        assert.ok(md instanceof vscode.MarkdownString, 'Tooltip must be a MarkdownString');
        assert.strictEqual(md.isTrusted, false, 'Tooltip must not be trusted (prevents command: link injection)');
        assert.strictEqual(md.supportThemeIcons, true, 'Tooltip must enable ThemeIcons');

        const text = md.value;
        assert.ok(item.lastModified && Date.now() - item.lastModified < 60000, 'Deletion time must be recorded');
        assert.ok(text.includes('$(trash) `guide.txt`'), text);
        assert.ok(text.includes('$(clock)'), text);
        assert.ok(text.includes(new Date(item.lastModified!).toLocaleString()), text);
        assert.ok(text.includes('$(folder)') && text.includes('`docs/old`'), text);
        assert.ok(text.includes('$(file)') && text.includes(path.join(harness.workspaceRoot, 'docs', 'old', 'guide.txt')), text);
        assert.ok(text.includes('$(git-branch)') && text.includes('`main`'), text);
        assert.ok(text.includes('$(note)') && text.includes('2 lines'), text);
        assert.ok(!text.includes('no longer exists'), text);
        assert.ok(!text.includes('exists on disk again'), text);
        assert.ok(String(item.description).endsWith(' · docs/old'), String(item.description));
    });

    test('Tooltip handles root files, Tracked since, recreated file on disk, no saved content, and cancelled hover', async () => {
        const chronicleService = harness.getService('chronicleService');
        const trackService = harness.getService('trackService');

        // 1. Multi-commit file in project root -> shows "Tracked since" and "project root" (no " · ." suffix)
        await harness.writeFile('root_note.txt', 'v1\n');
        await new Promise(r => setTimeout(r, 1100));
        await harness.writeFile('root_note.txt', 'v1\nv2\n');
        await harness.deleteFile('root_note.txt');
        await chronicleService.waitForCommitCompletion();

        const rootItem = await deletedItem('root_note.txt');
        const rootText = await hover(rootItem);
        assert.ok(rootText.includes('project root'), `Expected "project root" in tooltip: ${rootText}`);
        assert.ok(rootText.includes('$(history)') && rootText.includes('Tracked since'), `Expected "Tracked since" in tooltip: ${rootText}`);
        assert.ok(!String(rootItem.description).endsWith(' · .'), `Root file description must not end with " · .": ${rootItem.description}`);

        // 2. Recreated file on disk -> shows info notice in tooltip
        fs.writeFileSync(path.join(harness.workspaceRoot, 'root_note.txt'), 'recreated\n', 'utf8');
        try {
            const recreatedText = await hover(await deletedItem('root_note.txt'));
            assert.ok(
                recreatedText.includes('$(info)') && recreatedText.includes('A file with this path exists on disk again.'),
                `Expected recreated-on-disk notice in tooltip: ${recreatedText}`
            );
        } finally {
            if (fs.existsSync(path.join(harness.workspaceRoot, 'root_note.txt'))) {
                fs.unlinkSync(path.join(harness.workspaceRoot, 'root_note.txt'));
            }
        }

        // 3. Deleted entry with no saved content chunks -> tooltip says "no saved content" & saveLastVersionAs warns
        const activeTrack = trackService.findTrackById(trackService.getRootTrack(), trackId)!;
        const now = Date.now();
        activeTrack.files.push({
            path: 'ghost/empty_history.txt',
            status: 'deleted',
            firstCommitTimestamp: now,
            lastCommitTimestamp: now,
            commitCount: 1
        });
        const ghostItem = await deletedItem('ghost/empty_history.txt');
        const ghostText = await hover(ghostItem);
        assert.ok(ghostText.includes('no saved content'), `Expected "no saved content" in tooltip: ${ghostText}`);

        const warnStub = sinon.stub(vscode.window, 'showWarningMessage').resolves(undefined);
        const saveDialogStub = sinon.stub(vscode.window, 'showSaveDialog').resolves(undefined);
        try {
            await handlers.get('chronex.trackfile.saveLastVersionAs')!(ghostItem);
            assert.ok(warnStub.calledOnce, 'saveLastVersionAs must warn when no saved content exists');
            assert.ok(String(warnStub.firstCall.args[0]).includes('No saved content found'), String(warnStub.firstCall.args[0]));
            assert.ok(saveDialogStub.notCalled, 'Save dialog must not open when there is no saved content');
        } finally {
            warnStub.restore();
            saveDialogStub.restore();
            activeTrack.files = activeTrack.files.filter(f => f.path !== 'ghost/empty_history.txt');
        }

        // 4. Cancelled hover token must NOT attach a tooltip
        const cancelSource = new vscode.CancellationTokenSource();
        cancelSource.cancel();
        const freshItem = await deletedItem('docs/old/guide.txt');
        const ti = provider.getTreeItem(freshItem) as vscode.TreeItem;
        const unresolved = await provider.resolveTreeItem(ti, freshItem, cancelSource.token);
        assert.strictEqual(unresolved.tooltip, undefined, 'Cancelled resolveTreeItem must leave tooltip undefined');
    });

    test('Non-deleted tree items get eager tooltips so resolveTreeItem only runs for deleted files', async () => {
        await harness.writeFile('src/alive.ts', 'export const ok = 1;\n');
        await harness.getService('chronicleService').waitForCommitCompletion();

        const rootItems = await provider.getChildren();
        assert.ok(rootItems.length >= 2, 'Root should return mainstream-info and root track');
        for (const ri of rootItems) {
            const ti = provider.getTreeItem(ri);
            assert.notStrictEqual(ti.tooltip, undefined, `Root item ${ri.itemType} must have an eager tooltip`);
        }

        const filesFolder = new ChronicleTreeItem('Files', vscode.TreeItemCollapsibleState.Collapsed, 'files-folder', trackId);
        assert.notStrictEqual(provider.getTreeItem(filesFolder).tooltip, undefined, 'files-folder must have an eager tooltip');

        const deletedFolder = new ChronicleTreeItem('Deleted', vscode.TreeItemCollapsibleState.Collapsed, 'deleted-files-folder', trackId);
        const deletedFolderTi = provider.getTreeItem(deletedFolder);
        assert.notStrictEqual(deletedFolderTi.tooltip, undefined, 'deleted-files-folder must have an eager tooltip');
        assert.strictEqual(deletedFolderTi.contextValue, 'deleted-files-folder');

        const presentItems = await provider.getChildren(filesFolder);
        const aliveItem = presentItems.find(i => i.relativePath === 'src/alive.ts');
        assert.ok(aliveItem, 'src/alive.ts must be in Files');
        const aliveTi = provider.getTreeItem(aliveItem!);
        assert.notStrictEqual(aliveTi.tooltip, undefined, 'Present trackfile must have an eager tooltip');
        assert.strictEqual(aliveTi.contextValue, 'trackfile-active');
    });

    test('Clicking a deleted file shows its last content', async () => {
        const uri = vscode.Uri.from({ scheme: 'chronex', path: 'docs/old/guide.txt', query: new URLSearchParams({ trackId, relativePath: 'docs/old/guide.txt' }).toString() });
        const content = await new ReadOnlyContentProvider(harness.getService('historyService')).provideTextDocumentContent(uri);
        assert.strictEqual(content?.replace(/\r\n/g, '\n'), 'first\nsecond\n');
    });

    test('Menu commands copy name/paths with status bar feedback, openLastVersion, openDeletedLocation, and saveLastVersionAs', async () => {
        const item = await deletedItem('docs/old/guide.txt');
        const target = vscode.Uri.file(path.join(harness.workspaceRoot, 'saved.txt'));
        const dialog = sinon.stub(vscode.window, 'showSaveDialog').resolves(target);
        const statusStub = sinon.stub(vscode.window, 'setStatusBarMessage').returns(new vscode.Disposable(() => undefined));
        const infoStub = sinon.stub(vscode.window, 'showInformationMessage').resolves(undefined);
        const execStub = sinon.stub(vscode.commands, 'executeCommand').resolves();
        const openExtStub = sinon.stub(vscode.env, 'openExternal').resolves(true);
        const errStub = sinon.stub(vscode.window, 'showErrorMessage').resolves(undefined);
        try {
            const copied = async (command: string) => { await handlers.get(command)!(item); return clipboardText; };
            assert.strictEqual(await copied('chronex.trackfile.copyName'), 'guide.txt');
            assert.strictEqual(await copied('chronex.trackfile.copyRelativePath'), 'docs/old/guide.txt');
            assert.strictEqual(await copied('chronex.trackfile.copyPath'), path.join(harness.workspaceRoot, 'docs', 'old', 'guide.txt'));
            assert.strictEqual(statusStub.callCount, 3, 'Each copy action must show status bar feedback');
            assert.ok(String(statusStub.firstCall.args[0]).includes('guide.txt'));

            await handlers.get('chronex.trackfile.openLastVersion')!(item);
            assert.strictEqual(execStub.firstCall.args[0], 'chronex.track.openTrackFile');
            assert.deepStrictEqual(execStub.firstCall.args[1], { trackId, relativePath: 'docs/old/guide.txt' });

            await handlers.get('chronex.trackfile.openDeletedLocation')!(item);
            assert.ok(openExtStub.calledOnce, 'openDeletedLocation must invoke vscode.env.openExternal');
            assert.strictEqual(
                (openExtStub.firstCall.args[0] as vscode.Uri).fsPath.toLowerCase(),
                path.join(harness.workspaceRoot, 'docs', 'old').toLowerCase()
            );

            await handlers.get('chronex.trackfile.saveLastVersionAs')!(item);
            assert.strictEqual(fs.readFileSync(target.fsPath, 'utf8').replace(/\r\n/g, '\n'), 'first\nsecond\n');
            assert.ok(infoStub.calledOnce && String(infoStub.firstCall.args[0]).includes('saved.txt'), 'Saving must notify user');

            // Path traversal outside workspace must be refused with an error notification
            const malicious = new ChronicleTreeItem('evil.txt', vscode.TreeItemCollapsibleState.None, 'trackfile-deleted', trackId, '../../outside/evil.txt');
            await handlers.get('chronex.trackfile.openDeletedLocation')!(malicious);
            assert.ok(errStub.calledOnce && String(errStub.firstCall.args[0]).includes('outside the workspace'), 'Traversal must show error message');
        } finally {
            dialog.restore();
            statusStub.restore();
            infoStub.restore();
            execStub.restore();
            openExtStub.restore();
            errStub.restore();
        }
    });

    test('A missing folder is reported in tooltip & notification and the nearest existing one is revealed', async () => {
        fs.rmSync(path.join(harness.workspaceRoot, 'docs', 'old'), { recursive: true, force: true });
        const item = await deletedItem('docs/old/guide.txt');
        assert.ok((await hover(item)).includes('no longer exists'));

        const execute = sinon.stub(vscode.commands, 'executeCommand').resolves();
        const infoStub = sinon.stub(vscode.window, 'showInformationMessage').resolves(undefined);
        try {
            await handlers.get('chronex.trackfile.revealDeletedLocation')!(item);
            assert.strictEqual(execute.firstCall.args[0], 'revealInExplorer');
            assert.strictEqual((execute.firstCall.args[1] as vscode.Uri).fsPath.toLowerCase(), path.join(harness.workspaceRoot, 'docs').toLowerCase());
            assert.ok(infoStub.calledOnce && String(infoStub.firstCall.args[0]).includes('no longer exists'), 'Missing folder fallback must inform the user');
        } finally {
            execute.restore();
            infoStub.restore();
        }
    });

    test('resolveDeletedFileLocation stays inside the workspace', () => {
        const root = harness.workspaceRoot;
        assert.strictEqual(resolveDeletedFileLocation(root, '../outside/file.txt'), null);
        const top = resolveDeletedFileLocation(root, 'file.txt');
        assert.ok(top?.folderExists);
        assert.strictEqual(top!.nearestFolderRelPath, '');
        const missing = resolveDeletedFileLocation(root, 'no/such/dir/file.txt');
        assert.strictEqual(missing?.folderExists, false);
        assert.strictEqual(missing!.nearestFolderRelPath, '');
    });

    test('Default exclusions cover service files, and every command has a title', () => {
        const root = path.resolve(__dirname, '../../..');
        const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
        const patterns: string[] = manifest.contributes.configuration.properties['chronex.exclude'].default;
        for (const p of ['**/node_modules/**', '**/.git/**', '**/.vscode/**', '**/dist/**', '**/*.log', '**/*.log.*', '**/.chronex*', '**/*.tmp', '**/*.turtle*', '**/*.lock', '**/.data/**', '**/.chronicles/**', '**/.env*']) {
            assert.ok(patterns.includes(p), `${p} must be excluded by default`);
        }
        for (const f of ['yarn.lock', 'a/package-lock.json', 'app.log.1', '.env.local', 'a/x.tmp', '.venv/lib/a.py', 'a/__pycache__/b.pyc', 'cert.pfx']) {
            assert.ok(matchesExclude(f, patterns), `${f} must be excluded`);
        }
        for (const f of ['src/index.ts', 'package.json', 'build/make.ts', 'README.md', 'src/auth.login.ts', 'src/app.logger.ts', 'a/index.tmpl', 'x.locked.ts']) {
            assert.ok(!matchesExclude(f, patterns), `${f} must stay tracked`);
        }
        const titles = JSON.parse(fs.readFileSync(path.join(root, 'package.nls.json'), 'utf8'));
        const contextMenus: Array<{ command: string; when?: string; group?: string }> = manifest.contributes.menus['view/item/context'];
        const nlsFiles = fs.readdirSync(root).filter(f => /^package\.nls(\.[a-z-]+)?\.json$/i.test(f));
        assert.strictEqual(nlsFiles.length, 10, 'All 10 package.nls*.json files must exist');

        for (const id of handlers.keys()) {
            const command = manifest.contributes.commands.find((c: any) => c.command === id);
            assert.ok(command && titles[command.title.slice(1, -1)], `${id} must have a title`);
            const key = command.title.slice(1, -1);
            for (const nls of nlsFiles) {
                const dict = JSON.parse(fs.readFileSync(path.join(root, nls), 'utf8'));
                assert.ok(dict[key], `${nls} missing command title key ${key}`);
            }
            const menuEntry = contextMenus.find(m => m.command === id);
            assert.ok(menuEntry && menuEntry.when, `${id} must be wired in view/item/context`);
            assert.ok(menuEntry!.when!.includes('chronex.chronicle') && menuEntry!.when!.includes('chronex.chronicle.native'), `${id} must appear in both Chronicle views`);
            assert.ok(menuEntry!.when!.includes('trackfile-deleted-active') && menuEntry!.when!.includes('trackfile-deleted-inactive'), `${id} must appear for both active & inactive deleted files`);
        }

        // Verify chronex.purgeHistory menu wiring and all 10 locale translations for tooltip/menu/purge strings
        const purgeMenu = contextMenus.find(m => m.command === 'chronex.purgeHistory');
        assert.ok(purgeMenu && purgeMenu.when?.includes('deleted-files-folder'), 'chronex.purgeHistory must be in Deleted folder context menu');
        assert.ok(purgeMenu!.when!.includes('chronex.chronicle') && purgeMenu!.when!.includes('chronex.chronicle.native'));

        const l10nFiles = fs.readdirSync(path.join(root, 'l10n')).filter(f => f.endsWith('.json'));
        assert.strictEqual(l10nFiles.length, 10, 'All 10 l10n/bundle.l10n*.json files must exist');
        const requiredL10nKeys = [
            'Deleted on', 'Location', 'project root', 'folder no longer exists',
            'Full path', 'Track', 'Tracked since', 'Last version',
            '{0} lines, {1} KB', 'no saved content',
            'A file with this path exists on disk again.',
            'Refused to open a location outside the workspace: {0}',
            'Folder "{0}" no longer exists. Showing the nearest existing folder: {1}',
            'Copied: {0}', 'No saved content found for "{0}".',
            'Save Last Version As', 'File saved: {0}', 'Could not save the file: {0}',
            'Exclude Folder', 'Track Anyway', 'Ignore This Session',
            'Exclude & Purge History', 'Exclude Folder Only', 'Keep Tracking',
            'Purge all files matching chronex.exclude', 'Purge'
        ];
        for (const lf of l10nFiles) {
            const bundle = JSON.parse(fs.readFileSync(path.join(root, 'l10n', lf), 'utf8'));
            for (const k of requiredL10nKeys) {
                assert.ok(typeof bundle[k] === 'string' && bundle[k].length > 0, `${lf} missing l10n key: ${k}`);
            }
        }
    });

    test('A file that became excluded is not overwritten on track switch', async () => {
        const trackService = harness.getService('trackService');
        const chronicleService = harness.getService('chronicleService');
        const lockPath = path.join(harness.workspaceRoot, 'yarn.lock');
        const ts = Date.now() - 5000;
        const chunk = ChronexDiskReader.writeChunkOnDisk(chronicleService.chroniclesDir, 'yarn.lock', 'old\n', false);
        trackService.findTrackById(trackService.getRootTrack(), trackId)!.files.push({ path: 'yarn.lock', status: 'present', firstCommitTimestamp: ts, lastCommitTimestamp: ts, commitCount: 1 });
        const logPath = path.join(chronicleService.logsDir, `${new Date(ts).toISOString().split('T')[0]}.json`);
        const log = fs.existsSync(logPath) ? JSON.parse(fs.readFileSync(logPath, 'utf8')) : [];
        log.push([ts, trackId, [['MODIFY', 'yarn.lock', chunk[0], chunk[1], chunk[2]]]]);
        fs.writeFileSync(logPath, JSON.stringify(log), 'utf8');
        trackService.saveIndex();
        fs.writeFileSync(lockPath, 'new\n', 'utf8');

        const input = sinon.stub(vscode.window, 'showInputBox').resolves('lock-branch');
        await trackService.createTrack();
        await new Promise(resolve => setTimeout(resolve, 1500));
        input.restore();
        assert.notStrictEqual(trackService.getActiveTrackId(), trackId);
        await trackService.switchTrack(trackId);
        await new Promise(resolve => setTimeout(resolve, 1500));

        assert.strictEqual(trackService.getActiveTrackId(), trackId);
        assert.strictEqual(fs.readFileSync(lockPath, 'utf8'), 'new\n');
    }).timeout(testTimeout);
});
