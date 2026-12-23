// test/suite/indexing_refactor.test.ts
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
import { IndexingService } from '../../services/IndexingService';

suite('Chronicle Explorer: Indexing Service (Refactor)', () => {
    const testTimeout = 60000;
    let harness: TestHarness;
    let trackService: TrackService;
    let chronicleService: ChronicleService;
    let indexingService: IndexingService;
    
    let mainTrackId: string;

    suiteSetup(async function() {
        this.timeout(testTimeout); 
        
        harness = new TestHarness();
        await harness.setup();
        
        trackService = harness.getService('trackService');
        chronicleService = harness.getService('chronicleService');
        indexingService = harness.getService('indexingService');
        
        await chronicleService.startTracking();
        mainTrackId = trackService.getActiveTrackId()!;
    });

    suiteTeardown(async () => {
        await harness.cleanup();
    });

    test('Should update index correctly when an entity moves between files', async () => {
        
        const signature = 'export function myHelper()'; 
        const content = `${signature} { /* logic */ }`;

        await harness.writeFile('utils.ts', content);
        await harness.writeFile('main.ts', 'import { myHelper } from "./utils.ts";');

        let results = await indexingService.search(signature);
        assert.strictEqual(results.length, 1, 'Should find one entity by signature');
        assert.strictEqual(results[0].filePath, 'utils.ts', 'Entity should be in utils.ts');
        
        const originalStableId = results[0].stableId;

        await harness.writeFile('utils.ts', '// (File is now empty)');
        await harness.writeFile('main.ts', `${content}\n\nimport { myHelper } from "./utils.ts";`);

        let newResults = await indexingService.search(signature);
        assert.strictEqual(newResults.length, 1, 'Search by signature should find the new entity');
        assert.strictEqual(newResults[0].filePath, 'main.ts', 'Entity should now be in main.ts');
        assert.notStrictEqual(newResults[0].stableId, originalStableId, 'New entity should have a new stableId');

        let oldResults = await indexingService.search(originalStableId);
        assert.strictEqual(oldResults.length, 1, 'Search by old stableId should find the original entity');
        const oldRecord = oldResults[0];
        assert.strictEqual(oldRecord.filePath, 'utils.ts', 'Old record should still point to utils.ts');
        
        const lastVersion = oldRecord.versions[oldRecord.versions.length - 1];
        assert.strictEqual(lastVersion.changeType, 'deleted', 'Old entity should be marked as deleted');

    }).timeout(testTimeout);
});