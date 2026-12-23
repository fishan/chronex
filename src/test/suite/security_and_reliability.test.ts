/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import * as assert from 'assert';
import * as cp from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ChronexDiskReader } from '../../mcp/disk-reader';
import { resolveSafeWorkspacePath, writeFileAtomic, isSafeRegexPattern, withChroniclesLock } from '../../utils';

function createTempChronexWorkspace(): { baseDir: string; workspaceRoot: string; outsideDir: string; chroniclesDir: string } {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chronex-sec-test-'));
    const workspaceRoot = path.join(baseDir, 'workspace');
    const outsideDir = path.join(baseDir, 'outside');
    const chroniclesDir = path.join(workspaceRoot, '.chronicles');

    fs.mkdirSync(workspaceRoot, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(path.join(chroniclesDir, 'logs'), { recursive: true });
    fs.mkdirSync(path.join(chroniclesDir, 'deltas'), { recursive: true });

    const rootTrack = {
        id: 'track-main',
        name: 'main',
        status: 'active',
        isMainstream: true,
        parentId: null,
        createdAt: Date.now(),
        files: [],
        checkpoints: [],
        tracks: []
    };
    writeFileAtomic(path.join(chroniclesDir, '.chronexed'), JSON.stringify(rootTrack, null, 4), 'utf8');

    return { baseDir, workspaceRoot, outsideDir, chroniclesDir };
}

suite('Chronex Security & Reliability Suite', () => {
    let baseDir: string;
    let workspaceRoot: string;
    let outsideDir: string;
    let chroniclesDir: string;

    setup(() => {
        const env = createTempChronexWorkspace();
        baseDir = env.baseDir;
        workspaceRoot = env.workspaceRoot;
        outsideDir = env.outsideDir;
        chroniclesDir = env.chroniclesDir;
    });

    teardown(() => {
        try {
            fs.rmSync(baseDir, { recursive: true, force: true });
        } catch {
            // ignore cleanup errors on Windows
        }
    });

    test('Path traversal in .chronex is blocked by readNoteOnDisk and getWorkshopSummary', () => {
        const secretPath = path.join(outsideDir, 'secret.txt');
        fs.writeFileSync(secretPath, '- [x] TOP_SECRET_TOKEN_12345\n', 'utf8');

        const maliciousChronex = {
            workshop: {
                id: 'wb-root',
                name: 'Workshop',
                content: [
                    {
                        id: 'note-escape-rel',
                        type: 'note',
                        title: 'EscapeRel',
                        filePath: '../outside/secret.txt'
                    },
                    {
                        id: 'note-escape-abs',
                        type: 'note',
                        title: 'EscapeAbs',
                        filePath: secretPath
                    },
                    {
                        id: 'link-escape',
                        type: 'link',
                        path: '../outside/secret.txt'
                    }
                ],
                groups: []
            }
        };
        fs.writeFileSync(path.join(workspaceRoot, '.chronex'), JSON.stringify(maliciousChronex, null, 2), 'utf8');

        assert.throws(
            () => ChronexDiskReader.readNoteOnDisk(workspaceRoot, { noteId: 'note-escape-rel' }),
            /escapes workspace root/i
        );
        assert.throws(
            () => ChronexDiskReader.readNoteOnDisk(workspaceRoot, { noteId: 'note-escape-abs' }),
            /escapes workspace root/i
        );

        const summary = ChronexDiskReader.getWorkshopSummary(workspaceRoot);
        assert.strictEqual(summary.workshop.files[0].existsOnDisk, false);
        assert.deepStrictEqual(summary.workshop.notes[0].checklist, { total: 0, checked: 0, unchecked: 0 });
        assert.deepStrictEqual(summary.workshop.notes[1].checklist, { total: 0, checked: 0, unchecked: 0 });
    });

    test('Symlink / junction escape is blocked in resolveSafeWorkspacePath, createFileOnDisk, trackFilesOnDisk, and readNoteOnDisk', () => {
        const secretPath = path.join(outsideDir, 'secret.txt');
        fs.writeFileSync(secretPath, 'SENSITIVE_OUTSIDE_DATA', 'utf8');

        const linkPath = path.join(workspaceRoot, 'link_out');
        // 'junction' works on Windows without admin privileges; 'dir' on POSIX
        fs.symlinkSync(outsideDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');

        assert.strictEqual(resolveSafeWorkspacePath(workspaceRoot, 'link_out/secret.txt'), null);
        assert.strictEqual(resolveSafeWorkspacePath(workspaceRoot, 'link_out/new_dir/pwned.txt'), null);

        // createFileOnDisk must refuse to write through symlink
        assert.throws(
            () => ChronexDiskReader.createFileOnDisk(workspaceRoot, chroniclesDir, 'link_out/pwned.txt', 'HACKED'),
            /escapes via symlink|outside workspace root/i
        );
        assert.strictEqual(fs.existsSync(path.join(outsideDir, 'pwned.txt')), false);

        // trackFilesOnDisk must skip symlinked outside file
        const trackRes = ChronexDiskReader.trackFilesOnDisk(workspaceRoot, chroniclesDir, ['link_out/secret.txt']);
        assert.strictEqual(trackRes.tracked.length, 0);
        assert.strictEqual(trackRes.skipped.length, 1);

        // readNoteOnDisk must refuse to read note through symlink
        const symlinkChronex = {
            workshop: {
                id: 'wb-root',
                name: 'Workshop',
                content: [
                    {
                        id: 'note-symlink',
                        type: 'note',
                        title: 'SymlinkNote',
                        filePath: 'link_out/secret.txt'
                    }
                ],
                groups: []
            }
        };
        fs.writeFileSync(path.join(workspaceRoot, '.chronex'), JSON.stringify(symlinkChronex, null, 2), 'utf8');
        assert.throws(
            () => ChronexDiskReader.readNoteOnDisk(workspaceRoot, { noteId: 'note-symlink' }),
            /escapes workspace root/i
        );
    });

    test('commitChangesOnDisk enforces 5MB size limit and binary data guard', () => {
        ChronexDiskReader.createFileOnDisk(workspaceRoot, chroniclesDir, 'data.txt', 'initial line\n');

        // 1. Overwrite with > 5MB content
        const bigPath = path.join(workspaceRoot, 'data.txt');
        fs.writeFileSync(bigPath, 'A'.repeat(5 * 1024 * 1024 + 128), 'utf8');
        const bigRes = ChronexDiskReader.commitChangesOnDisk(workspaceRoot, chroniclesDir, { paths: ['data.txt'] });
        assert.strictEqual(bigRes.committed.length, 0);
        assert.strictEqual(bigRes.skipped.length, 1);
        assert.match(bigRes.skipped[0].reason, /5MB/i);

        // 2. Overwrite with binary (null bytes)
        fs.writeFileSync(bigPath, Buffer.from([0x48, 0x65, 0x00, 0x6c, 0x6f, 0x00]));
        const binRes = ChronexDiskReader.commitChangesOnDisk(workspaceRoot, chroniclesDir, { paths: ['data.txt'] });
        assert.strictEqual(binRes.committed.length, 0);
        assert.strictEqual(binRes.skipped.length, 1);
        assert.match(binRes.skipped[0].reason, /binary/i);
    });

    test('Atomic writes leave valid JSON and zero leftover .tmp files', () => {
        ChronexDiskReader.createFileOnDisk(workspaceRoot, chroniclesDir, 'app.ts', 'export const v = 1;\n');
        fs.writeFileSync(path.join(workspaceRoot, 'app.ts'), 'export const v = 2;\n', 'utf8');
        ChronexDiskReader.commitChangesOnDisk(workspaceRoot, chroniclesDir, { paths: ['app.ts'] });

        const rootFiles = fs.readdirSync(chroniclesDir);
        const logFiles = fs.readdirSync(path.join(chroniclesDir, 'logs'));
        assert.strictEqual(rootFiles.some(f => f.endsWith('.tmp')), false);
        assert.strictEqual(logFiles.some(f => f.endsWith('.tmp')), false);

        const parsedIndex = JSON.parse(fs.readFileSync(path.join(chroniclesDir, '.chronexed'), 'utf8'));
        assert.strictEqual(parsedIndex.id, 'track-main');
        assert.strictEqual(parsedIndex.files.length, 1);
    });

    test('Stress: 100 sequential edits reconstruct byte-for-byte accurately', function () {
        this.timeout(15000);
        const relFile = 'src/counter.ts';
        const absFile = path.join(workspaceRoot, relFile);

        let content = 'export function calc(x: number): number {\n    return x + 0;\n}\n';
        ChronexDiskReader.createFileOnDisk(workspaceRoot, chroniclesDir, relFile, content);

        for (let i = 1; i <= 100; i++) {
            content = [
                `// Revision ${i}`,
                `export function calc(x: number): number {`,
                `    const step = ${i};`,
                `    return x + step * 2;`,
                `}`,
                i % 10 === 0 ? `export const milestone_${i} = true;` : ''
            ].filter(Boolean).join('\n') + '\n';

            fs.writeFileSync(absFile, content, 'utf8');
            const res = ChronexDiskReader.commitChangesOnDisk(workspaceRoot, chroniclesDir, { paths: [relFile] });
            assert.strictEqual(res.committed.length, 1, `Expected commit at step ${i}`);
        }

        const reconstructed = ChronexDiskReader.reconstructFileOnDisk(chroniclesDir, 'track-main', relFile);
        assert.ok(reconstructed !== null, 'Reconstructed content must not be null');

        const expectedHash = crypto.createHash('sha256').update(content, 'utf8').digest('hex');
        const actualHash = crypto.createHash('sha256').update(reconstructed!, 'utf8').digest('hex');
        assert.strictEqual(actualHash, expectedHash, 'Reconstructed content SHA-256 must match disk byte-for-byte');

        const history = ChronexDiskReader.getFileHistory(chroniclesDir, relFile);
        assert.strictEqual(history.length, 101, 'Expected 1 initial + 100 sequential commits');
    });

    test('Chunk read/write blocks path traversal outside .chronicles/deltas', () => {
        const secretPath = path.join(outsideDir, 'secret.txt');
        fs.writeFileSync(secretPath, 'OUTSIDE_CHUNK_SECRET', 'utf8');

        const readResult = ChronexDiskReader.readChunkOnDisk(chroniclesDir, '../../../outside', 'secret.txt', 0, 20);
        assert.strictEqual(readResult, null);

        assert.throws(
            () => ChronexDiskReader.writeChunkOnDisk(chroniclesDir, '../../../outside/pwned', 'BAD_DATA'),
            /escapes \.chronicles\/deltas/i
        );
        assert.strictEqual(fs.existsSync(path.join(outsideDir, 'pwned')), false);
    });

    test('ReDoS guard rejects catastrophic regexes in chronex.parsers.json without hanging', () => {
        assert.strictEqual(isSafeRegexPattern('(a+)+$'), false);
        assert.strictEqual(isSafeRegexPattern('([a-zA-Z]+)*$'), false);
        assert.strictEqual(isSafeRegexPattern('a'.repeat(600)), false);
        assert.strictEqual(isSafeRegexPattern('^\\s*(async\\s+)?def\\s+([a-zA-Z_][a-zA-Z0-9_]+)\\s*\\('), true);

        const evilParsers = {
            functions: {
                rules: [
                    { id: 'evil-redos', regex: '^(a+)+$', labelCaptureGroup: 1 }
                ]
            }
        };
        fs.writeFileSync(path.join(chroniclesDir, 'chronex.parsers.json'), JSON.stringify(evilParsers), 'utf8');

        const start = Date.now();
        const entities = ChronexDiskReader.parseEntitiesFromContent(chroniclesDir, 'a'.repeat(40) + '!', 'test.ts');
        const elapsed = Date.now() - start;
        assert.strictEqual(entities.length, 0);
        assert.ok(elapsed < 500, `Parser should reject ReDoS immediately, took ${elapsed}ms`);
    });

    test('withChroniclesLock prevents concurrent lock overlap, breaks stale locks, and cleans up .lock', () => {
        const lockPath = path.join(chroniclesDir, '.lock');
        let ran = false;
        withChroniclesLock(chroniclesDir, () => {
            assert.strictEqual(fs.existsSync(lockPath), true);
            // Re-entrant call in same process must succeed without deadlock
            withChroniclesLock(chroniclesDir, () => {
                ran = true;
            });
        });
        assert.strictEqual(ran, true);
        assert.strictEqual(fs.existsSync(lockPath), false);

        // Stale lock (> staleMs) should be automatically broken and cleaned up
        fs.writeFileSync(lockPath, '999999:0', 'utf8');
        const oldTime = new Date(Date.now() - 60000);
        fs.utimesSync(lockPath, oldTime, oldTime);
        let recovered = false;
        withChroniclesLock(chroniclesDir, () => { recovered = true; }, 500, 1000);
        assert.strictEqual(recovered, true);
        assert.strictEqual(fs.existsSync(lockPath), false);
    });

    test('writeChunkOnDisk rotates to 0002.chunk once 0001.chunk exceeds 1MB', () => {
        const bigChunk = 'X'.repeat(600 * 1024); // 600 KB
        const [c1] = ChronexDiskReader.writeChunkOnDisk(chroniclesDir, 'src/big.ts', bigChunk);
        const [c2] = ChronexDiskReader.writeChunkOnDisk(chroniclesDir, 'src/big.ts', bigChunk);
        // After 2nd write, 0001.chunk is ~1.2 MB -> 3rd write must rotate to chunk 2
        const [c3, off3, len3] = ChronexDiskReader.writeChunkOnDisk(chroniclesDir, 'src/big.ts', 'rotated-payload');
        assert.strictEqual(c1, 1);
        assert.strictEqual(c2, 1);
        assert.strictEqual(c3, 2);
        const readBack = ChronexDiskReader.readChunkOnDisk(chroniclesDir, 'src/big.ts', c3, off3, len3);
        assert.strictEqual(readBack, 'rotated-payload');
    });

    test('verifyStorageOnDisk reports healthy storage and catches truncated chunks / broken logs', () => {
        ChronexDiskReader.createFileOnDisk(workspaceRoot, chroniclesDir, 'ok.ts', 'export const ok = true;\n');
        const healthy = ChronexDiskReader.verifyStorageOnDisk(chroniclesDir);
        assert.strictEqual(healthy.ok, true);
        assert.strictEqual(healthy.tracksChecked, 1);
        assert.strictEqual(healthy.commitsChecked, 1);
        assert.strictEqual(healthy.chunkRefsChecked, 1);
        assert.strictEqual(healthy.issues.length, 0);

        // Corrupt a chunk by truncating it to 2 bytes
        const chunkPath = path.join(chroniclesDir, 'deltas', 'ok.ts', '0001.chunk');
        fs.writeFileSync(chunkPath, 'ab', 'utf8');
        const broken = ChronexDiskReader.verifyStorageOnDisk(chroniclesDir);
        assert.strictEqual(broken.ok, false);
        assert.ok(broken.issues.some(i => /exceeds file size/i.test(i.message)));
    });

    test('Stress: batch commit of 50 simultaneous files preserves exact SHA-256 and passes storage verification', function () {
        this.timeout(20000);
        const paths: string[] = [];
        for (let i = 0; i < 50; i++) {
            const rel = `src/mod_${i}/index.ts`;
            const abs = path.join(workspaceRoot, rel);
            fs.mkdirSync(path.dirname(abs), { recursive: true });
            fs.writeFileSync(abs, `export const id = ${i};\nexport function run_${i}() { return ${i}; }\n`, 'utf8');
            paths.push(rel);
        }

        const trackRes = ChronexDiskReader.trackFilesOnDisk(workspaceRoot, chroniclesDir, paths);
        assert.strictEqual(trackRes.tracked.length, 50);
        assert.strictEqual(trackRes.skipped.length, 0);

        const expectedHashes = new Map<string, string>();
        for (let i = 0; i < 50; i++) {
            const rel = paths[i];
            const updated = `export const id = ${i};\nexport function run_${i}(x: number) { return x + ${i * 10}; }\n`;
            fs.writeFileSync(path.join(workspaceRoot, rel), updated, 'utf8');
            expectedHashes.set(rel, crypto.createHash('sha256').update(updated, 'utf8').digest('hex'));
        }

        const commitRes = ChronexDiskReader.commitChangesOnDisk(workspaceRoot, chroniclesDir);
        assert.strictEqual(commitRes.committed.length, 50);
        assert.strictEqual(commitRes.skipped.length, 0);

        for (const rel of paths) {
            const reconstructed = ChronexDiskReader.reconstructFileOnDisk(chroniclesDir, 'track-main', rel);
            assert.ok(reconstructed !== null, `Missing reconstructed content for ${rel}`);
            const actualHash = crypto.createHash('sha256').update(reconstructed!, 'utf8').digest('hex');
            assert.strictEqual(actualHash, expectedHashes.get(rel), `Hash mismatch for ${rel}`);
        }

        const report = ChronexDiskReader.verifyStorageOnDisk(chroniclesDir);
        assert.strictEqual(report.ok, true);
        assert.strictEqual(report.chunkRefsChecked, 100);
    });

    test('Delete and recreate file lifecycle records DELETE then MODIFY accurately', () => {
        const rel = 'lifecycle.ts';
        const abs = path.join(workspaceRoot, rel);
        ChronexDiskReader.createFileOnDisk(workspaceRoot, chroniclesDir, rel, 'export const stage = 1;\n');

        // Delete on disk and commit
        fs.unlinkSync(abs);
        const delRes = ChronexDiskReader.commitChangesOnDisk(workspaceRoot, chroniclesDir, { paths: [rel] });
        assert.strictEqual(delRes.committed.length, 1);
        assert.strictEqual(delRes.committed[0].bytesAfter, 0);
        assert.strictEqual(ChronexDiskReader.reconstructFileOnDisk(chroniclesDir, 'track-main', rel), null);

        // Recreate on disk and re-track
        fs.writeFileSync(abs, 'export const stage = 2;\n', 'utf8');
        const retrackRes = ChronexDiskReader.trackFilesOnDisk(workspaceRoot, chroniclesDir, [rel]);
        assert.strictEqual(retrackRes.tracked.length, 1);
        assert.strictEqual(
            ChronexDiskReader.reconstructFileOnDisk(chroniclesDir, 'track-main', rel),
            'export const stage = 2;\n'
        );
    });

    test('untrackFilesOnDisk stops tracking without deleting file on disk', () => {
        const rel = 'keep_me.ts';
        const abs = path.join(workspaceRoot, rel);
        ChronexDiskReader.createFileOnDisk(workspaceRoot, chroniclesDir, rel, 'export const keep = 1;\n');

        const untrackRes = ChronexDiskReader.untrackFilesOnDisk(workspaceRoot, chroniclesDir, [rel, 'nonexistent.ts']);
        assert.deepStrictEqual(untrackRes.untracked, [rel]);
        assert.deepStrictEqual(untrackRes.notFound, ['nonexistent.ts']);
        assert.strictEqual(fs.existsSync(abs), true);

        fs.writeFileSync(abs, 'export const keep = 2;\n', 'utf8');
        const commitRes = ChronexDiskReader.commitChangesOnDisk(workspaceRoot, chroniclesDir, { paths: [rel] });
        assert.strictEqual(commitRes.committed.length, 0);
        assert.strictEqual(commitRes.skipped.length, 1);
    });

    test('Mainstream lineage and pinned track shortcuts work and reject archived tracks', () => {
        const indexPath = path.join(chroniclesDir, '.chronexed');
        const multiTree = {
            id: 'track-main',
            name: 'main',
            status: 'inactive',
            isMainstream: true,
            parentId: null,
            createdAt: Date.now() - 3000,
            files: [],
            checkpoints: [],
            tracks: [
                {
                    id: 'track-a',
                    name: 'feat-a',
                    status: 'active',
                    isMainstream: false,
                    parentId: 'track-main',
                    createdAt: Date.now() - 2000,
                    files: [],
                    checkpoints: [],
                    tracks: [
                        {
                            id: 'track-b',
                            name: 'feat-b',
                            status: 'inactive',
                            isMainstream: false,
                            parentId: 'track-a',
                            createdAt: Date.now() - 1000,
                            files: [],
                            checkpoints: [],
                            tracks: []
                        }
                    ]
                },
                {
                    id: 'track-arch',
                    name: 'archived-exp',
                    status: 'archived',
                    isMainstream: false,
                    parentId: 'track-main',
                    createdAt: Date.now() - 500,
                    files: [],
                    checkpoints: [],
                    tracks: []
                }
            ]
        };
        writeFileAtomic(indexPath, JSON.stringify(multiTree, null, 4), 'utf8');

        const archRes = ChronexDiskReader.setMainstreamTrackOnDisk(chroniclesDir, 'track-arch');
        assert.strictEqual(archRes.success, false);

        const okRes = ChronexDiskReader.setMainstreamTrackOnDisk(chroniclesDir, 'feat-b');
        assert.strictEqual(okRes.success, true);
        assert.strictEqual(okRes.mainstreamTrackId, 'track-b');
        assert.deepStrictEqual(okRes.mainstreamPath?.map(x => x.id), ['track-main', 'track-a', 'track-b']);

        ChronexDiskReader.pinTrackOnDisk(chroniclesDir, 'track-a', 'Feature A');
        const pinned = ChronexDiskReader.getQuickAccessTracksOnDisk(chroniclesDir);
        assert.strictEqual(pinned.length, 1);
        assert.strictEqual(pinned[0].aliasName, 'Feature A');

        ChronexDiskReader.unpinTrackOnDisk(chroniclesDir, 'track-a');
        assert.strictEqual(ChronexDiskReader.getQuickAccessTracksOnDisk(chroniclesDir).length, 0);
    });

    test('AST entity parser extracts JS/TS and Python functions/classes and ignores control-flow keywords', () => {
        const tsCode = [
            'export class Calculator {',
            '    public add(a: number, b: number) {',
            '        if (a < 0) {',
            '            return 0;',
            '        }',
            '        return a + b;',
            '    }',
            '}',
            'export const multiply = (x: number, y: number) => {',
            '    for (let i = 0; i < 2; i++) {',
            '        x += 0;',
            '    }',
            '    return x * y;',
            '};'
        ].join('\n');

        const tsEntities = ChronexDiskReader.flattenEntities(
            ChronexDiskReader.parseEntitiesFromContent(chroniclesDir, tsCode, 'calc.ts')
        );
        const tsLabels = tsEntities.map(e => e.label);
        assert.ok(tsLabels.includes('Calculator'));
        assert.ok(tsLabels.includes('add'));
        assert.ok(tsLabels.includes('multiply'));
        assert.strictEqual(tsLabels.includes('if'), false);
        assert.strictEqual(tsLabels.includes('for'), false);

        const pyCode = [
            'class Engine:',
            '    def start(self):',
            '        return True',
            '',
            'async def fetch_data(url):',
            '    return url'
        ].join('\n');

        const pyEntities = ChronexDiskReader.flattenEntities(
            ChronexDiskReader.parseEntitiesFromContent(chroniclesDir, pyCode, 'engine.py')
        );
        const pyLabels = pyEntities.map(e => e.label);
        assert.ok(pyLabels.includes('Engine'));
        assert.ok(pyLabels.includes('start'));
        assert.ok(pyLabels.includes('fetch_data'));
    });

    test('findChroniclesDir parses JSONC .vscode/settings.json with comments and trailing commas', () => {
        const customDir = path.join(workspaceRoot, '.custom_storage');
        fs.mkdirSync(customDir, { recursive: true });
        writeFileAtomic(path.join(customDir, '.chronexed'), JSON.stringify({ id: 'custom-main', name: 'main', status: 'active', tracks: [] }), 'utf8');

        const vscodeDir = path.join(workspaceRoot, '.vscode');
        fs.mkdirSync(vscodeDir, { recursive: true });
        const jsonc = [
            '{',
            '  // Single-line comment',
            '  /* Block comment */',
            '  "chronex.storagePath": ".custom_storage",',
            '}'
        ].join('\n');
        fs.writeFileSync(path.join(vscodeDir, 'settings.json'), jsonc, 'utf8');

        const resolved = ChronexDiskReader.findChroniclesDir(workspaceRoot);
        assert.ok(resolved !== null);
        assert.strictEqual(path.resolve(resolved!.chroniclesDir), path.resolve(customDir));
    });

    test('Workshop valid note reading and checklist parsing work inside workspace', () => {
        const noteRel = '.workshop/todo.md';
        const noteAbs = path.join(workspaceRoot, noteRel);
        fs.mkdirSync(path.dirname(noteAbs), { recursive: true });
        fs.writeFileSync(noteAbs, '# Tasks\n- [x] Done 1\n- [ ] Pending 1\n- [X] Done 2\n', 'utf8');

        const chronexCfg = {
            workshop: {
                id: 'wb-root',
                name: 'Workshop',
                content: [
                    { id: 'note-1', type: 'note', title: 'Sprint TODO', filePath: noteRel }
                ],
                groups: []
            }
        };
        fs.writeFileSync(path.join(workspaceRoot, '.chronex'), JSON.stringify(chronexCfg, null, 2), 'utf8');

        const summary = ChronexDiskReader.getWorkshopSummary(workspaceRoot);
        assert.deepStrictEqual(summary.workshop.notes[0].checklist, { total: 3, checked: 2, unchecked: 1 });

        const note = ChronexDiskReader.readNoteOnDisk(workspaceRoot, { title: 'sprint todo' });
        assert.strictEqual(note.noteId, 'note-1');
        assert.ok(note.content.includes('Pending 1'));
    });

    test('withChroniclesLock times out without deleting a fresh lock held by another process', () => {
        const lockPath = path.join(chroniclesDir, '.lock');
        fs.writeFileSync(lockPath, '12345:fresh', 'utf8');

        assert.throws(
            () => withChroniclesLock(chroniclesDir, () => 'should-not-run', 120, 60000),
            /Timed out waiting for Chronex storage lock/i
        );
        // Fresh lock owned by another process must still exist
        assert.strictEqual(fs.existsSync(lockPath), true);
        fs.unlinkSync(lockPath);
    });

    test('listUntrackedFilesOnDisk excludes hidden/binary/node_modules and supports pagination + pathPrefix', () => {
        fs.mkdirSync(path.join(workspaceRoot, 'node_modules', 'pkg'), { recursive: true });
        fs.writeFileSync(path.join(workspaceRoot, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;', 'utf8');
        fs.writeFileSync(path.join(workspaceRoot, '.env'), 'SECRET=1', 'utf8');
        fs.writeFileSync(path.join(workspaceRoot, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

        fs.mkdirSync(path.join(workspaceRoot, 'src'), { recursive: true });
        for (let i = 0; i < 8; i++) {
            fs.writeFileSync(path.join(workspaceRoot, 'src', `file_${i}.ts`), `export const n = ${i};`, 'utf8');
        }
        fs.writeFileSync(path.join(workspaceRoot, 'README.md'), '# hi', 'utf8');

        const page1 = ChronexDiskReader.listUntrackedFilesOnDisk(workspaceRoot, chroniclesDir, { limit: 5, offset: 0 });
        assert.strictEqual(page1.totalUntracked, 9);
        assert.strictEqual(page1.untracked.length, 5);
        assert.strictEqual(page1.hasMore, true);

        const filtered = ChronexDiskReader.listUntrackedFilesOnDisk(workspaceRoot, chroniclesDir, { pathPrefix: 'src/' });
        assert.strictEqual(filtered.totalUntracked, 8);
        assert.strictEqual(filtered.untracked.some((u: any) => u.path.includes('node_modules') || u.path === '.env' || u.path === 'logo.png'), false);
    });

    test('Headless MCP server stdio E2E: lists 34 tools, answers chronex_status, and blocks path traversal', function () {
        this.timeout(15000);
        const secretPath = path.join(outsideDir, 'mcp_secret.txt');
        fs.writeFileSync(secretPath, 'ULTRA_SECRET_MCP_VALUE', 'utf8');

        const evilChronex = {
            workshop: {
                id: 'wb-root',
                name: 'Workshop',
                content: [
                    { id: 'note-evil', type: 'note', title: 'Evil', filePath: '../outside/mcp_secret.txt' }
                ],
                groups: []
            }
        };
        fs.writeFileSync(path.join(workspaceRoot, '.chronex'), JSON.stringify(evilChronex, null, 2), 'utf8');

        const serverEntry = path.resolve(__dirname, '..', '..', 'mcp', 'server.js');
        const payload = [
            JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } }),
            JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
            JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'chronex_status', arguments: {} } }),
            JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'chronex_workshop_read_note', arguments: { noteId: 'note-evil' } } }),
            JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'prompts/list', params: {} }),
            JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'prompts/get', params: { name: 'safe_ab_experiment', arguments: { goal: 'cache layer' } } }),
            JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'resources/list', params: {} }),
            JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'resources/read', params: { uri: 'chronex://status' } }),
            JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'ping', params: {} })
        ].join('\n') + '\n';

        const res = cp.spawnSync(process.execPath, [serverEntry], {
            input: payload,
            encoding: 'utf8',
            env: { ...process.env, CHRONEX_WORKSPACE: workspaceRoot },
            timeout: 10000
        });

        assert.strictEqual(res.status, 0, `MCP server exited with ${res.status}: ${res.stderr}`);
        const responses = res.stdout.split(/\r?\n/).filter(l => l.trim()).map(l => JSON.parse(l));
        const byId = new Map<number, any>(responses.map(r => [r.id, r]));

        const initRes = byId.get(1).result;
        assert.ok(typeof initRes.instructions === 'string' && initRes.instructions.includes('Chronex'), 'initialize must publish instructions');
        assert.ok(initRes.capabilities.tools && initRes.capabilities.prompts && initRes.capabilities.resources, 'initialize must declare tools, prompts, and resources capabilities');

        const tools = byId.get(2).result.tools;
        assert.strictEqual(tools.length, 34, 'MCP server must expose exactly 34 tools');
        for (const t of tools) {
            assert.strictEqual(t.inputSchema.additionalProperties, false, `${t.name} must declare additionalProperties: false`);
            assert.ok(t.annotations && typeof t.annotations.title === 'string' && t.annotations.title.length > 0, `${t.name} must declare annotations.title`);
            assert.strictEqual(typeof t.annotations.readOnlyHint, 'boolean', `${t.name} must declare boolean readOnlyHint`);
            assert.strictEqual(typeof t.annotations.destructiveHint, 'boolean', `${t.name} must declare boolean destructiveHint`);
            assert.strictEqual(typeof t.annotations.idempotentHint, 'boolean', `${t.name} must declare boolean idempotentHint`);
            assert.strictEqual(t.annotations.openWorldHint, false, `${t.name} must declare openWorldHint: false`);
        }
        const statusText = byId.get(3).result.content[0].text;
        assert.ok(statusText.includes('track-main'), 'chronex_status should return active track-main');

        const evilResp = byId.get(4);
        const evilStr = JSON.stringify(evilResp);
        assert.strictEqual(evilStr.includes('ULTRA_SECRET_MCP_VALUE'), false, 'MCP must NEVER leak outside file content');
        assert.ok(evilResp.result?.isError === true || evilResp.error, 'Path traversal tool call must fail');

        assert.strictEqual(byId.get(5).result.prompts.length, 4, 'MCP server must expose 4 prompts');
        assert.ok(byId.get(6).result.messages[0].content.text.includes('cache layer'), 'prompts/get should render prompt text');
        assert.strictEqual(byId.get(7).result.resources.length, 4, 'MCP server must expose 4 resources');
        assert.ok(byId.get(8).result.contents[0].text.includes('track-main'), 'resources/read chronex://status should return status JSON');
        assert.deepStrictEqual(byId.get(9).result, {}, 'ping should respond with empty object');
    });
});
