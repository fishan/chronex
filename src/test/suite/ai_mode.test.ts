// test/suite/ai_mode.test.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import * as assert from 'assert';
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { TestHarness } from './harness';
import { ChronicleService } from '../../services/ChronicleService';
import { TrackService } from '../../services/TrackService';
import { HistoryService } from '../../services/HistoryService';

suite('Chronicle Explorer: AI mode (disk watcher)', () => {
    const testTimeout = 60000;
    let harness: TestHarness;
    let trackService: TrackService;
    let historyService: HistoryService;
    let chronicleService: ChronicleService;
    let mainTrackId: string;

    const writeOnDisk = (rel: string, content: string) => {
        const abs = path.join(harness.workspaceRoot, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content, 'utf8');
    };

    const lastContent = async (rel: string): Promise<{ content: string | null; isDeleted: boolean } | null> => {
        const history = await historyService.getFileHistory(mainTrackId, rel);
        if (history.length === 0) { return null; }
        const last = history[history.length - 1];
        return { content: last.content, isDeleted: !!last.isDeleted };
    };

    /** Polls until the condition holds: the watcher and the debounce make timing approximate. */
    const waitFor = async (check: () => Promise<boolean>, timeoutMs = 15000): Promise<boolean> => {
        const start = Date.now();
        while (Date.now() - start < timeoutMs) {
            await chronicleService.waitForCommitCompletion();
            if (await check()) { return true; }
            await new Promise(resolve => setTimeout(resolve, 300));
        }
        return false;
    };

    suiteSetup(async function () {
        this.timeout(testTimeout);
        harness = new TestHarness();
        await harness.setup();

        trackService = harness.getService('trackService');
        historyService = harness.getService('historyService');
        chronicleService = harness.getService('chronicleService');

        await chronicleService.startTracking();
        mainTrackId = trackService.getActiveTrackId()!;

        await vscode.workspace.getConfiguration('chronex').update('aiMode.enabled', true, vscode.ConfigurationTarget.Workspace);
        chronicleService.syncAiModeWithConfig();
        // Let the watcher start before the first write.
        await new Promise(resolve => setTimeout(resolve, 1500));
    });

    suiteTeardown(async () => {
        try {
            await vscode.workspace.getConfiguration('chronex').update('aiMode.enabled', undefined, vscode.ConfigurationTarget.Workspace);
            await vscode.workspace.getConfiguration('chronex').update('commitDebounceTime', undefined, vscode.ConfigurationTarget.Workspace);
        } catch { /* settings file may already be gone */ }
        await harness.cleanup();
    });

    test('AI mode is active after enabling', () => {
        assert.strictEqual(chronicleService.isAiModeActive, true);
    });

    test('A file written on disk is committed with source "ai"', async () => {
        writeOnDisk('ai_file.txt', 'v1');
        const ok = await waitFor(async () => (await lastContent('ai_file.txt'))?.content === 'v1');
        assert.ok(ok, 'History should contain "v1" written outside VS Code');

        const aiCommit = historyService.getAllCommits().find(c =>
            (c as any)[3]?.source === 'ai' && c[2].some(ch => ch[1] === 'ai_file.txt'));
        assert.ok(aiCommit, 'The commit should carry source "ai"');
    }).timeout(testTimeout);

    test('A later disk change is committed as a new version', async () => {
        writeOnDisk('ai_file.txt', 'v1\nv2');
        const ok = await waitFor(async () => (await lastContent('ai_file.txt'))?.content === 'v1\nv2');
        assert.ok(ok, 'History should contain the second version');
    }).timeout(testTimeout);

    test('Paths from chronex.aiMode.exclude are not committed', async () => {
        writeOnDisk('_wip_scratch.txt', 'temp');
        writeOnDisk('graphify-out/graph.json', '{}');
        writeOnDisk('ai_marker.txt', 'marker'); // proves the batch was processed
        const processed = await waitFor(async () => (await lastContent('ai_marker.txt'))?.content === 'marker');
        assert.ok(processed, 'The control file should be committed');
        assert.strictEqual(await lastContent('_wip_scratch.txt'), null, '_wip_* must be ignored');
        assert.strictEqual(await lastContent('graphify-out/graph.json'), null, 'graphify-out must be ignored');
    }).timeout(testTimeout);

    // Build tools write into dot folders inside excluded directories (node_modules/.cache/babel-loader,
    // node_modules/.cache/.eslintcache): **/node_modules/** must cover them too (micromatch needs dot: true).
    test('Excluded directories also cover dot folders and dot files inside them', async () => {
        writeOnDisk('node_modules/.cache/babel-loader/cache_entry.json', '{}');
        writeOnDisk('node_modules/.cache/.eslintcache', '[]');
        writeOnDisk('dist/.htaccess', 'deny');
        writeOnDisk('ai_marker_dot.txt', 'marker'); // proves the batch was processed
        const processed = await waitFor(async () => (await lastContent('ai_marker_dot.txt'))?.content === 'marker');
        assert.ok(processed, 'The control file should be committed');
        assert.strictEqual(await lastContent('node_modules/.cache/babel-loader/cache_entry.json'), null, 'node_modules/.cache must be ignored');
        assert.strictEqual(await lastContent('node_modules/.cache/.eslintcache'), null, 'dot files in node_modules must be ignored');
        assert.strictEqual(await lastContent('dist/.htaccess'), null, 'dot files in dist must be ignored');
    }).timeout(testTimeout);

    test('A file deleted on disk gets a DELETE entry', async () => {
        fs.unlinkSync(path.join(harness.workspaceRoot, 'ai_file.txt'));
        const ok = await waitFor(async () => (await lastContent('ai_file.txt'))?.isDeleted === true);
        assert.ok(ok, 'History should end with a deletion');
    }).timeout(testTimeout);

    // --- Human edits in the editor while AI mode is on: must work as before (batched, not marked "ai") ---

    const commitsFor = (rel: string) => historyService.getAllCommits()
        .filter(c => c[2].some(ch => ch[1] === rel))
        .map(c => ({ ts: c[0], ai: (c as any)[3]?.source === 'ai' }));

    const replaceAll = async (doc: vscode.TextDocument, text: string) => {
        const edit = new vscode.WorkspaceEdit();
        edit.replace(doc.uri, new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)), text);
        await vscode.workspace.applyEdit(edit);
    };

    test('Human typing (no save) is batched into one regular commit', async () => {
        await vscode.workspace.getConfiguration('chronex').update('commitDebounceTime', 1500, vscode.ConfigurationTarget.Workspace);

        writeOnDisk('human.txt', 'base'); // created by the "agent"
        assert.ok(await waitFor(async () => (await lastContent('human.txt'))?.content === 'base'), 'Agent file should be committed');
        const before = commitsFor('human.txt').length;

        const doc = await vscode.workspace.openTextDocument(path.join(harness.workspaceRoot, 'human.txt'));
        await vscode.window.showTextDocument(doc);
        for (const text of ['base 1', 'base 12', 'base 123']) {
            await replaceAll(doc, text);
            await new Promise(resolve => setTimeout(resolve, 200));
        }

        assert.ok(await waitFor(async () => (await lastContent('human.txt'))?.content === 'base 123'), 'Typing should be committed');
        await new Promise(resolve => setTimeout(resolve, 2500)); // nothing else may arrive
        const added = commitsFor('human.txt').slice(before);
        assert.strictEqual(added.length, 1, `Three quick edits must form one commit, got ${added.length}`);
        assert.strictEqual(added[0].ai, false, 'Human edit must not be marked "ai"');
    }).timeout(testTimeout);

    test('Human manual save is a regular commit, AI mode does not add an "ai" one', async () => {
        const doc = await vscode.workspace.openTextDocument(path.join(harness.workspaceRoot, 'human.txt'));
        await vscode.window.showTextDocument(doc);
        const aiBefore = commitsFor('human.txt').filter(c => c.ai).length;

        await replaceAll(doc, 'saved by human');
        assert.ok(await doc.save(), 'Document should save');
        assert.ok(await waitFor(async () => (await lastContent('human.txt'))?.content === 'saved by human'), 'Save should be committed');
        await new Promise(resolve => setTimeout(resolve, 3000)); // let the watcher event pass through AI mode

        const aiAfter = commitsFor('human.txt').filter(c => c.ai).length;
        assert.strictEqual(aiAfter, aiBefore, 'A save from VS Code must not produce an "ai" commit');
    }).timeout(testTimeout);

    test('Human edits with auto-save stay regular commits', async () => {
        const filesConfig = vscode.workspace.getConfiguration('files');
        await filesConfig.update('autoSave', 'afterDelay', vscode.ConfigurationTarget.Workspace);
        await filesConfig.update('autoSaveDelay', 300, vscode.ConfigurationTarget.Workspace);
        try {
            const doc = await vscode.workspace.openTextDocument(path.join(harness.workspaceRoot, 'human.txt'));
            await vscode.window.showTextDocument(doc);
            const aiBefore = commitsFor('human.txt').filter(c => c.ai).length;

            await replaceAll(doc, 'autosaved 1');
            await new Promise(resolve => setTimeout(resolve, 600));
            await replaceAll(doc, 'autosaved 2');

            assert.ok(await waitFor(async () => (await lastContent('human.txt'))?.content === 'autosaved 2'), 'Auto-saved edit should be committed');
            await new Promise(resolve => setTimeout(resolve, 3000));
            assert.ok(!doc.isDirty, 'Auto-save should have written the file');

            const aiAfter = commitsFor('human.txt').filter(c => c.ai).length;
            assert.strictEqual(aiAfter, aiBefore, 'Auto-save must not produce "ai" commits');
        } finally {
            await filesConfig.update('autoSave', undefined, vscode.ConfigurationTarget.Workspace);
            await filesConfig.update('autoSaveDelay', undefined, vscode.ConfigurationTarget.Workspace);
        }
    }).timeout(testTimeout);

    test('Agent writing to a file the human edited earlier is still committed as "ai"', async () => {
        await vscode.commands.executeCommand('workbench.action.closeAllEditors');
        await new Promise(resolve => setTimeout(resolve, 6000)); // past the "save in flight" window
        const aiBefore = commitsFor('human.txt').filter(c => c.ai).length;

        writeOnDisk('human.txt', 'agent after human');
        assert.ok(await waitFor(async () => (await lastContent('human.txt'))?.content === 'agent after human'), 'Agent change should be committed');
        const aiAfter = commitsFor('human.txt').filter(c => c.ai).length;
        assert.strictEqual(aiAfter, aiBefore + 1, 'Agent change must be marked "ai"');
    }).timeout(testTimeout);

    test('After turning AI mode off, disk changes are not committed', async () => {
        await vscode.workspace.getConfiguration('chronex').update('aiMode.enabled', false, vscode.ConfigurationTarget.Workspace);
        chronicleService.syncAiModeWithConfig();
        assert.strictEqual(chronicleService.isAiModeActive, false);

        writeOnDisk('after_off.txt', 'x');
        await new Promise(resolve => setTimeout(resolve, 4000));
        await chronicleService.waitForCommitCompletion();
        assert.strictEqual(await lastContent('after_off.txt'), null);
    }).timeout(testTimeout);
});
