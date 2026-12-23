// test/suite/inheritance.test.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import * as assert from 'assert';
import * as vscode from 'vscode';
import * as sinon from 'sinon';
import { TestHarness } from './harness';
import { ChronicleService } from '../../services/ChronicleService';
import { TrackService } from '../../services/TrackService';
import { HistoryService } from '../../services/HistoryService';

suite('Chronicle Explorer: Inheritance Scenarios', () => {
    const testTimeout = 100000;
    let harness: TestHarness;
    let trackService: TrackService;
    let historyService: HistoryService;
    let chronicleService: ChronicleService;
    
    let mainTrackId: string;
    let branchAId: string;
    let branchBId: string;

    suiteSetup(async function() {
        this.timeout(testTimeout + 30000); 
        harness = new TestHarness();
        await harness.setup();
        
        trackService = harness.getService('trackService');
        chronicleService = harness.getService('chronicleService');
        await chronicleService.startTracking();
        
        mainTrackId = trackService.getActiveTrackId()!;
        
        await harness.writeFile('file.txt', 'v1');
        await new Promise(resolve => setTimeout(resolve, 3000));

        const inputStub = sinon.stub(vscode.window, 'showInputBox');
        inputStub.resolves('branch-A');
        
        await trackService.createTrack();
        await new Promise(resolve => setTimeout(resolve, 2000));
        branchAId = trackService.getActiveTrackId()!;
        
        await harness.writeFile('file.txt', 'v2');
        await harness.writeFile('file-A.txt', 'from-A');
        await new Promise(resolve => setTimeout(resolve, 2000));
        
        inputStub.resolves('branch-B');
        await trackService.createTrack();
        await new Promise(resolve => setTimeout(resolve, 2000));
        branchBId = trackService.getActiveTrackId()!;
        
        await harness.writeFile('file.txt', 'v3');
        await harness.writeFile('file-B.txt', 'from-B');
        await new Promise(resolve => setTimeout(resolve, 3000));
        
        inputStub.restore();
    });

    suiteTeardown(async () => {
        sinon.restore();
        await harness.cleanup();
    });


    test('Should handle state correctly in deep sequential inheritance (B -> A -> Main)', async () => {
        assert.strictEqual(trackService.getActiveTrackId(), branchBId, 'Should be in branch-B');
        assert.strictEqual(await harness.readFile('file.txt'), 'v3', '[State B] file.txt should be v3');
        assert.strictEqual(await harness.readFile('file-A.txt'), 'from-A', '[State B] file-A.txt should be from-A');
        assert.strictEqual(await harness.readFile('file-B.txt'), 'from-B', '[State B] file-B.txt should be from-B');

        await trackService.switchTrack(branchAId);
        await new Promise(resolve => setTimeout(resolve, 5000));
        assert.strictEqual(trackService.getActiveTrackId(), branchAId, 'Should switch to branch-A');
        assert.strictEqual(await harness.readFile('file.txt'), 'v2', '[State A] file.txt should revert to v2');
        assert.strictEqual(await harness.readFile('file-A.txt'), 'from-A', '[State A] file-A.txt should exist');
        assert.strictEqual(await harness.fileExists('file-B.txt'), false, '[State A] file-B.txt should not exist');

        await trackService.switchTrack(mainTrackId);
        await new Promise(resolve => setTimeout(resolve, 5000));
        assert.strictEqual(trackService.getActiveTrackId(), mainTrackId, 'Should switch to main');
        assert.strictEqual(await harness.readFile('file.txt'), 'v1', '[State Main] file.txt should revert to v1');
        assert.strictEqual(await harness.fileExists('file-A.txt'), false, '[State Main] file-A.txt should not exist');
        assert.strictEqual(await harness.fileExists('file-B.txt'), false, '[State Main] file-B.txt should not exist');

        await trackService.switchTrack(branchBId);
        await new Promise(resolve => setTimeout(resolve, 5000));
        assert.strictEqual(trackService.getActiveTrackId(), branchBId, 'Should switch from main to branch-B');
        assert.strictEqual(await harness.readFile('file.txt'), 'v3', '[State B Re-check] file.txt should be v3');
        assert.strictEqual(await harness.readFile('file-A.txt'), 'from-A', '[State B Re-check] file-A.txt should exist');
        assert.strictEqual(await harness.readFile('file-B.txt'), 'from-B', '[State B Re-check] file-B.txt should exist');

    }).timeout(testTimeout);
});