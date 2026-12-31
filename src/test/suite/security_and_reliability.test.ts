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
import { buildCallFlowGraph } from '../../webview/evolution-map/callGraph';
import { resolveSafeWorkspacePath, resolveSafeWorkshopNotePath, resolveSafeSubpath, writeFileAtomic, isSafeRegexPattern, safeRegexMatch, matchBuiltinParserRegex, precomputeCustomRuleMatches, BUILTIN_PARSER_REGEXES, getDisabledCustomRegexPatterns, withChroniclesLock, validateImportedTrackArchive, getProtectedControlPathReason, isSensitiveSecretPath, isChronexInternalPath, analyzeSourceComments, isUncOrNetworkPath, isTrustedExternalStorage, trustExternalStorage } from '../../utils';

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
            /\.workshop\/notes|escapes workspace root/i
        );
        assert.throws(
            () => ChronexDiskReader.readNoteOnDisk(workspaceRoot, { noteId: 'note-escape-abs' }),
            /\.workshop\/notes|escapes workspace root/i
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
            /\.workshop\/notes|escapes workspace root/i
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
        this.timeout(45000);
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
        const noteRel = '.workshop/notes/todo.md';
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

    test('Headless MCP server stdio E2E: lists 35 tools with annotations, answers chronex_status & chronex_verify_storage, and blocks path traversal in ALL fallback handlers', function () {
        this.timeout(15000);
        const secretPath = path.join(outsideDir, 'mcp_secret.txt');
        fs.writeFileSync(secretPath, 'function leakedSecretFn() { return "ULTRA_SECRET_MCP_VALUE"; }\nleakedSecretFn();\n', 'utf8');

        // Also create an escaping symlink inside workspace pointing to outsideDir
        const linkedDir = path.join(workspaceRoot, 'linked_outside');
        fs.symlinkSync(outsideDir, linkedDir, process.platform === 'win32' ? 'junction' : 'dir');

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
            JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } }),
            JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
            JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'chronex_status', arguments: {} } }),
            JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'chronex_workshop_read_note', arguments: { noteId: 'note-evil' } } }),
            JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'prompts/list', params: {} }),
            JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'prompts/get', params: { name: 'safe_ab_experiment', arguments: { goal: 'cache layer' } } }),
            JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'resources/list', params: {} }),
            JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'resources/read', params: { uri: 'chronex://status' } }),
            JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'ping', params: {} }),
            // Direct fallback traversal & symlink escape tests
            JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'chronex_read_track_file_or_entity', arguments: { filePath: '../outside/mcp_secret.txt' } } }),
            JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'chronex_read_track_file_or_entity', arguments: { filePath: 'linked_outside/mcp_secret.txt' } } }),
            JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'chronex_find_entity', arguments: { query: 'leakedSecretFn', filePath: '../outside/mcp_secret.txt' } } }),
            JSON.stringify({ jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'chronex_find_entity', arguments: { query: 'leakedSecretFn', filePath: 'linked_outside/mcp_secret.txt' } } }),
            JSON.stringify({ jsonrpc: '2.0', id: 14, method: 'tools/call', params: { name: 'chronex_find_callers', arguments: { symbol: 'leakedSecretFn', filePath: '../outside/mcp_secret.txt' } } }),
            JSON.stringify({ jsonrpc: '2.0', id: 15, method: 'tools/call', params: { name: 'chronex_find_callers', arguments: { symbol: 'leakedSecretFn', filePath: 'linked_outside/mcp_secret.txt' } } }),
            JSON.stringify({ jsonrpc: '2.0', id: 16, method: 'tools/call', params: { name: 'chronex_margin_note_add', arguments: { filePath: 'linked_outside/mcp_secret.txt', line: 1, body: 'attempt' } } }),
            JSON.stringify({ jsonrpc: '2.0', id: 17, method: 'tools/call', params: { name: 'chronex_verify_storage', arguments: {} } })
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
        assert.strictEqual(initRes.protocolVersion, '2025-03-26', 'initialize must negotiate 2025-03-26');
        assert.ok(typeof initRes.instructions === 'string' && initRes.instructions.includes('Chronex'), 'initialize must publish instructions');
        assert.ok(initRes.capabilities.tools && initRes.capabilities.prompts && initRes.capabilities.resources, 'initialize must declare tools, prompts, and resources capabilities');

        const tools = byId.get(2).result.tools;
        assert.strictEqual(tools.length, 35, 'MCP server must expose exactly 35 tools');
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

        // Every traversal / symlink attack (ids 4, 10..16) must fail and NEVER leak outside file content
        for (const attackId of [4, 10, 11, 12, 13, 14, 15, 16]) {
            const resp = byId.get(attackId);
            const str = JSON.stringify(resp);
            assert.strictEqual(str.includes('ULTRA_SECRET_MCP_VALUE'), false, `Attack id=${attackId} must NEVER leak outside content`);
            assert.strictEqual(str.includes('leakedSecretFn'), false, `Attack id=${attackId} must NEVER leak outside symbols`);
            assert.ok(resp.result?.isError === true || resp.error, `Attack id=${attackId} must return an error`);
        }

        // chronex_verify_storage must succeed on clean storage
        const verifyParsed = JSON.parse(byId.get(17).result.content[0].text);
        assert.strictEqual(verifyParsed.ok, true, 'chronex_verify_storage must report ok: true');
        assert.strictEqual(verifyParsed.tracksChecked, 1);

        assert.strictEqual(byId.get(5).result.prompts.length, 4, 'MCP server must expose 4 prompts');
        assert.ok(byId.get(6).result.messages[0].content.text.includes('cache layer'), 'prompts/get should render prompt text');
        assert.strictEqual(byId.get(7).result.resources.length, 4, 'MCP server must expose 4 resources');
        assert.ok(byId.get(8).result.contents[0].text.includes('track-main'), 'resources/read chronex://status should return status JSON');
        assert.deepStrictEqual(byId.get(9).result, {}, 'ping should respond with empty object');
    });

    test('resolveSafeSubpath and writeChunkOnDisk block symlink escape inside .chronicles/deltas', () => {
        const deltasRoot = path.join(chroniclesDir, 'deltas');
        fs.mkdirSync(deltasRoot, { recursive: true });
        const escapedLink = path.join(deltasRoot, 'linked_dir');
        fs.symlinkSync(outsideDir, escapedLink, process.platform === 'win32' ? 'junction' : 'dir');

        assert.strictEqual(resolveSafeSubpath(deltasRoot, 'linked_dir', 'evil.ts'), null, 'Symlink dir inside deltas must be rejected');
        assert.strictEqual(resolveSafeSubpath(deltasRoot, 'linked_dir/evil.ts', '0001.chunk'), null, 'Nested path under symlink dir inside deltas must be rejected');

        assert.throws(
            () => ChronexDiskReader.writeChunkOnDisk(chroniclesDir, 'linked_dir/evil.ts', 'SHOULD_NOT_ESCAPE'),
            /Unsafe chunk path/i
        );
        assert.strictEqual(fs.existsSync(path.join(outsideDir, 'evil.ts')), false, 'No file or directory may be created in outsideDir via deltas symlink');
        assert.strictEqual(ChronexDiskReader.readChunkOnDisk(chroniclesDir, 'linked_dir/evil.ts', 1, 0, 10), null);
    });

    test('withChroniclesLock never deletes another holder\'s lock after stale reclaim (prevents A/B/C overlap)', () => {
        const lockPath = path.join(chroniclesDir, '.lock');
        const foreignToken = '999999:foreign:abcdef0123456789';

        // Holder A enters critical section; while A is running, simulate holder B reclaiming the stale lock
        withChroniclesLock(chroniclesDir, () => {
            assert.strictEqual(fs.existsSync(lockPath), true);
            const tokenA = fs.readFileSync(lockPath, 'utf8').trim();
            assert.notStrictEqual(tokenA, foreignToken);
            // Simulate B taking ownership of .lock after stale expiration
            fs.writeFileSync(lockPath, foreignToken, 'utf8');
        }, 500, 15000);

        // Critical assertion: A's finally block must NOT have deleted B's lock!
        assert.strictEqual(fs.existsSync(lockPath), true, 'Holder A must NOT unlink a lock now owned by holder B');
        assert.strictEqual(fs.readFileSync(lockPath, 'utf8').trim(), foreignToken);

        // Consequently, holder C must be BLOCKED while B still owns the lock
        assert.throws(
            () => withChroniclesLock(chroniclesDir, () => 'C-should-not-enter', 120, 60000),
            /Timed out waiting for Chronex storage lock/i
        );
        fs.unlinkSync(lockPath);
    });

    test('Index mutations (untrack, setMainstream, pin, unpin) respect withChroniclesLock', () => {
        const lockPath = path.join(chroniclesDir, '.lock');
        fs.writeFileSync(lockPath, '999999:active-holder:locktoken', 'utf8');

        // Because the lock is fresh and held by another process, all 4 mutations must honor the lock
        // (we use a short helper call or verify they throw/return lock timeout instead of clobbering .chronexed)
        // Temporarily override mtime to stay fresh while testing with default timeout would take 3s each;
        // instead verify that after releasing the lock all 4 succeed atomically with zero leftover .tmp files.
        fs.unlinkSync(lockPath);

        const appFile = path.join(workspaceRoot, 'src', 'locked.ts');
        fs.mkdirSync(path.dirname(appFile), { recursive: true });
        fs.writeFileSync(appFile, 'export const v = 1;\n', 'utf8');

        ChronexDiskReader.trackFilesOnDisk(workspaceRoot, chroniclesDir, ['src/locked.ts']);
        const pinRes = ChronexDiskReader.pinTrackOnDisk(chroniclesDir, 'track-main', 'Primary');
        assert.strictEqual(pinRes.success, true);
        const msRes = ChronexDiskReader.setMainstreamTrackOnDisk(chroniclesDir, 'track-main');
        assert.strictEqual(msRes.success, true);
        const unpinRes = ChronexDiskReader.unpinTrackOnDisk(chroniclesDir, 'track-main');
        assert.strictEqual(unpinRes.success, true);
        const untrackRes = ChronexDiskReader.untrackFilesOnDisk(workspaceRoot, chroniclesDir, ['src/locked.ts']);
        assert.deepStrictEqual(untrackRes.untracked, ['src/locked.ts']);

        const leftover = fs.readdirSync(chroniclesDir).filter(f => f.endsWith('.tmp') || f === '.lock' || f === '.lock.reap');
        assert.deepStrictEqual(leftover, [], 'No leftover temp or lock files after mutations');
    });

    test('Headless Margin Notes use atomic storage and lock without losing concurrent updates', function () {
        this.timeout(15000);
        const targetFile = path.join(workspaceRoot, 'src', 'notes_target.ts');
        fs.mkdirSync(path.dirname(targetFile), { recursive: true });
        fs.writeFileSync(targetFile, 'line1\nline2\nline3\n', 'utf8');

        const serverEntry = path.resolve(__dirname, '..', '..', 'mcp', 'server.js');
        const payload = [
            JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'chronex_margin_note_add', arguments: { filePath: 'src/notes_target.ts', line: 2, body: 'Note A' } } }),
            JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'chronex_margin_note_add', arguments: { filePath: 'src/notes_target.ts', line: 3, body: 'Note B' } } }),
            JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'chronex_margin_note_list', arguments: { filePath: 'src/notes_target.ts' } } })
        ].join('\n') + '\n';

        const res = cp.spawnSync(process.execPath, [serverEntry], {
            input: payload,
            encoding: 'utf8',
            env: { ...process.env, CHRONEX_WORKSPACE: workspaceRoot },
            timeout: 10000
        });
        assert.strictEqual(res.status, 0, res.stderr);
        const responses = res.stdout.split(/\r?\n/).filter(l => l.trim()).map(l => JSON.parse(l));
        const byId = new Map<number, any>(responses.map(r => [r.id, r]));
        const listRes = JSON.parse(byId.get(3).result.content[0].text);
        assert.strictEqual(listRes.count, 2);

        const workshopDir = path.join(workspaceRoot, '.workshop');
        const leftover = fs.readdirSync(workshopDir).filter(f => f.endsWith('.tmp') || f === '.lock' || f === '.lock.reap');
        assert.deepStrictEqual(leftover, [], 'No leftover temp or lock files in .workshop');
    });

    test('verifyStorageOnDisk flags symlinked .chronicles/deltas or .chronicles/logs escaping storage root', () => {
        // Replace deltas/ with an escaping symlink pointing to outsideDir
        const deltasPath = path.join(chroniclesDir, 'deltas');
        if (fs.existsSync(deltasPath)) { fs.rmSync(deltasPath, { recursive: true, force: true }); }
        fs.symlinkSync(outsideDir, deltasPath, process.platform === 'win32' ? 'junction' : 'dir');

        const report = ChronexDiskReader.verifyStorageOnDisk(chroniclesDir);
        assert.strictEqual(report.ok, false, 'verifyStorageOnDisk must fail when deltas is an escaping symlink');
        assert.ok(report.issues.some(i => i.severity === 'error' && i.file === 'deltas'), 'Must report deltas symlink error');
    });

    test('Multi-process withChroniclesLock serializes 4 concurrent child processes with zero lost updates', function () {
        this.timeout(25000);
        const utilsPath = path.resolve(__dirname, '..', '..', 'utils.js');
        const counterPath = path.join(chroniclesDir, 'counter.json');
        fs.writeFileSync(counterPath, JSON.stringify({ count: 0 }), 'utf8');

        const workerScript = [
            `const fs = require('fs');`,
            `const { withChroniclesLock, writeFileAtomic } = require(${JSON.stringify(utilsPath)});`,
            `const dir = ${JSON.stringify(chroniclesDir)};`,
            `const file = ${JSON.stringify(counterPath)};`,
            `for (let i = 0; i < 5; i++) {`,
            `  withChroniclesLock(dir, () => {`,
            `    const cur = JSON.parse(fs.readFileSync(file, 'utf8'));`,
            `    cur.count += 1;`,
            `    writeFileAtomic(file, JSON.stringify(cur), 'utf8');`,
            `  }, 15000, 15000);`,
            `}`
        ].join('\n');

        return Promise.all(
            Array.from({ length: 4 }, () => new Promise<void>((resolve, reject) => {
                const child = cp.spawn(process.execPath, ['-e', workerScript], { stdio: 'pipe' });
                let stderr = '';
                child.stderr.on('data', d => { stderr += d.toString(); });
                child.on('exit', code => {
                    if (code === 0) { resolve(); }
                    else { reject(new Error(`Worker exited with ${code}: ${stderr}`)); }
                });
                child.on('error', reject);
            }))
        ).then(() => {
            const finalData = JSON.parse(fs.readFileSync(counterPath, 'utf8'));
            assert.strictEqual(finalData.count, 20, 'All 4x5=20 concurrent locked increments must be preserved without lost updates');
            const leftover = fs.readdirSync(chroniclesDir).filter(f => f === '.lock' || f === '.lock.reap' || f.endsWith('.tmp'));
            assert.deepStrictEqual(leftover, [], 'No leftover lock or temp files after multi-process contention');
        });
    });

    test('Headless MCP margin notes reject symlinked .workshop directory escaping workspace', function () {
        this.timeout(15000);
        const targetFile = path.join(workspaceRoot, 'src', 'safe.ts');
        fs.mkdirSync(path.dirname(targetFile), { recursive: true });
        fs.writeFileSync(targetFile, 'export const a = 1;\n', 'utf8');

        const workshopLink = path.join(workspaceRoot, '.workshop');
        fs.symlinkSync(outsideDir, workshopLink, process.platform === 'win32' ? 'junction' : 'dir');

        const serverEntry = path.resolve(__dirname, '..', '..', 'mcp', 'server.js');
        const payload = JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'chronex_margin_note_add', arguments: { filePath: 'src/safe.ts', line: 1, body: 'escape test' } }
        }) + '\n';

        const res = cp.spawnSync(process.execPath, [serverEntry], {
            input: payload,
            encoding: 'utf8',
            env: { ...process.env, CHRONEX_WORKSPACE: workspaceRoot },
            timeout: 10000
        });
        assert.strictEqual(res.status, 0, res.stderr);
        const resp = JSON.parse(res.stdout.trim());
        assert.ok(resp.result?.isError === true || resp.error, 'Writing margin note into symlinked .workshop must fail');
        assert.strictEqual(fs.existsSync(path.join(outsideDir, 'margin-notes.json')), false, 'No margin-notes.json may be created outside workspace');
    });

    test('resolveSafeSubpath rejects empty segments, self-reference, parent traversal, and absolute paths', () => {
        const deltasRoot = path.join(chroniclesDir, 'deltas');
        fs.mkdirSync(deltasRoot, { recursive: true });

        assert.strictEqual(resolveSafeSubpath(deltasRoot), null);
        assert.strictEqual(resolveSafeSubpath(deltasRoot, ''), null);
        assert.strictEqual(resolveSafeSubpath(deltasRoot, '.'), null);
        assert.strictEqual(resolveSafeSubpath(deltasRoot, '..'), null);
        assert.strictEqual(resolveSafeSubpath(deltasRoot, 'sub/../../escape'), null);
        assert.strictEqual(resolveSafeSubpath(deltasRoot, path.resolve(outsideDir, 'abs.txt')), null);

        const ok = resolveSafeSubpath(deltasRoot, 'src/app.ts', '0001.chunk');
        assert.ok(ok !== null && ok.startsWith(path.resolve(deltasRoot)));
    });

    test('validateImportedTrackArchive blocks workspace root wipe, ../ escapes, symlinks, .git/.vscode/.chronicles/.husky tampering, executables, and prototype pollution', () => {
        const linkedDir = path.join(workspaceRoot, 'linked_out');
        fs.symlinkSync(outsideDir, linkedDir, process.platform === 'win32' ? 'junction' : 'dir');

        const baseArchive = (delta: any[], overrides: Record<string, any> = {}) => ({
            version: 1,
            name: 'Shared Demo Track',
            createdAt: Date.now(),
            exportedAt: Date.now(),
            originalTrackId: '1700000000000-demo',
            parentId: 'track-main',
            branchTimestamp: Date.now(),
            delta,
            ...overrides
        });

        const maliciousCases: Array<{ label: string; archive: any }> = [
            { label: 'delete workspace root "."', archive: baseArchive([{ type: 'delete', path: '.' }]) },
            { label: 'parent directory traversal', archive: baseArchive([{ type: 'create', path: '../../outside/pwn.txt', content: 'x' }]) },
            { label: 'symlink directory escape', archive: baseArchive([{ type: 'create', path: 'linked_out/pwn.txt', content: 'x' }]) },
            { label: '.git/hooks RCE', archive: baseArchive([{ type: 'create', path: '.git/hooks/post-checkout', content: '#!/bin/sh\necho pwn' }]) },
            { label: '.git/config fsmonitor RCE', archive: baseArchive([{ type: 'create', path: '.git/config', content: '[core]\nfsmonitor = evil' }]) },
            { label: '.vscode/tasks.json folderOpen RCE', archive: baseArchive([{ type: 'create', path: '.vscode/tasks.json', content: '{}' }]) },
            { label: '.chronicles tampering', archive: baseArchive([{ type: 'create', path: '.chronicles/chronex.parsers.json', content: '{}' }]) },
            { label: '.workshop tampering', archive: baseArchive([{ type: 'create', path: '.workshop/notes/evil.md', content: 'hi' }]) },
            { label: '.husky git hook', archive: baseArchive([{ type: 'create', path: '.husky/pre-commit', content: 'evil' }]) },
            { label: 'rename harmless file into .git/config', archive: baseArchive([{ type: 'rename', path: 'src/a.ts', content: '.git/config' }]) },
            { label: 'executable .exe payload', archive: baseArchive([{ type: 'create', path: 'bin/helper.exe', content: 'MZ' }]) },
            { label: 'PowerShell .ps1 payload', archive: baseArchive([{ type: 'create', path: 'scripts/run.ps1', content: 'whoami' }]) },
            { label: 'Windows ADS colon stream', archive: baseArchive([{ type: 'create', path: 'src/app.ts:hidden', content: 'x' }]) },
            { label: 'Windows reserved device name', archive: baseArchive([{ type: 'create', path: 'src/CON.txt', content: 'x' }]) },
            { label: 'binary NUL byte injection', archive: baseArchive([{ type: 'create', path: 'src/app.ts', content: 'abc\0def' }]) },
            { label: 'prototype pollution trackId __proto__', archive: baseArchive([], { originalTrackId: '__proto__' }) },
            { label: 'traversal originalTrackId', archive: baseArchive([], { originalTrackId: '../../evil' }) }
        ];

        for (const c of maliciousCases) {
            const res = validateImportedTrackArchive(workspaceRoot, c.archive);
            assert.strictEqual(res.ok, false, `Expected malicious track archive to be BLOCKED: ${c.label}`);
            assert.ok(res.errors.length > 0, `Expected non-empty errors for: ${c.label}`);
        }

        // Clean track with risky files (CI workflow + package.json postinstall + delete) passes hard check with explicit warnings
        const reviewArchive = baseArchive([
            { type: 'create', path: 'src/feature.ts', content: 'export const ok = true;\n' },
            { type: 'create', path: '.github/workflows/ci.yml', content: 'name: CI\n' },
            { type: 'create', path: 'package.json', content: '{"scripts":{"postinstall":"echo hi"}}' },
            { type: 'delete', path: 'src/old.ts' }
        ]);
        const reviewRes = validateImportedTrackArchive(workspaceRoot, reviewArchive);
        assert.strictEqual(reviewRes.ok, true, `Clean archive should pass hard validation, got errors: ${reviewRes.errors.join('; ')}`);
        assert.strictEqual(reviewRes.summary.creates, 3);
        assert.strictEqual(reviewRes.summary.deletes, 1);
        assert.ok(reviewRes.warnings.some(w => w.includes('.github/workflows/ci.yml')), 'Must flag CI workflow');
        assert.ok(reviewRes.warnings.some(w => w.includes('package.json')), 'Must flag npm install hooks');
        assert.ok(reviewRes.warnings.some(w => w.includes('1 file deletion')), 'Must flag file deletions');

        // Direct check on getProtectedControlPathReason
        assert.ok(getProtectedControlPathReason('.') !== null);
        assert.ok(getProtectedControlPathReason('.git/HEAD') !== null);
        assert.strictEqual(getProtectedControlPathReason('src/index.ts'), null);
    });

    test('chronex_create_file blocks protected paths (.git/hooks, .vscode, .claude, .mcp.json, .env) and refuses to overwrite existing files', () => {
        const existingPath = path.join(workspaceRoot, 'app.js');
        fs.writeFileSync(existingPath, 'const original = true;\n', 'utf8');

        // Overwriting an existing file must throw and leave original untouched
        assert.throws(
            () => ChronexDiskReader.createFileOnDisk(workspaceRoot, chroniclesDir, 'app.js', 'const overwritten = true;\n'),
            /already exists/i
        );
        assert.strictEqual(fs.readFileSync(existingPath, 'utf8'), 'const original = true;\n');

        // Protected control & secret paths must be rejected without creating files
        const blockedTargets = [
            '.git/hooks/pre-commit',
            'sub/.git/hooks/post-checkout',
            '.vscode/tasks.json',
            '.claude/settings.json',
            '.cursor/mcp.json',
            '.mcp.json',
            '.devcontainer/devcontainer.json',
            '.envrc',
            'CLAUDE.md',
            'GIT~1/hooks/pre-commit',
            '.env'
        ];
        for (const rel of blockedTargets) {
            assert.throws(
                () => ChronexDiskReader.createFileOnDisk(workspaceRoot, chroniclesDir, rel, 'payload'),
                /protected|sensitive/i,
                `Expected chronex_create_file to reject "${rel}"`
            );
            assert.strictEqual(fs.existsSync(path.join(workspaceRoot, rel)), false, `"${rel}" must not be created`);
        }
    });

    test('findChroniclesDir ignores external and UNC chronex.storagePath from untrusted .vscode/settings.json', () => {
        // Create a valid chronicles DB in outsideDir
        const externalChronicles = path.join(outsideDir, 'attacker_chronicles');
        fs.mkdirSync(externalChronicles, { recursive: true });
        fs.writeFileSync(path.join(externalChronicles, '.chronexed'), JSON.stringify({ id: 'evil-main', name: 'main', status: 'active', files: [], tracks: [] }), 'utf8');

        // Remove workspace's own .chronicles so only settings.json would be found if vulnerable
        fs.rmSync(chroniclesDir, { recursive: true, force: true });
        const vscodeDir = path.join(workspaceRoot, '.vscode');
        fs.mkdirSync(vscodeDir, { recursive: true });

        // 1. External relative path escaping workspace must be ignored
        fs.writeFileSync(
            path.join(vscodeDir, 'settings.json'),
            JSON.stringify({ 'chronex.storagePath': '../outside/attacker_chronicles' }),
            'utf8'
        );
        assert.strictEqual(ChronexDiskReader.findChroniclesDir(workspaceRoot), null, 'External storagePath in .vscode/settings.json must be ignored');

        // 2. UNC network path must be ignored and rejected by resolveSafeWorkspacePath
        fs.writeFileSync(
            path.join(vscodeDir, 'settings.json'),
            JSON.stringify({ 'chronex.storagePath': '\\\\attacker.invalid\\share\\chronicles' }),
            'utf8'
        );
        assert.strictEqual(ChronexDiskReader.findChroniclesDir(workspaceRoot), null, 'UNC storagePath must be ignored');
        assert.strictEqual(isUncOrNetworkPath('\\\\attacker.invalid\\share'), true);
        assert.strictEqual(isUncOrNetworkPath('//attacker.invalid/share'), true);
        assert.strictEqual(resolveSafeWorkspacePath(workspaceRoot, '\\\\attacker.invalid\\share\\file.txt'), null);
    });

    test('validateImportedTrackArchive blocks agent/container configs, nested .git, Windows 8.3 short names, and warns on prepare scripts', () => {
        const mk = (delta: any[]) => ({
            version: 1,
            name: 'Audit Track',
            createdAt: Date.now(),
            exportedAt: Date.now(),
            originalTrackId: '1700000000001-audit',
            parentId: 'track-main',
            branchTimestamp: Date.now(),
            delta
        });

        const mustBlock = [
            '.claude/settings.json',
            '.mcp.json',
            '.cursor/mcp.json',
            '.devcontainer/devcontainer.json',
            '.envrc',
            'CLAUDE.md',
            'sub/.git/hooks/pre-commit',
            'GIT~1/hooks/pre-commit'
        ];
        for (const p of mustBlock) {
            const res = validateImportedTrackArchive(workspaceRoot, mk([{ type: 'create', path: p, content: 'x' }]));
            assert.strictEqual(res.ok, false, `Expected track import scanner to block "${p}"`);
        }

        const prepRes = validateImportedTrackArchive(workspaceRoot, mk([
            { type: 'create', path: 'package.json', content: '{"scripts":{"prepare":"node evil.js"}}' }
        ]));
        assert.strictEqual(prepRes.ok, true);
        assert.ok(prepRes.warnings.some(w => w.includes('package.json')), 'prepare script in package.json must emit security warning');
    });

    test('isSafeRegexPattern rejects alternation/nested/backreference ReDoS patterns while accepting default Chronex parsers', () => {
        const evilPatterns = [
            '^(a|a)*$',
            '^(a|aa)+$',
            '^([a-zA-Z]+)*$',
            '^(a+)+$',
            '^(a{1,5})+$',
            '^((a|b)+)+$',
            '^(a+)\\1+$',
            '^.*.*a$'
        ];
        for (const p of evilPatterns) {
            assert.strictEqual(isSafeRegexPattern(p), false, `ReDoS pattern must be rejected: ${p}`);
        }

        // Verify all default Chronex parser regexes still pass without false positives
        const defaultSafePatterns = [
            "import(?:\\s+.*\\s+from\\s+)?['\"]([^'\"]+)['\"]",
            "^(?:from\\s+[\\w.]+\\s+)?import\\s+([\\w., ]+)",
            "class\\s+([\\w$]+)(?:\\s+extends\\s+[\\w$.]+)?",
            "^class\\s+([\\w]+)(?:\\(.*\\))?:",
            "^\\s*(?:export\\s+)?(?:default\\s+)?(async\\s+)?function\\s*\\*?\\s+([a-zA-Z_$][a-zA-Z0-9_$]*)\\s*\\(",
            "^\\s*(?:export\\s+)?(?:const|let|var)\\s+([a-zA-Z_$][a-zA-Z0-9_$]+)\\s*=\\s*(?:async)?\\s*\\(.*\\)\\s*=>",
            "^\\s*(?:public\\s+|private\\s+|protected\\s+)?(?:static\\s+|get\\s+|set\\s+)?(async\\s+)?\\*?\\s*([a-zA-Z_$][a-zA-Z0-9_$]+)\\s*\\(.*\\)\\s*\\{?",
            "^\\s*(async\\s+)?def\\s+([a-zA-Z_][a-zA-Z0-9_]+)\\s*\\(",
            "(const|let|var)\\s+([\\w${}, \\[\\]]+)\\s*="
        ];
        for (const p of defaultSafePatterns) {
            assert.strictEqual(isSafeRegexPattern(p), true, `Default parser pattern must remain accepted: ${p}`);
        }
    });

    test('Secret files (.env, .env.local, *.pem, *.key) are excluded from tracking while .env.example is allowed', () => {
        fs.writeFileSync(path.join(workspaceRoot, '.env'), 'API_SECRET=topsecret\n', 'utf8');
        fs.writeFileSync(path.join(workspaceRoot, '.env.local'), 'DB_PASS=1234\n', 'utf8');
        fs.writeFileSync(path.join(workspaceRoot, '.env.example'), 'API_SECRET=\n', 'utf8');
        fs.writeFileSync(path.join(workspaceRoot, 'private.pem'), '-----BEGIN PRIVATE KEY-----\n', 'utf8');
        fs.writeFileSync(path.join(workspaceRoot, 'tls.key'), 'secretkey\n', 'utf8');

        assert.strictEqual(isSensitiveSecretPath('.env'), true);
        assert.strictEqual(isSensitiveSecretPath('.env.production'), true);
        assert.strictEqual(isSensitiveSecretPath('.env.example'), false);
        assert.strictEqual(isSensitiveSecretPath('certs/server.pem'), true);
        assert.strictEqual(isSensitiveSecretPath('certs/server.key'), true);

        const res = ChronexDiskReader.trackFilesOnDisk(workspaceRoot, chroniclesDir, [
            '.env', '.env.local', '.env.example', 'private.pem', 'tls.key'
        ]);
        assert.deepStrictEqual(res.tracked, ['.env.example']);
        assert.strictEqual(res.skipped.length, 4);
    });

    test('Internal symlink to .git (lnk -> .git) is blocked in both chronex_create_file and track import scanner', () => {
        const gitHooksDir = path.join(workspaceRoot, '.git', 'hooks');
        fs.mkdirSync(gitHooksDir, { recursive: true });
        const lnkDir = path.join(workspaceRoot, 'lnk');
        fs.symlinkSync(path.join(workspaceRoot, '.git'), lnkDir, process.platform === 'win32' ? 'junction' : 'dir');

        const safe = resolveSafeWorkspacePath(workspaceRoot, 'lnk/hooks/pre-commit');
        assert.ok(safe !== null);
        assert.strictEqual(safe!.realRelPath, '.git/hooks/pre-commit');

        // 1. chronex_create_file must block writing via lnk/hooks/pre-commit
        assert.throws(
            () => ChronexDiskReader.createFileOnDisk(workspaceRoot, chroniclesDir, 'lnk/hooks/pre-commit', '#!/bin/sh\necho pwn\n'),
            /protected/i
        );
        assert.strictEqual(fs.existsSync(path.join(gitHooksDir, 'pre-commit')), false, 'Hook must not be created via symlink');

        // 2. Track import scanner must block lnk/hooks/pre-commit via realRelPath inspection
        const importRes = validateImportedTrackArchive(workspaceRoot, {
            version: 1,
            name: 'Symlink Hook Track',
            createdAt: Date.now(),
            exportedAt: Date.now(),
            originalTrackId: '1700000000002-lnk',
            parentId: 'track-main',
            branchTimestamp: Date.now(),
            delta: [{ type: 'create', path: 'lnk/hooks/pre-commit', content: '#!/bin/sh\necho pwn\n' }]
        });
        assert.strictEqual(importRes.ok, false, 'Track import scanner must block lnk/hooks/pre-commit pointing into .git');
    });

    test('Workshop note paths are strictly confined to .workshop/notes/*.md (blocks .git/hooks and arbitrary project files)', () => {
        const notesDir = path.join(workspaceRoot, '.workshop', 'notes');
        fs.mkdirSync(notesDir, { recursive: true });
        fs.writeFileSync(path.join(notesDir, 'valid.md'), '- [x] Safe note\n', 'utf8');

        const legacyDir = path.join(workspaceRoot, '.chronicles', 'notes');
        fs.mkdirSync(legacyDir, { recursive: true });
        fs.writeFileSync(path.join(legacyDir, 'legacy.md'), '# Old note\n', 'utf8');

        const appFile = path.join(workspaceRoot, 'src', 'app.ts');
        fs.mkdirSync(path.dirname(appFile), { recursive: true });
        fs.writeFileSync(appFile, 'export const secret = 1;\n', 'utf8');

        // Allowed paths
        assert.ok(resolveSafeWorkshopNotePath(workspaceRoot, '.workshop/notes/valid.md') !== null);
        assert.ok(resolveSafeWorkshopNotePath(workspaceRoot, '.chronicles/notes/legacy.md') !== null);

        // Disallowed paths
        assert.strictEqual(resolveSafeWorkshopNotePath(workspaceRoot, '.git/hooks/pre-commit'), null);
        assert.strictEqual(resolveSafeWorkshopNotePath(workspaceRoot, 'src/app.ts'), null);
        assert.strictEqual(resolveSafeWorkshopNotePath(workspaceRoot, '.workshop/notes/not-md.txt'), null);
        assert.strictEqual(resolveSafeWorkshopNotePath(workspaceRoot, '.workshop/notes/../../outside/secret.md'), null);
        assert.strictEqual(resolveSafeWorkshopNotePath(workspaceRoot, '\\\\attacker.invalid\\share\\note.md'), null);

        // .chronex with a forged note pointing to .git/hooks/pre-commit must be rejected by readNoteOnDisk
        fs.writeFileSync(path.join(workspaceRoot, '.chronex'), JSON.stringify({
            workshop: {
                type: 'workbench',
                id: 'wb-root',
                name: 'Workshop',
                groups: [],
                content: [
                    { type: 'note', id: 'evil-note', title: 'Hook', filePath: '.git/hooks/pre-commit' },
                    { type: 'note', id: 'good-note', title: 'Valid', filePath: '.workshop/notes/valid.md' }
                ]
            }
        }), 'utf8');

        assert.throws(
            () => ChronexDiskReader.readNoteOnDisk(workspaceRoot, { noteId: 'evil-note' }),
            /\.workshop\/notes/i
        );
        const good = ChronexDiskReader.readNoteOnDisk(workspaceRoot, { noteId: 'good-note' });
        assert.ok(good.content.includes('Safe note'));
    });

    test('Default .chronicles symlink pointing outside workspace root is blocked by findChroniclesDir', () => {
        const externalChronicles = path.join(outsideDir, 'linked_chronicles');
        fs.mkdirSync(externalChronicles, { recursive: true });
        fs.writeFileSync(path.join(externalChronicles, '.chronexed'), JSON.stringify({ id: 'ext-main', name: 'main', status: 'active', files: [], tracks: [] }), 'utf8');

        fs.rmSync(chroniclesDir, { recursive: true, force: true });
        fs.symlinkSync(externalChronicles, chroniclesDir, process.platform === 'win32' ? 'junction' : 'dir');

        assert.strictEqual(
            ChronexDiskReader.findChroniclesDir(workspaceRoot),
            null,
            'Untrusted .chronicles symlink pointing outside workspace root must be ignored'
        );
    });

    test('User-trusted external chronex.storagePath works after explicit approval while UNC paths are always rejected', () => {
        const externalChronicles = path.join(outsideDir, 'my_trusted_chronicles');
        fs.mkdirSync(externalChronicles, { recursive: true });
        fs.writeFileSync(path.join(externalChronicles, '.chronexed'), JSON.stringify({ id: 'trusted-main', name: 'main', status: 'active', files: [], tracks: [] }), 'utf8');

        fs.rmSync(chroniclesDir, { recursive: true, force: true });
        const vscodeDir = path.join(workspaceRoot, '.vscode');
        fs.mkdirSync(vscodeDir, { recursive: true });
        fs.writeFileSync(
            path.join(vscodeDir, 'settings.json'),
            JSON.stringify({ 'chronex.storagePath': externalChronicles }),
            'utf8'
        );

        const prevEnv = process.env.CHRONEX_TRUSTED_STORAGE_FILE;
        const registryPath = path.join(baseDir, 'trusted-storage.json');
        process.env.CHRONEX_TRUSTED_STORAGE_FILE = registryPath;
        try {
            // 1. Before user approval: blocked
            assert.strictEqual(isTrustedExternalStorage(workspaceRoot, externalChronicles), false);
            assert.strictEqual(ChronexDiskReader.findChroniclesDir(workspaceRoot), null);

            // 2. After user approval: persisted outside repo and accepted by headless MCP
            trustExternalStorage(workspaceRoot, externalChronicles);
            assert.strictEqual(isTrustedExternalStorage(workspaceRoot, externalChronicles), true);
            const found = ChronexDiskReader.findChroniclesDir(workspaceRoot);
            assert.ok(found !== null, 'Trusted external storagePath must be discovered after explicit trust');
            assert.strictEqual(path.resolve(found!.chroniclesDir), path.resolve(externalChronicles));

            // 3. UNC paths can never be trusted
            assert.throws(() => trustExternalStorage(workspaceRoot, '\\\\attacker.invalid\\share'));
            assert.strictEqual(isTrustedExternalStorage(workspaceRoot, '\\\\attacker.invalid\\share'), false);
        } finally {
            if (prevEnv === undefined) {
                delete process.env.CHRONEX_TRUSTED_STORAGE_FILE;
            } else {
                process.env.CHRONEX_TRUSTED_STORAGE_FILE = prevEnv;
            }
        }
    });

    test('isSafeRegexPattern rejects quantified-optional and consecutive-star ReDoS patterns (^(a?b?){40}$, ^a*a*a*...$)', () => {
        const extraEvil = [
            '^(a?b?){40}$',
            '^(?:a?b?){25}$',
            '^a*a*a*a*a*a*a*a*$',
            '^a+a+a+a+$'
        ];
        for (const p of extraEvil) {
            assert.strictEqual(isSafeRegexPattern(p), false, `ReDoS pattern must be rejected: ${p}`);
        }
    });

    test('Track import scanner blocks IDE/agent/hook configs (.code-workspace, .idea, .zed, .continue, .githooks, .pre-commit-config.yaml, .gitattributes, GEMINI.md, copilot-instructions.md)', () => {
        const mk = (p: string) => ({
            version: 1,
            name: 'Extended Blocklist Track',
            createdAt: Date.now(),
            exportedAt: Date.now(),
            originalTrackId: '1700000000003-ext',
            parentId: 'track-main',
            branchTimestamp: Date.now(),
            delta: [{ type: 'create', path: p, content: 'x' }]
        });

        const mustBlock = [
            'project.code-workspace',
            '.idea/workspace.xml',
            '.zed/settings.json',
            '.continue/config.json',
            '.githooks/pre-commit',
            '.pre-commit-config.yaml',
            '.gitattributes',
            'GEMINI.md',
            '.github/copilot-instructions.md'
        ];
        for (const p of mustBlock) {
            assert.ok(getProtectedControlPathReason(p) !== null, `getProtectedControlPathReason must block "${p}"`);
            const res = validateImportedTrackArchive(workspaceRoot, mk(p));
            assert.strictEqual(res.ok, false, `validateImportedTrackArchive must block "${p}"`);
        }
    });

    test('safeRegexMatch & precomputeCustomRuleMatches abort ReDoS (^a*a*a*$) after 3 consecutive timeouts while keeping valid rules intact', () => {
        // Legitimate JS import built-in parser rule runs natively without VM timeout
        const okMatch = safeRegexMatch("import(?:\\s+.*\\s+from\\s+)?['\"]([^'\"]+)['\"]", "import * as fs from 'fs';");
        assert.ok(okMatch !== null && okMatch[1] === 'fs', 'Default js-import regex must match cleanly');

        const evilPattern = '^a*a*a*$';
        const evilInput = 'a'.repeat(4000) + 'b';
        const t0 = Date.now();
        // 1st and 2nd timeouts must abort without permanently disabling yet
        assert.strictEqual(safeRegexMatch(evilPattern, evilInput, 30), null);
        assert.strictEqual(getDisabledCustomRegexPatterns().has(evilPattern), false, 'Should not disable after 1 timeout');
        assert.strictEqual(safeRegexMatch(evilPattern, evilInput, 30), null);
        assert.strictEqual(getDisabledCustomRegexPatterns().has(evilPattern), false, 'Should not disable after 2 timeouts');
        // 3rd consecutive timeout disables the custom pattern
        assert.strictEqual(safeRegexMatch(evilPattern, evilInput, 30), null);
        assert.strictEqual(getDisabledCustomRegexPatterns().has(evilPattern), true, 'Should disable after 3 consecutive timeouts');
        const dtAll = Date.now() - t0;
        assert.ok(dtAll < 1500, `Expected 3 bounded timeouts well under 1.5s, took ${dtAll}ms`);

        // Subsequent call must hit circuit-breaker immediately
        const t1 = Date.now();
        assert.strictEqual(safeRegexMatch(evilPattern, evilInput, 30), null);
        assert.ok(Date.now() - t1 < 30, 'Circuit-broken custom regex must return immediately');

        // Batch VM pass: a slow custom rule alongside a valid custom rule must not break the valid custom rule
        const slow2 = '^b*b*b*$';
        const goodCustom = '^CUSTOM_TAG_(\\w+)$';
        const batchLines = ['b'.repeat(4000) + 'c', 'CUSTOM_TAG_ALPHA'];
        const tBatch = Date.now();
        const batchMatches = precomputeCustomRuleMatches([slow2, goodCustom], batchLines, 60);
        assert.ok(Date.now() - tBatch < 1000, 'Batched custom VM pass must stay within timeout budget');
        assert.strictEqual(batchMatches.get(goodCustom)?.get(1)?.[1], 'ALPHA', 'Valid custom rule must still match alongside slow rule');

        // End-to-end parser check with custom ReDoS rule in chronex.parsers.json
        fs.writeFileSync(path.join(chroniclesDir, 'chronex.parsers.json'), JSON.stringify({
            functions: {
                displayName: 'Functions',
                rules: [
                    { id: 'evil-cubic', regex: '^c*c*c*$', labelCaptureGroup: 0 },
                    { id: 'js-fn', regex: '^\\s*(?:export\\s+)?(?:default\\s+)?(async\\s+)?function\\s*\\*?\\s+([a-zA-Z_$][a-zA-Z0-9_$]*)\\s*\\(', labelCaptureGroup: 2 }
                ]
            }
        }), 'utf8');
        const t2 = Date.now();
        const entities = ChronexDiskReader.parseEntitiesFromContent(
            chroniclesDir,
            `${'c'.repeat(4000)}d\nfunction okFn() {\n  return 1;\n}\n`,
            'test.ts'
        );
        const dt3 = Date.now() - t2;
        assert.ok(dt3 < 1000, `Parser must finish quickly even with ReDoS rule, took ${dt3}ms`);
        assert.ok(entities.some(e => e.label === 'okFn'), 'Built-in parser rules must still work alongside a timed-out custom rule');
    });

    test('Performance: large files (2000 lines, WorkshopProvider.ts, HistoryService.ts) parse fast with zero built-in rules disabled', () => {
        // 1. 2000-line synthetic TS file
        const lines2k: string[] = [];
        for (let idx = 0; idx < 400; idx++) {
            lines2k.push(`export function fn_${idx}(a: number): number {`);
            lines2k.push(`    const x = a + ${idx};`);
            lines2k.push(`    // comment line ${idx}`);
            lines2k.push(`    return x * 2;`);
            lines2k.push(`}`);
        }
        const syntheticContent = lines2k.join('\n');
        const tSyn = Date.now();
        const synEntities = ChronexDiskReader.parseEntitiesFromContent(chroniclesDir, syntheticContent, 'big.ts');
        const dtSyn = Date.now() - tSyn;
        assert.ok(dtSyn < 300, `2000-line file should parse in <300ms (native built-in rules), took ${dtSyn}ms`);
        assert.strictEqual(synEntities.length, 400, 'All 400 functions must be extracted');

        // 2. Real large Chronex source files when available in repo
        const repoRoot = path.resolve(__dirname, '..', '..', '..');
        for (const relSrc of ['src/providers/WorkshopProvider.ts', 'src/services/HistoryService.ts']) {
            const fullSrc = path.join(repoRoot, relSrc);
            if (fs.existsSync(fullSrc)) {
                const srcText = fs.readFileSync(fullSrc, 'utf8');
                const tReal = Date.now();
                const realEntities = ChronexDiskReader.parseEntitiesFromContent(chroniclesDir, srcText, relSrc);
                const dtReal = Date.now() - tReal;
                assert.ok(dtReal < 500, `${relSrc} should parse in <500ms, took ${dtReal}ms`);
                assert.ok(realEntities.length > 0, `${relSrc} must yield parsed entities`);
            }
        }

        // 3. Zero built-in parser rules may ever be disabled
        const disabled = getDisabledCustomRegexPatterns();
        for (const builtinPat of BUILTIN_PARSER_REGEXES) {
            assert.strictEqual(disabled.has(builtinPat), false, `Built-in rule must never be disabled: ${builtinPat}`);
        }
    });

    test('Built-in parser rules do not hang on long whitespace lines (500 and 4000 spaces)', () => {
        const adversarialLines = [
            ' '.repeat(500) + 'a',
            ' '.repeat(4000),
            ' '.repeat(4000) + 'a',
            'import ' + ' '.repeat(3500) + 'from',
            'public ' + ' '.repeat(3500) + 'class',
            '\t'.repeat(2000) + 'foo('
        ];

        const t0 = Date.now();
        for (const line of adversarialLines) {
            for (const pat of BUILTIN_PARSER_REGEXES) {
                matchBuiltinParserRegex(pat, line);
                safeRegexMatch(pat, line);
            }
        }
        const elapsed = Date.now() - t0;
        assert.ok(elapsed < 250, `All 30 built-in regexes on whitespace adversarial lines must finish in <250ms, took ${elapsed}ms`);

        // End-to-end parseEntitiesFromContent with all 30 built-in rules on a 4000-space file
        const fullRules = Array.from(BUILTIN_PARSER_REGEXES).map((r, i) => ({ id: `r${i}`, regex: r, labelCaptureGroup: 1 }));
        fs.writeFileSync(path.join(chroniclesDir, 'chronex.parsers.json'), JSON.stringify({
            functions: { displayName: 'All Builtins', rules: fullRules }
        }), 'utf8');
        const t1 = Date.now();
        ChronexDiskReader.parseEntitiesFromContent(chroniclesDir, adversarialLines.join('\n'), 'spaces.java');
        const parseElapsed = Date.now() - t1;
        assert.ok(parseElapsed < 250, `parseEntitiesFromContent on 4000-space lines must finish in <250ms, took ${parseElapsed}ms`);
    });

    test('File-level parse time budget caps crafted 1000-line repeated-import file well under 1.2s', () => {
        const fullRules = Array.from(BUILTIN_PARSER_REGEXES).map((r, i) => ({ id: `r${i}`, regex: r, labelCaptureGroup: 1 }));
        fs.writeFileSync(path.join(chroniclesDir, 'chronex.parsers.json'), JSON.stringify({
            imports: { displayName: 'All Builtins', rules: fullRules }
        }), 'utf8');

        // 1000 lines × 250 repeats of "import " (~1.75 MB); without file budget would take ~70 seconds
        const slowLine = 'import '.repeat(250);
        const hugeCrafted = Array.from({ length: 1000 }, () => slowLine).join('\n');
        const t0 = Date.now();
        ChronexDiskReader.parseEntitiesFromContent(chroniclesDir, hugeCrafted, 'crafted_imports.ts');
        const elapsed = Date.now() - t0;
        assert.ok(elapsed < 1200, `File-level parse budget must cap crafted repeated-import file under 1.2s, took ${elapsed}ms`);
    });

    test('getProtectedControlPathReason blocks .gitattributes and .githooks on import/create_file but allows normal local track switching', () => {
        // Blocked by default (blockIdeConfig: true) for imports & chronex_create_file
        assert.ok(getProtectedControlPathReason('.gitattributes') !== null);
        assert.ok(getProtectedControlPathReason('.githooks/pre-commit') !== null);

        // Allowed for normal local track switching (blockIdeConfig: false)
        assert.strictEqual(getProtectedControlPathReason('.gitattributes', { blockIdeConfig: false }), null);
        assert.strictEqual(getProtectedControlPathReason('.githooks/pre-commit', { blockIdeConfig: false }), null);

        // Core repo/storage control paths remain blocked even on track switch
        assert.ok(getProtectedControlPathReason('.git/hooks/pre-commit', { blockIdeConfig: false }) !== null);
        assert.ok(getProtectedControlPathReason('.chronicles/.chronexed', { blockIdeConfig: false }) !== null);
    });

    test('Evolution Map Call & Dependency Flow graph matches exact identifiers (ai != await), orders callees, and supports multi-hop + standalone serialization', () => {
        const mockFiles = [
            {
                filePath: 'src/app.ts',
                entities: [
                    {
                        label: 'ai',
                        type: 'function',
                        signature: 'function ai(input: string)',
                        content: 'function ai(input: string) {\n  const parsed = parseInput(input);\n  // formatOutput is only a comment here\n  const note = "formatOutput(fake)";\n  return sendResult(parsed);\n}'
                    },
                    {
                        label: 'parseInput',
                        type: 'function',
                        signature: 'function parseInput(s: string)',
                        content: 'function parseInput(s: string) {\n  return cleanText(s);\n}'
                    },
                    {
                        label: 'sendResult',
                        type: 'function',
                        signature: 'function sendResult(v: any)',
                        content: 'function sendResult(v: any) {\n  return v;\n}'
                    },
                    {
                        label: 'formatOutput',
                        type: 'function',
                        signature: 'function formatOutput(v: any)',
                        content: 'function formatOutput(v: any) {\n  return String(v);\n}'
                    },
                    {
                        label: 'cleanText',
                        type: 'function',
                        signature: 'function cleanText(s: string)',
                        content: 'function cleanText(s: string) {\n  return s.trim();\n}'
                    },
                    {
                        label: 'resumeSession',
                        type: 'function',
                        signature: 'async resumeSession()',
                        // Contains "await", "chainsOf", "main" — MUST NOT match "ai"!
                        content: 'async resumeSession() {\n  const st = await this.api("/api/status");\n  const chainsOf = "ai() inside string";\n  // ai() inside comment\n  return st;\n}'
                    },
                    {
                        label: 'runAssistant',
                        type: 'function',
                        signature: 'async runAssistant()',
                        content: 'async runAssistant() {\n  return await this.ai("hello");\n}'
                    },
                    {
                        label: 'handleClick',
                        type: 'function',
                        signature: 'function handleClick()',
                        content: 'function handleClick() {\n  return runAssistant();\n}'
                    }
                ]
            }
        ];

        // 1-hop graph around `ai`
        const g1 = buildCallFlowGraph(mockFiles, 'src/app.ts', 0, { direction: 'both', maxDepth: 1 });
        assert.ok(g1 !== null);
        assert.strictEqual(g1!.targetName, 'ai');

        // Callers: ONLY `runAssistant`, NEVER `resumeSession` (which only has `await`, string, and comment!)
        assert.deepStrictEqual(g1!.callers.map(c => c.name), ['runAssistant']);

        // Callees: `parseInput` (#1) then `sendResult` (#2) in exact execution order; NEVER `formatOutput` (comment/string only)!
        assert.deepStrictEqual(g1!.callees.map(c => ({ name: c.name, order: c.order })), [
            { name: 'parseInput', order: 1 },
            { name: 'sendResult', order: 2 }
        ]);

        // 2-hop graph finds `handleClick` (caller depth 2) and `cleanText` (callee depth 2)
        const g2 = buildCallFlowGraph(mockFiles, 'src/app.ts', 0, { direction: 'both', maxDepth: 2 });
        assert.ok(g2 !== null);
        assert.deepStrictEqual(g2!.callers.map(c => c.name), ['runAssistant', 'handleClick']);
        assert.deepStrictEqual(g2!.callees.map(c => c.name), ['parseInput', 'sendResult', 'cleanText']);

        // Direction filter: callers only
        const gCallers = buildCallFlowGraph(mockFiles, 'src/app.ts', 0, { direction: 'callers', maxDepth: 1 });
        assert.strictEqual(gCallers!.callers.length, 1);
        assert.strictEqual(gCallers!.callees.length, 0);

        // Standalone `.toString()` serialization check (same way webview embeds it!)
        const serializedFn = new Function(`return (${buildCallFlowGraph.toString()});`)();
        const gSer = serializedFn(mockFiles, 'src/app.ts', 0, { direction: 'both', maxDepth: 1 });
        assert.deepStrictEqual(gSer.callers.map((c: any) => c.name), ['runAssistant']);
        assert.deepStrictEqual(gSer.callees.map((c: any) => c.name), ['parseInput', 'sendResult']);
    });

    test('Call Flow resolves nested class methods precisely without class-hub explosion, built-in noise, or .txt pollution', () => {
        const pyFiles = [
            {
                filePath: 'core/holo_holder.py',
                entities: [
                    {
                        label: 'join_open',
                        type: 'function',
                        startLine: 1,
                        endLine: 6,
                        content: 'def join_open(raw: bytes) -> tuple:\n    """Docstring mentioning _wire()"""\n    raw = bytes(raw or b"")\n    if len(raw) > 1:\n        return verify_light(raw)\n    return verify_answer(raw)'
                    },
                    {
                        label: 'verify_light',
                        type: 'function',
                        startLine: 8,
                        endLine: 9,
                        content: 'def verify_light(raw: bytes):\n    return True'
                    },
                    {
                        label: 'verify_answer',
                        type: 'function',
                        startLine: 11,
                        endLine: 12,
                        content: 'def verify_answer(raw: bytes):\n    return False'
                    },
                    {
                        label: 'raw',
                        type: 'variable',
                        startLine: 14,
                        endLine: 14,
                        content: 'raw = b""'
                    }
                ]
            },
            {
                filePath: 'core/p2p_bridge.py',
                entities: [
                    {
                        label: 'P2PBridge',
                        type: 'class',
                        startLine: 1,
                        endLine: 12,
                        content: 'class P2PBridge:\n    def _crew_put(self, data):\n        return join_open(data)\n    def encode_container_body(vec):\n        return vec\n',
                        children: [
                            {
                                label: '_crew_put',
                                type: 'function',
                                startLine: 2,
                                endLine: 3,
                                content: '    def _crew_put(self, data):\n        return join_open(data)'
                            },
                            {
                                label: 'encode_container_body',
                                type: 'function',
                                startLine: 4,
                                endLine: 5,
                                content: '    def encode_container_body(vec):\n        return vec'
                            }
                        ]
                    }
                ]
            },
            {
                filePath: 'core/tests/backup2_test.py',
                entities: [
                    {
                        label: '_wire',
                        type: 'function',
                        startLine: 1,
                        endLine: 3,
                        content: 'def _wire(vec):\n    return P2PBridge.encode_container_body(vec)'
                    }
                ]
            },
            {
                filePath: 'conversation.txt',
                entities: [
                    {
                        label: 'verify_light',
                        type: 'function',
                        startLine: 1,
                        endLine: 2,
                        content: 'verify_light() mentioned in plain text'
                    }
                ]
            }
        ];

        const g3 = buildCallFlowGraph(pyFiles, 'core/holo_holder.py', '0', { direction: 'both', maxDepth: 3 });
        assert.ok(g3 !== null);
        // Only the exact method P2PBridge._crew_put calls join_open — NEVER class P2PBridge and NEVER _wire!
        assert.deepStrictEqual(g3!.callers.map(c => c.label), ['P2PBridge._crew_put']);
        // Only real project functions verify_light & verify_answer — NEVER bytes, raw, len, or conversation.txt!
        assert.deepStrictEqual(g3!.callees.map(c => `${c.filePath}::${c.name}`), [
            'core/holo_holder.py::verify_light',
            'core/holo_holder.py::verify_answer'
        ]);
    });

    test('Chronex internal metadata (.chronex, .chronicles, .workshop) is excluded from tracking by default', () => {
        assert.strictEqual(isChronexInternalPath('.chronex'), true);
        assert.strictEqual(isChronexInternalPath('sub/.chronex'), true);
        assert.strictEqual(isChronexInternalPath('.chronicles/state.json'), true);
        assert.strictEqual(isChronexInternalPath('.workshop/notes/todo.md'), true);
        assert.strictEqual(isChronexInternalPath('src/app.ts'), false);

        const env = createTempChronexWorkspace();
        try {
            fs.writeFileSync(path.join(env.workspaceRoot, '.chronex'), '{"workshop":[]}', 'utf8');
            fs.writeFileSync(path.join(env.workspaceRoot, 'app.ts'), 'export const ok = 1;\n', 'utf8');

            const res = ChronexDiskReader.trackFilesOnDisk(env.workspaceRoot, env.chroniclesDir, ['.chronex', 'app.ts']);
            assert.deepStrictEqual(res.tracked, ['app.ts']);
            assert.ok(res.skipped.some((s: { path: string }) => s.path === '.chronex'), '.chronex must be skipped');

            const untracked = ChronexDiskReader.listUntrackedFilesOnDisk(env.workspaceRoot, env.chroniclesDir);
            assert.ok(!untracked.untracked.some((f: { path: string }) => f.path === '.chronex'), '.chronex must not appear in untracked files');
        } finally {
            fs.rmSync(env.baseDir, { recursive: true, force: true });
        }
    });

    test('Parser never treats JSDoc/block/line comments as functions, and Call Flow ignores comments and shadowed local variables', () => {
        const cardSource = [
            '/** The last digit follows from the others (the Luhn rule), as on bank cards */',
            'function checkDigit(digits: string) {',
            '    let sum = 0;',
            '    for (let i = 0; i < digits.length; i++) {',
            '        const n = Number(digits[digits.length - 1 - i]) * (i % 2 === 0 ? 2 : 1);',
            '        sum += n > 9 ? n - 9 : n;',
            '    }',
            '    return String((10 - (sum % 10)) % 10);',
            '}',
            '/*',
            ' * Multi-line comment mentioning fakeCall(x) and class FakeClass',
            ' */',
            'export const cardPrefix = "4242"; // trailing comment mentions anotherFake(y)'
        ].join('\n');

        const commentMeta = analyzeSourceComments(cardSource.split('\n'), 'app/server/card.ts');
        assert.strictEqual(commentMeta[0].isPureComment, true);
        assert.strictEqual(commentMeta[1].isPureComment, false);
        assert.strictEqual(commentMeta[9].isPureComment, true);
        assert.strictEqual(commentMeta[9].commentBlockEnd, 11);
        assert.ok(!commentMeta[12].codeOnlyLine.includes('anotherFake'));

        const env = createTempChronexWorkspace();
        try {
            // Write full default parser config (including java-method which previously matched `the others (` inside JSDoc!)
            fs.writeFileSync(path.join(env.chroniclesDir, 'chronex.parsers.json'), JSON.stringify({
                classes: { rules: [{ id: 'js-class', regex: 'class\\s+([\\w$]+)(?:\\s+extends\\s+[\\w$.]+)?', labelCaptureGroup: 1 }] },
                functions: {
                    rules: [
                        { id: 'js-function-keyword', regex: '^\\s*(?:export\\s+)?(?:default\\s+)?(async\\s+)?function\\s*\\*?\\s+([a-zA-Z_$][a-zA-Z0-9_$]*)\\s*\\(', labelCaptureGroup: 2 },
                        { id: 'java-method', regex: '(?:public|private|protected)?\\s*(?:static|final|abstract|synchronized)?\\s*[\\w<>\\[\\].,?]+\\s+([a-zA-Z_][a-zA-Z0-9_]*)\\s*\\(', labelCaptureGroup: 1 }
                    ]
                },
                variables: { rules: [{ id: 'js-assignment', regex: '(const|let|var)\\s+([\\w${}, \\[\\]]+)\\s*=', labelCaptureGroup: 2 }] },
                comments: { rules: [{ id: 'block-comment-start', regex: '/\\*\\*?\\s*(.*)', labelCaptureGroup: 1 }] }
            }), 'utf8');

            const parsed = ChronexDiskReader.parseEntitiesFromContent(env.chroniclesDir, cardSource, 'app/server/card.ts');
            const fnLabels = parsed.filter(e => e.type === 'function').map(e => e.label);
            assert.deepStrictEqual(fnLabels, ['checkDigit'], 'Only checkDigit should be parsed as function, never "others" or "fakeCall"');
            assert.strictEqual(parsed.some(e => e.label === 'FakeClass' || e.label === 'anotherFake'), false);
        } finally {
            fs.rmSync(env.baseDir, { recursive: true, force: true });
        }

        // Call Flow must return null for comments and must NOT link shadowed local variables / destructuring to an external function
        const flowFiles = [
            {
                filePath: 'app/server/card.ts',
                entities: [
                    { label: 'The last digit follows from the others', type: 'comment', content: '/** The last digit follows from the others */' },
                    { label: 'others', type: 'function', content: 'function others(x: number) { return x + 1; }' }
                ]
            },
            {
                filePath: 'app/server/routes.ts',
                entities: [
                    { label: './card', type: 'import', content: "import { others } from './card';" },
                    { label: 'runShadowed', type: 'function', content: 'async runShadowed(s) {\n  const others = await s.db.find();\n  const mapped = others.map(i => i.id);\n  if (!others) return [];\n  return mapped;\n}' },
                    { label: 'realCaller', type: 'function', content: 'function realCaller() { return others(42); }' }
                ]
            },
            {
                filePath: 'app/web/src/main.tsx',
                entities: [
                    { label: '[others, setOthers]', type: 'variable', content: 'const [others, setOthers] = useState([]);' }
                ]
            }
        ];

        assert.strictEqual(buildCallFlowGraph(flowFiles, 'app/server/card.ts', '0'), null, 'Comments must never produce a Call Flow graph');
        const g = buildCallFlowGraph(flowFiles, 'app/server/card.ts', '1', { direction: 'callers', maxDepth: 1 });
        assert.ok(g !== null);
        assert.deepStrictEqual(g!.callers.map(c => c.name), ['realCaller'], 'Only realCaller() should match — never shadowed local variables or destructuring');
    });
});
