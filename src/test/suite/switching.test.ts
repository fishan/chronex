// src/test/suite/switching.test.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import * as assert from 'assert';
import * as vscode from 'vscode';
import { TestHarness } from './harness';
import * as sinon from 'sinon';
import { ChronicleService } from '../../services/ChronicleService';
import { TrackService } from '../../services/TrackService';

suite('Chronicle Explorer: Track Switching Scenarios', () => {
    const testTimeout = 60000;
    let harness: TestHarness;
    let trackService: TrackService;
    let chronicleService: ChronicleService;
    suiteSetup(async function() {
        this.timeout(40000);
        harness = new TestHarness();
        await harness.setup();
        trackService = harness.getService('trackService');
        chronicleService = harness.getService('chronicleService');
        await chronicleService.startTracking();
    });

    suiteTeardown(async () => {
        await harness.cleanup();
    });

    test('Should correctly switch, modify, and revert file states between tracks', async () => {
        const trackService: TrackService = harness.getService('trackService');
        const chronicleService: ChronicleService = harness.getService('chronicleService');

        await chronicleService.startTracking();
        assert.strictEqual(chronicleService.isTrackingActive, true, 'Tracking should be active');

        const parentTrackId = trackService.getActiveTrackId();
        assert.ok(parentTrackId, 'Should have an active parent track ID');

        await harness.writeFile('file.txt', 'version 1');
        assert.strictEqual(await harness.readFile('file.txt'), 'version 1', 'File should be version 1 in parent');

        const childTrackName = 'child-track';
        const originalShowInputBox = vscode.window.showInputBox;
        (vscode.window as any).showInputBox = () => Promise.resolve(childTrackName);
        await trackService.createTrack();
        await new Promise(resolve => setTimeout(resolve, 1000));
        (vscode.window as any).showInputBox = originalShowInputBox;

        const rootTrack = trackService.getRootTrack();
        const childTrack = rootTrack?.tracks.find(t => t.name === childTrackName);
        assert.ok(childTrack, 'Child track should exist');
        
        await trackService.switchTrack(childTrack!.id);
        assert.strictEqual(trackService.getActiveTrackId(), childTrack!.id, 'Active track should be child');
        
        assert.strictEqual(await harness.fileExists('file.txt'), true, 'File should exist in child');
        assert.strictEqual(await harness.readFile('file.txt'), 'version 1', 'File should be version 1 in child');
        
        await harness.writeFile('file.txt', 'version 2');
        assert.strictEqual(await harness.readFile('file.txt'), 'version 2', 'File should be version 2 in child');

        await trackService.switchTrack(parentTrackId!);
        await new Promise(resolve => setTimeout(resolve, 1000));
        assert.strictEqual(trackService.getActiveTrackId(), parentTrackId, 'Active track should be parent again');

        assert.strictEqual(await harness.fileExists('file.txt'), true, 'File should still exist in parent');
        assert.strictEqual(await harness.readFile('file.txt'), 'version 1', 'File should revert to version 1 in parent');

    }).timeout(testTimeout);

    test('Should correctly isolate file creation, deletion, and modification between tracks', async () => {
        const mainTrackId = trackService.getTracks().find(t => t.name === 'main')?.id;
        if (trackService.getActiveTrackId() !== mainTrackId) {
            await trackService.switchTrack(mainTrackId!);
            await new Promise(resolve => setTimeout(resolve, 2000));
        }
        
        await harness.writeFile('fileA.txt', 'version 1');
        await harness.writeFile('fileToDelete.txt', 'delete me');
        await new Promise(resolve => setTimeout(resolve, 2000));

        const featureTrackName = 'feature-branch';
        const inputStub = sinon.stub(vscode.window, 'showInputBox').resolves(featureTrackName);
        
        await trackService.createTrack();
        await new Promise(resolve => setTimeout(resolve, 2000));
        inputStub.restore();

        const featureTrack = trackService.getTracks().find(t => t.name === featureTrackName);
        assert.ok(featureTrack, 'Feature track should be created');
        
        if (trackService.getActiveTrackId() !== featureTrack.id) {
             await trackService.switchTrack(featureTrack.id);
             await new Promise(resolve => setTimeout(resolve, 2000));
        }

        await harness.writeFile('fileA.txt', 'version 2');
        await harness.deleteFile('fileToDelete.txt'); 
        await harness.writeFile('featureFile.txt', 'new feature');
        
        await new Promise(resolve => setTimeout(resolve, 3000));

        assert.strictEqual(await harness.readFile('fileA.txt'), 'version 2', '[Branch] fileA mismatch');
        assert.strictEqual(await harness.fileExists('fileToDelete.txt'), false, '[Branch] fileToDelete should be gone');

        await trackService.switchTrack(mainTrackId!);
        await new Promise(resolve => setTimeout(resolve, 5000));

        assert.strictEqual(await harness.fileExists('fileToDelete.txt'), true, '[Main] fileToDelete should be restored');
        assert.strictEqual(await harness.readFile('fileToDelete.txt'), 'delete me', '[Main] content check');
        
        await trackService.switchTrack(featureTrack.id);
        await new Promise(resolve => setTimeout(resolve, 5000));

        assert.strictEqual(await harness.fileExists('fileToDelete.txt'), false, '[Branch Re-check] fileToDelete MUST be deleted');
        assert.strictEqual(await harness.readFile('featureFile.txt'), 'new feature', '[Branch Re-check] featureFile check');

    }).timeout(testTimeout);
});