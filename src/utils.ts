// src/utils.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as micromatch from 'micromatch';

export const MAX_TRACKED_FILE_BYTES = 5 * 1024 * 1024;

export const BINARY_EXTENSIONS = new Set([
    '.png', '.jpg', '.jpeg', '.gif', '.ico', '.bin', '.exe', '.dll', '.so', '.dylib',
    '.zip', '.tar', '.gz', '.7z', '.rar', '.pdf', '.woff', '.woff2', '.ttf', '.eot',
    '.mp3', '.mp4', '.avi', '.mov', '.dat', '.dict', '.pyc', '.class', '.wasm', '.pak'
]);

export function normalizePath(p: string): string {
    return p.replace(/\\/g, '/');
}

// Matches a workspace-relative path against exclusion globs.
// dot: true is required: without it a globstar does not cross folders or files whose names start with a dot,
// so `**/node_modules/**` misses `node_modules/.cache/...` and `**/build/**` misses `build/.htaccess`.
export function matchesExclude(relativePath: string, patterns: string[]): boolean {
    if (!patterns || patterns.length === 0) {
        return false;
    }
    return micromatch.isMatch(normalizePath(relativePath), patterns, { dot: true });
}

/**
 * Resolves `targetPath` relative to `workspaceRoot` and guarantees the resolved path
 * stays inside `workspaceRoot` both lexically AND after resolving symlinks (`fs.realpathSync`).
 * Returns `null` if the path escapes `workspaceRoot` or is a dangling/escaping symlink.
 */
export function resolveSafeWorkspacePath(
    workspaceRoot: string,
    targetPath: string
): { absPath: string; relPath: string } | null {
    if (!workspaceRoot || !targetPath || typeof targetPath !== 'string') {
        return null;
    }

    const resolvedRoot = path.resolve(workspaceRoot);
    const absPath = path.isAbsolute(targetPath)
        ? path.resolve(targetPath)
        : path.resolve(resolvedRoot, targetPath);

    // 1. Lexical containment check
    const lexRel = path.relative(resolvedRoot, absPath);
    if (lexRel.startsWith('..') || path.isAbsolute(lexRel)) {
        return null;
    }

    // 2. Realpath (symlink) containment check
    let realRoot: string;
    try {
        realRoot = fs.realpathSync(resolvedRoot);
    } catch {
        realRoot = resolvedRoot;
    }

    // If the target itself is a symlink (even a dangling one), resolve or reject it
    try {
        const lstat = fs.lstatSync(absPath);
        if (lstat.isSymbolicLink()) {
            const realTarget = fs.realpathSync(absPath);
            const realRel = path.relative(realRoot, realTarget);
            if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
                return null;
            }
            return { absPath, relPath: normalizePath(lexRel) };
        }
    } catch (err: any) {
        // ENOENT means the target does not exist yet (e.g. createFileOnDisk) — walk up to nearest existing ancestor below
        if (err && err.code !== 'ENOENT') {
            return null;
        }
    }

    // Walk up to the nearest existing ancestor to catch symlinked parent directories
    let curr = absPath;
    const tailSegments: string[] = [];
    while (!fs.existsSync(curr)) {
        const parent = path.dirname(curr);
        if (parent === curr) {
            break;
        }
        tailSegments.unshift(path.basename(curr));
        curr = parent;
    }

    try {
        const realAncestor = fs.realpathSync(curr);
        const realTarget = tailSegments.length > 0
            ? path.join(realAncestor, ...tailSegments)
            : realAncestor;
        const realRel = path.relative(realRoot, realTarget);
        if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
            return null;
        }
    } catch {
        return null;
    }

    return { absPath, relPath: normalizePath(lexRel) };
}

/**
 * Atomically writes `data` to `filePath` by writing to a unique temp file in the same
 * directory and renaming it into place (`fs.renameSync`), preventing partial/corrupted JSON
 * files on crash or power loss.
 */
export function writeFileAtomic(filePath: string, data: string, encoding: BufferEncoding = 'utf8'): void {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    try {
        fs.writeFileSync(tmpPath, data, { encoding });
        fs.renameSync(tmpPath, filePath);
    } catch (err) {
        try {
            if (fs.existsSync(tmpPath)) {
                fs.unlinkSync(tmpPath);
            }
        } catch {
            // ignore cleanup error
        }
        throw err;
    }
}

/**
 * Reads a file from disk and validates that it is a regular non-binary file within `maxBytes`.
 */
