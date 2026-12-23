// test/suite/evolution_map.test.ts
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
import { EvolutionMapManager } from '../../webview/evolution-map/EvolutionMapManager';

suite('Chronicle Explorer: Evolution Map Scenarios', () => {
    const testTimeout = 60000;
    let harness: TestHarness;
    let trackService: TrackService;
    let historyService: HistoryService;
    let chronicleService: ChronicleService;
    let mainTrackId: string;

    suiteSetup(async function () {
        this.timeout(testTimeout + 30000);

        harness = new TestHarness();
        await harness.setup();

        trackService = harness.getService('trackService');
        historyService = harness.getService('historyService');
        chronicleService = harness.getService('chronicleService');

        await chronicleService.startTracking();
        mainTrackId = trackService.getActiveTrackId()!;
    });

    suiteTeardown(async () => {
        sinon.restore();
        await harness.cleanup();
    });

    test('Should generate valid evolution map data with episodes, mapNodes and track lineage', async () => {
        // Episode 1: Create initial files
        await harness.writeFile('src/app.ts', 'export function startApp() {\n    console.log("App started");\n}\n');
        await harness.writeFile('src/utils.ts', 'export function helper() {\n    return 42;\n}\n');
        await new Promise(resolve => setTimeout(resolve, 2500));

        // Create branch track
        const inputStub = sinon.stub(vscode.window, 'showInputBox');
        inputStub.resolves('feature-evo');
        await trackService.createTrack();
        await new Promise(resolve => setTimeout(resolve, 2000));
        inputStub.restore();

        const featureTrackId = trackService.getActiveTrackId()!;
        assert.notStrictEqual(featureTrackId, mainTrackId, 'Should have switched to feature-evo track');

        // Episode 2 in feature branch: Modify file and add new entity
        await harness.writeFile('src/app.ts', 'export function startApp() {\n    console.log("App started with feature");\n}\n\nexport function featureHelper() {\n    return true;\n}\n');
        await new Promise(resolve => setTimeout(resolve, 2500));

        // Create a checkpoint
        const quickPickStub = sinon.stub(vscode.window, 'showQuickPick');
        const checkpointNameStub = sinon.stub(vscode.window, 'showInputBox');
        checkpointNameStub.resolves('Feature Checkpoint 1');
        await trackService.createCheckpoint();
        await new Promise(resolve => setTimeout(resolve, 1500));
        checkpointNameStub.restore();
        quickPickStub.restore();

        // Fetch evolution map data
        const { episodes, mapNodes } = await historyService.getEvolutionMapData();

        assert.ok(episodes.length > 0, `Should have at least 1 episode, got ${episodes.length}`);
        assert.ok(mapNodes.length > 0, `Should have mapNodes, got ${mapNodes.length}`);

        // Verify map nodes contain TRACK_START
        const trackStartNodes = mapNodes.filter(n => n.type === 'TRACK_START');
        assert.ok(trackStartNodes.length >= 2, `Should have at least 2 TRACK_START nodes (main and feature), got ${trackStartNodes.length}`);

        // Verify map nodes contain CHECKPOINT
        const checkpointNodes = mapNodes.filter(n => n.type === 'CHECKPOINT');
        assert.ok(checkpointNodes.length >= 1, `Should have at least 1 CHECKPOINT node, got ${checkpointNodes.length}`);

        // Verify map nodes contain EPISODE_START
        const episodeNodes = mapNodes.filter(n => n.type === 'EPISODE_START');
        assert.ok(episodeNodes.length >= 1, `Should have at least 1 EPISODE_START node, got ${episodeNodes.length}`);

        // Verify nodes are sorted by timestamp
        for (let i = 1; i < mapNodes.length; i++) {
            assert.ok(mapNodes[i].timestamp >= mapNodes[i - 1].timestamp, 'Nodes should be sorted by timestamp');
        }

        // Verify files inside episodes contain parsed entities
        const lastEpisode = episodes[episodes.length - 1];
        const appFile = lastEpisode.files.find(f => f.filePath.replace(/\\/g, '/') === 'src/app.ts');
        assert.ok(appFile, 'Last episode should include src/app.ts');
        assert.ok(appFile!.entities.length > 0, 'src/app.ts should contain parsed code entities');

        const helperEntity = appFile!.entities.find(e => e.label === 'startApp');
        assert.ok(helperEntity, 'Should detect startApp function entity');
        assert.strictEqual(helperEntity!.type, 'function', 'startApp should have type "function"');

        // Test EvolutionMapManager instance creation
        const mockContext = (harness as any).mockContext;
        const manager = new EvolutionMapManager(mockContext, historyService, trackService);
        assert.ok(manager, 'EvolutionMapManager should instantiate correctly');
    }).timeout(testTimeout + 30000);
});

