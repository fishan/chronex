// test/suite/history_chain.test.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import * as assert from 'assert';
import * as vscode from 'vscode';
import { TestHarness } from './harness';
import { ChronicleService } from '../../services/ChronicleService';
import { TrackService } from '../../services/TrackService';
import { HistoryService } from '../../services/HistoryService';

suite('Chronicle Explorer: History Chaining (Rename/Delete)', () => {
    const testTimeout = 60000;
    let harness: TestHarness;
    let trackService: TrackService;
    let historyService: HistoryService;
    let chronicleService: ChronicleService;
    
    let mainTrackId: string;

    suiteSetup(async function() {
        this.timeout(testTimeout); 
        
        harness = new TestHarness();
        await harness.setup();
        
        trackService = harness.getService('trackService');
        historyService = harness.getService('historyService');
        chronicleService = harness.getService('chronicleService');
        
        await chronicleService.startTracking();
        mainTrackId = trackService.getActiveTrackId()!;
    });

    suiteTeardown(async () => {
        await harness.cleanup();
    });

    test('Should follow file history across rename and delete', async () => {
        
        await harness.writeFile('original.txt', 'v1');
        await new Promise(resolve => setTimeout(resolve, 2000));
        
        await harness.renameFile('original.txt', 'renamed.txt');
        await new Promise(resolve => setTimeout(resolve, 2000)); 
        
        await harness.writeFile('renamed.txt', 'v2');
        await new Promise(resolve => setTimeout(resolve, 2000)); 
        
        await harness.deleteFile('renamed.txt');
        await new Promise(resolve => setTimeout(resolve, 2000)); 

        const history = await historyService.getFileHistory(mainTrackId, 'renamed.txt');        
        assert.ok(history.length >= 4, `Should find at least 4 events, found ${history.length}`);
        
        const delete_state = history[history.length - 1];
        const deletionEvent = history.find(h => h.isDeleted);
        const v2Event = history.find(h => h.content === 'v2' && !h.isDeleted);
        const v1Event = history.find(h => h.content === 'v1');

        assert.ok(deletionEvent, 'History should contain a deletion event');
        assert.ok(v2Event, 'History should contain content "v2"');
        assert.ok(v1Event, 'History should contain content "v1" (from original.txt)');
        
        // Проверяем контент в момент удаления (должен быть v2)
        assert.strictEqual(deletionEvent?.content, 'v2', 'Content at deletion should be "v2"');

    }).timeout(testTimeout);
});