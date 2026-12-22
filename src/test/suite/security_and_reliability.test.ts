import * as assert from 'assert';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ChronexDiskReader } from '../../mcp/disk-reader';
import { resolveSafeWorkspacePath, writeFileAtomic } from '../../utils';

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
});
