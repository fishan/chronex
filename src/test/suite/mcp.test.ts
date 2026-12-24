/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import * as assert from 'assert';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { ChronexDiskReader } from '../../mcp/disk-reader';

suite('Chronex MCP Server Test Suite', () => {
    test('ChronexDiskReader should correctly locate and parse .chronicles directory', async () => {
        const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chronex-mcp-fixture-'));
        try {
            const chroniclesDir = path.join(fixtureDir, '.chronicles');
            fs.mkdirSync(chroniclesDir, { recursive: true });

            const indexPath = path.join(chroniclesDir, '.chronexed');
            const sampleRoot = {
                id: 'root-main',
                name: 'main',
                status: 'active',
                parentId: null,
                createdAt: Date.now(),
                files: [],
                tracks: [
                    {
                        id: 'sub-feature',
                        name: 'ai/feature-x',
                        status: 'inactive',
                        parentId: 'root-main',
                        createdAt: Date.now(),
                        files: [],
                        tracks: [],
                        checkpoints: [
                            {
                                id: 'cp-1',
                                name: 'Initial prompt checkpoint',
                                comment: 'Tested baseline',
                                trackId: 'sub-feature',
                                createdAt: Date.now()
                            }
                        ]
                    }
                ],
                checkpoints: []
            };
            fs.writeFileSync(indexPath, JSON.stringify(sampleRoot, null, 2), 'utf8');

            const found = ChronexDiskReader.findChroniclesDir(fixtureDir);
            assert.ok(found, 'Should find chronicles directory in fixture');
            assert.strictEqual(found.workspaceRoot, fixtureDir);

            const info = ChronexDiskReader.getWorkspaceInfo(found.chroniclesDir);
            assert.ok(info, 'Should retrieve workspace info');
            assert.strictEqual(info.activeTrack?.name, 'main');
            assert.strictEqual(info.tracks.length, 2);
            assert.strictEqual(info.checkpoints.length, 1);
            assert.strictEqual(info.checkpoints[0].name, 'Initial prompt checkpoint');
        } finally {
            fs.rmSync(fixtureDir, { recursive: true, force: true });
        }
    });
});

