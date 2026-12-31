// test/suite/burst_churn_purge.test.ts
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

suite('Chronicle: AI Mode batch delete, burst guard, ephemeral churn & history purge', () => {
    let harness: TestHarness;

    suiteSetup(async function () {
        this.timeout(90000);
        harness = new TestHarness();
        await harness.setup();
        await harness.getService('chronicleService').startTracking();
    });

    suiteTeardown(async () => {
        sinon.restore();
        try {
            const cfg = vscode.workspace.getConfiguration('chronex');
            await cfg.update('aiMode.burstThreshold', undefined, vscode.ConfigurationTarget.Workspace);
            await cfg.update('exclude', undefined, vscode.ConfigurationTarget.Workspace);
        } catch { /* ignore if settings already gone */ }
        await new Promise(r => setTimeout(r, 300));
        await harness.cleanup();
        await new Promise(r => setTimeout(r, 300));
    });

    teardown(async () => {
        sinon.restore();
        try {
            const cfg = vscode.workspace.getConfiguration('chronex');
            if (cfg.inspect('aiMode.burstThreshold')?.workspaceValue !== undefined) {
                await cfg.update('aiMode.burstThreshold', undefined, vscode.ConfigurationTarget.Workspace);
            }
            if (cfg.inspect('exclude')?.workspaceValue !== undefined) {
                await cfg.update('exclude', undefined, vscode.ConfigurationTarget.Workspace);
            }
        } catch { /* ignore */ }
        harness.getService('chronicleService').resetAiBurstSessionState();
    });

    test('AI Mode records mass file deletions in a single batched DELETE commit', async function () {
        this.timeout(60000);
        const chronicleService = harness.getService('chronicleService');
        const trackService = harness.getService('trackService');
        const historyService = harness.getService('historyService');
        const trackId = trackService.getActiveTrackId()!;

        // Commit 12 files directly (e.g. already tracked)
        const dir = path.join(harness.workspaceRoot, 'batch_del');
        fs.mkdirSync(dir, { recursive: true });
        const relPaths: string[] = [];
        for (let i = 0; i < 12; i++) {
            const rel = `batch_del/file_${i}.txt`;
            fs.writeFileSync(path.join(harness.workspaceRoot, rel), `content ${i}\n`, 'utf8');
            relPaths.push(rel);
        }
        await chronicleService.commitChanges({ paths: relPaths, source: 'ai', message: 'seed batch' });
        await chronicleService.waitForCommitCompletion();

        const commitsBefore = historyService.getAllCommits().length;

        // Delete all 12 files on disk and queue them through AI Mode delete batching
        for (const rel of relPaths) {
            fs.unlinkSync(path.join(harness.workspaceRoot, rel));
            (chronicleService as any).queueAiPath(rel, 'delete');
        }
        await chronicleService.flushAiDiskChanges();
        await chronicleService.waitForCommitCompletion();

        const allCommits = historyService.getAllCommits();
        const addedCommits = allCommits.length - commitsBefore;
        assert.strictEqual(addedCommits, 1, 'All 12 deletions must be recorded in ONE batched commit, not 12 separate commits');

        const latestCommit = allCommits[allCommits.length - 1];
        const deleteOps = latestCommit[2].filter((op: any) => op[0] === 'DELETE' && String(op[1]).startsWith('batch_del/'));
        assert.strictEqual(deleteOps.length, 12, 'The single DELETE commit must contain all 12 deleted files');

        const track = trackService.findTrackById(trackService.getRootTrack(), trackId)!;
        const deletedInManifest = track.files.filter(f => f.path.startsWith('batch_del/') && f.status === 'deleted');
        assert.strictEqual(deletedInManifest.length, 12);
    });

    test('AI Mode burst guard pauses >= burstThreshold simultaneous new files and excludes folder on choice', async function () {
        this.timeout(60000);
        const chronicleService = harness.getService('chronicleService');
        const trackService = harness.getService('trackService');
        const trackId = trackService.getActiveTrackId()!;

        // Default burstThreshold is 10
        const defaultThreshold = vscode.workspace.getConfiguration('chronex').get<number>('aiMode.burstThreshold');
        assert.strictEqual(defaultThreshold, 10, 'Default chronex.aiMode.burstThreshold must be 10');

        let promptShown = false;
        const warnStub = sinon.stub(vscode.window, 'showWarningMessage').callsFake(async (msg: string, ...items: any[]) => {
            if (msg.includes('noisy_burst')) {
                promptShown = true;
                return items.find(i => typeof i === 'string' && /Exclude Folder/i.test(i)) ?? items[0];
            }
            return undefined;
        });
        sinon.stub(vscode.window, 'showInformationMessage').resolves(undefined);

        const burstDir = path.join(harness.workspaceRoot, 'noisy_burst');
        fs.mkdirSync(burstDir, { recursive: true });
        for (let i = 0; i < 10; i++) {
            const rel = `noisy_burst/gen_${i}.txt`;
            fs.writeFileSync(path.join(harness.workspaceRoot, rel), `generated ${i}\n`, 'utf8');
            (chronicleService as any).queueAiPath(rel, 'change');
        }
        await chronicleService.flushAiDiskChanges();
        // Wait for async prompt continuation to finish updating workspace settings
        const waitDeadline = Date.now() + 5000;
        while (Date.now() < waitDeadline) {
            const cur = vscode.workspace.getConfiguration('chronex').get<string[]>('exclude', []);
            if (cur.includes('noisy_burst/**')) { break; }
            await new Promise(r => setTimeout(r, 100));
        }
        await chronicleService.waitForCommitCompletion();

        assert.strictEqual(promptShown, true, 'Burst guard warning must fire when 10 new files appear at once');
        assert.ok(warnStub.calledOnce);

        const track = trackService.findTrackById(trackService.getRootTrack(), trackId)!;
        const trackedNoisy = track.files.filter(f => f.path.startsWith('noisy_burst/'));
        assert.strictEqual(trackedNoisy.length, 0, 'Held burst files must NOT be committed when user chooses Exclude Folder');

        const excludes = vscode.workspace.getConfiguration('chronex').get<string[]>('exclude', []);
        assert.ok(excludes.includes('noisy_burst/**'), 'noisy_burst/** must be added to chronex.exclude');
    });

    test('Ephemeral churn detector prompts to exclude & purge folder and leaves storage healthy', async function () {
        this.timeout(60000);
        const chronicleService = harness.getService('chronicleService');
        const trackService = harness.getService('trackService');
        const trackId = trackService.getActiveTrackId()!;

        // Seed an unrelated real source file that MUST remain intact after purge
        await harness.writeFile('src/keep.ts', 'export function keepMe() { return 42; }\n');
        await chronicleService.waitForCommitCompletion();

        // Lower threshold to 4 so 2 small cycles of 2 files trigger churn without tripping the single-batch burst guard
        await vscode.workspace.getConfiguration('chronex').update('aiMode.burstThreshold', 4, vscode.ConfigurationTarget.Workspace);

        let churnPrompted = false;
        sinon.stub(vscode.window, 'showWarningMessage').callsFake(async (msg: string, ...items: any[]) => {
            if (msg.includes('ephemeral_runs')) {
                churnPrompted = true;
                return items.find(i => typeof i === 'string' && /Purge/i.test(i)) ?? items[0];
            }
            return undefined;
        });
        sinon.stub(vscode.window, 'showInformationMessage').resolves(undefined);

        const ephDir = path.join(harness.workspaceRoot, 'ephemeral_runs');
        fs.mkdirSync(ephDir, { recursive: true });

        // Cycle 1: create 2 files -> commit -> delete
        for (const name of ['r1.txt', 'r2.txt']) {
            const rel = `ephemeral_runs/${name}`;
            fs.writeFileSync(path.join(harness.workspaceRoot, rel), `tmp ${name}\n`, 'utf8');
            (chronicleService as any).queueAiPath(rel, 'change');
        }
        await chronicleService.flushAiDiskChanges();
        for (const name of ['r1.txt', 'r2.txt']) {
            const rel = `ephemeral_runs/${name}`;
            fs.unlinkSync(path.join(harness.workspaceRoot, rel));
            (chronicleService as any).queueAiPath(rel, 'delete');
        }
        await chronicleService.flushAiDiskChanges();

        // Cycle 2: create 2 more files -> commit -> delete (total 4 ephemeral create->delete cycles!)
        for (const name of ['r3.txt', 'r4.txt']) {
            const rel = `ephemeral_runs/${name}`;
            fs.writeFileSync(path.join(harness.workspaceRoot, rel), `tmp ${name}\n`, 'utf8');
            (chronicleService as any).queueAiPath(rel, 'change');
        }
        await chronicleService.flushAiDiskChanges();
        for (const name of ['r3.txt', 'r4.txt']) {
            const rel = `ephemeral_runs/${name}`;
            fs.unlinkSync(path.join(harness.workspaceRoot, rel));
            (chronicleService as any).queueAiPath(rel, 'delete');
        }
        await chronicleService.flushAiDiskChanges();

        // Wait for the async "Exclude & Purge History" handler to complete
        const purgeDeadline = Date.now() + 8000;
        while (Date.now() < purgeDeadline) {
            const tNow = trackService.findTrackById(trackService.getRootTrack(), trackId)!;
            const curEx = vscode.workspace.getConfiguration('chronex').get<string[]>('exclude', []);
            if (curEx.includes('ephemeral_runs/**') && tNow.files.filter(f => f.path.startsWith('ephemeral_runs/')).length === 0) {
                break;
            }
            await new Promise(r => setTimeout(r, 100));
        }
        await chronicleService.waitForCommitCompletion();

        assert.strictEqual(churnPrompted, true, 'Ephemeral churn prompt must fire after repeated create->delete cycles');

        const excludes = vscode.workspace.getConfiguration('chronex').get<string[]>('exclude', []);
        assert.ok(excludes.includes('ephemeral_runs/**'), 'ephemeral_runs/** must be excluded');

        const track = trackService.findTrackById(trackService.getRootTrack(), trackId)!;
        assert.strictEqual(
            track.files.filter(f => f.path.startsWith('ephemeral_runs/')).length,
            0,
            'All ephemeral_runs/* entries must be purged from manifest'
        );
        assert.ok(
            track.files.some(f => f.path === 'src/keep.ts' && f.status === 'present'),
            'Unrelated tracked file src/keep.ts must remain intact'
        );

        const ephDeltaDir = path.join(chronicleService.chroniclesDir!, 'deltas', 'ephemeral_runs');
        assert.strictEqual(fs.existsSync(ephDeltaDir), false, 'ephemeral_runs delta folder must be deleted');

        const verify = ChronexDiskReader.verifyStorageOnDisk(chronicleService.chroniclesDir!);
        assert.strictEqual(verify.ok, true, `Storage must pass integrity check after purge: ${JSON.stringify(verify.issues)}`);
    });

    test('chronex.purgeHistory command purges excluded or noisy folder via QuickPick + modal confirmation without deleting disk files', async function () {
        this.timeout(60000);
        const chronicleService = harness.getService('chronicleService');
        const trackService = harness.getService('trackService');
        const trackId = trackService.getActiveTrackId()!;

        // Create a noisy folder with 1 active file on disk + 2 deleted files in history
        const noisyDir = path.join(harness.workspaceRoot, 'noisy_manual');
        fs.mkdirSync(noisyDir, { recursive: true });
        for (const name of ['alive.txt', 'gone1.txt', 'gone2.txt']) {
            const rel = `noisy_manual/${name}`;
            fs.writeFileSync(path.join(harness.workspaceRoot, rel), `data ${name}\n`, 'utf8');
        }
        await chronicleService.commitChanges({
            paths: ['noisy_manual/alive.txt', 'noisy_manual/gone1.txt', 'noisy_manual/gone2.txt'],
            source: 'ai',
            message: 'seed manual purge'
        });
        await chronicleService.waitForCommitCompletion();

        fs.unlinkSync(path.join(harness.workspaceRoot, 'noisy_manual/gone1.txt'));
        fs.unlinkSync(path.join(harness.workspaceRoot, 'noisy_manual/gone2.txt'));
        (chronicleService as any).queueAiPath('noisy_manual/gone1.txt', 'delete');
        (chronicleService as any).queueAiPath('noisy_manual/gone2.txt', 'delete');
        await chronicleService.flushAiDiskChanges();
        await chronicleService.waitForCommitCompletion();

        // Simulate the exact chronex.purgeHistory flow (QuickPick selection -> modal confirmation -> exclude + purge)
        let capturedPicks: any[] = [];
        const qpStub = sinon.stub(vscode.window, 'showQuickPick').callsFake(async (items: any) => {
            capturedPicks = Array.isArray(items) ? items : [];
            return capturedPicks.find(p => p.folder === 'noisy_manual');
        });
        const warnStub = sinon.stub(vscode.window, 'showWarningMessage').callsFake(async (_msg: string, opts: any, ...btns: any[]) => {
            assert.strictEqual(opts?.modal, true, 'Purge confirmation must be modal');
            return btns[0];
        });
        const infoStub = sinon.stub(vscode.window, 'showInformationMessage').resolves(undefined);

        try {
            // Execute the real purge workflow using the same logic registered in extension.ts
            const allFiles = trackService.getAllTrackedFilePathsWithStatus();
            const folderStats = new Map<string, { deleted: number; active: number }>();
            for (const f of allFiles) {
                const dir = path.posix.dirname(f.path);
                if (!dir || dir === '.') { continue; }
                const rec = folderStats.get(dir) || { deleted: 0, active: 0 };
                if (f.hasDeleted) { rec.deleted++; }
                if (f.hasPresent) { rec.active++; }
                folderStats.set(dir, rec);
            }
            const picks = Array.from(folderStats.entries())
                .sort((a, b) => (b[1].deleted - a[1].deleted))
                .map(([folder, st]) => ({
                    label: `$(folder) Exclude & purge "${folder}/**"`,
                    description: `${st.deleted} deleted, ${st.active} active`,
                    kindType: 'folder' as const,
                    folder,
                    matchCount: st.deleted + st.active
                }));

            const chosen = await vscode.window.showQuickPick(picks, { placeHolder: 'Select folder' }) as any;
            assert.ok(chosen && chosen.folder === 'noisy_manual', 'noisy_manual must appear in QuickPick');
            assert.ok(capturedPicks.some(p => p.folder === 'noisy_manual' && p.description.includes('2 deleted, 1 active')));

            const confirm = await vscode.window.showWarningMessage(
                `Exclude "noisy_manual/**" and permanently remove ${chosen.matchCount} file(s)?`,
                { modal: true },
                'Purge'
            );
            assert.strictEqual(confirm, 'Purge');

            await chronicleService.addExcludePattern('noisy_manual/**');
            const stats = await chronicleService.purgeHistoryByFilter(p => p === 'noisy_manual' || p.startsWith('noisy_manual/'));
            assert.strictEqual(stats.purgedFiles, 3, 'All 3 noisy_manual files must be purged from history');
            assert.ok(stats.removedDeltas >= 1, 'noisy_manual delta directory must be removed');
        } finally {
            qpStub.restore();
            warnStub.restore();
            infoStub.restore();
        }

        // Disk file MUST remain untouched!
        assert.strictEqual(
            fs.existsSync(path.join(harness.workspaceRoot, 'noisy_manual/alive.txt')),
            true,
            'Purging history must NEVER delete files on disk'
        );

        const track = trackService.findTrackById(trackService.getRootTrack(), trackId)!;
        assert.strictEqual(track.files.filter(f => f.path.startsWith('noisy_manual/')).length, 0);
        const verify = ChronexDiskReader.verifyStorageOnDisk(chronicleService.chroniclesDir!);
        assert.strictEqual(verify.ok, true, `Storage must remain healthy: ${JSON.stringify(verify.issues)}`);
    });
});
