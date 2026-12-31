// test/suite/edit_during_commit.test.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import * as assert from 'assert';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { TestHarness } from './harness';

suite('Chronicle: edits made while another commit is running', () => {
    let harness: TestHarness;

    suiteSetup(async function () {
        this.timeout(60000);
        harness = new TestHarness();
        await harness.setup();
        await harness.getService('chronicleService').startTracking();
    });

    suiteTeardown(async () => {
        sinon.restore();
        await harness.cleanup();
    });

    test('The edit is still recorded in history', async () => {
        const chronicleService = harness.getService('chronicleService');
        const historyService = harness.getService('historyService');
        const trackId = harness.getService('trackService').getActiveTrackId()!;
        await harness.writeFile('busy.txt', 'busy');
        await harness.writeFile('typed.txt', 'before');

        const open = (name: string) => vscode.workspace.openTextDocument(vscode.Uri.file(path.join(harness.workspaceRoot, name)));
        const append = async (document: vscode.TextDocument, text: string) => {
            const edit = new vscode.WorkspaceEdit();
            edit.insert(document.uri, document.positionAt(document.getText().length), text);
            assert.ok(await vscode.workspace.applyEdit(edit), 'The edit must be applied');
        };
        const busy = await open('busy.txt');
        const typed = await open('typed.txt');

        // Hold the commit of busy.txt halfway and type into typed.txt meanwhile.
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const stub = sinon.stub(chronicleService as any, 'isFileDiverged').callsFake(async () => { await gate; return false; });
        await append(busy, ' more');
        const flush = chronicleService.flushPendingCommitsForTrack(trackId);
        while (!stub.called) { await new Promise(resolve => setTimeout(resolve, 20)); }
        await append(typed, ' after');
        await new Promise(resolve => setTimeout(resolve, 200));
        release();
        await flush;
        stub.restore();

        await chronicleService.flushPendingCommitsForTrack(trackId);
        assert.strictEqual(await historyService.reconstructFileState(trackId, 'busy.txt'), 'busy more');
        assert.strictEqual(await historyService.reconstructFileState(trackId, 'typed.txt'), 'before after');
    }).timeout(60000);
});