export function readTrackableFile(
    absPath: string,
    maxBytes: number = MAX_TRACKED_FILE_BYTES
): { ok: true; buffer: Buffer } | { ok: false; reason: string } {
    if (!fs.existsSync(absPath)) {
        return { ok: false, reason: 'File does not exist on disk.' };
    }

    let stat: fs.Stats;
    try {
        stat = fs.statSync(absPath);
    } catch (err: any) {
        return { ok: false, reason: err?.message || 'Cannot stat file.' };
    }

    if (stat.isDirectory()) {
        return { ok: false, reason: 'Path is a directory, not a file.' };
    }

    if (!stat.isFile()) {
        return { ok: false, reason: 'Target path is not a regular file.' };
    }

    if (stat.size > maxBytes) {
        return { ok: false, reason: 'File exceeds 5MB size limit.' };
    }

    const ext = path.extname(absPath).toLowerCase();
    if (BINARY_EXTENSIONS.has(ext)) {
        return { ok: false, reason: `Binary extension (${ext}) is excluded.` };
    }

    const buffer = fs.readFileSync(absPath);
    const checkLen = Math.min(buffer.length, 8000);
    for (let b = 0; b < checkLen; b++) {
        if (buffer[b] === 0) {
            return { ok: false, reason: 'File contains binary data.' };
        }
    }

    return { ok: true, buffer };
}

/**
 * Ensures that joining `segments` under `baseDir` stays strictly inside `baseDir`
 * (blocking `..` and absolute path segments). Returns the resolved path or `null`.
 */
export function resolveSafeSubpath(baseDir: string, ...segments: string[]): string | null {
    if (!baseDir) {
        return null;
    }
    const resolvedBase = path.resolve(baseDir);
    const candidate = path.resolve(resolvedBase, ...segments);
    const rel = path.relative(resolvedBase, candidate);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        return null;
    }
    return candidate;
}

/**
 * Rejects regex patterns that are excessively long or contain common catastrophic
 * backtracking (ReDoS) constructs such as nested quantifiers `(a+)+`, `(a*)*`, `(\w+)+`.
 */
export function isSafeRegexPattern(pattern: string, maxLength: number = 500): boolean {
    if (typeof pattern !== 'string' || pattern.length === 0 || pattern.length > maxLength) {
        return false;
    }
    // Detect nested quantifiers like (...+)+, (...*)+, (...+)*, (...+){2,}
    if (/\([^)]*[+*][^)]*\)\s*[+*{]/.test(pattern)) {
        return false;
    }
    // Detect repeated quantifiers like ++, **, *+, +*
    if (/[+*]\s*[+*]/.test(pattern)) {
        return false;
    }
    return true;
}

const activeProcessLocks = new Set<string>();
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));

/**
 * Acquires an inter-process advisory lock file (`.lock`) inside `chroniclesDir`
 * before running `fn()`, preventing concurrent writers (e.g. two VS Code windows
 * or headless MCP + VS Code) from clobbering `.chronexed` or daily logs.
 * Re-entrant within the same process and automatically breaks stale locks (>15s).
 */
export function withChroniclesLock<T>(
    chroniclesDir: string,
    fn: () => T,
    timeoutMs: number = 3000,
    staleMs: number = 15000
): T {
    const resolvedDir = path.resolve(chroniclesDir);
    if (activeProcessLocks.has(resolvedDir)) {
        return fn();
    }

    if (!fs.existsSync(resolvedDir)) {
        fs.mkdirSync(resolvedDir, { recursive: true });
    }

    const lockPath = path.join(resolvedDir, '.lock');
    const deadline = Date.now() + timeoutMs;
    let acquired = false;

    while (!acquired) {
        try {
            const fd = fs.openSync(lockPath, 'wx');
            try {
                fs.writeSync(fd, `${process.pid}:${Date.now()}`);
            } finally {
                fs.closeSync(fd);
            }
            acquired = true;
        } catch (err: any) {
            if (err && err.code === 'EEXIST') {
                try {
                    const st = fs.statSync(lockPath);
                    if (Date.now() - st.mtimeMs > staleMs) {
                        fs.unlinkSync(lockPath);
                        continue;
                    }
                } catch {
                    // lock disappeared between openSync and statSync — retry
                    continue;
                }

                if (Date.now() >= deadline) {
                    throw new Error(`Timed out waiting for Chronex storage lock (${lockPath}). Another process may be writing.`);
                }
                Atomics.wait(sleepBuffer, 0, 0, 25);
            } else {
                throw err;
            }
        }
    }

    activeProcessLocks.add(resolvedDir);
    try {
        return fn();
    } finally {
        activeProcessLocks.delete(resolvedDir);
        try {
            if (fs.existsSync(lockPath)) {
                fs.unlinkSync(lockPath);
            }
        } catch {
            // ignore cleanup error
        }
    }
}


