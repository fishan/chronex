// src/utils.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vm from 'vm';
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
// Compiled matchers are kept for the last used pattern list: compiling ~50 globs per checked path is about 10x slower.
let compiledExclude: { key: string; matchers: Array<(p: string) => boolean> } | null = null;

export function matchesExclude(relativePath: string, patterns: string[]): boolean {
    if (!patterns || patterns.length === 0) {
        return false;
    }
    const key = patterns.join('\n');
    if (compiledExclude?.key !== key) {
        compiledExclude = { key, matchers: patterns.map(p => micromatch.matcher(p, { dot: true })) };
    }
    const normalized = normalizePath(relativePath);
    return compiledExclude.matchers.some(matches => matches(normalized));
}

/**
 * Detects Windows UNC / SMB / network share paths (`\\server\share`, `//server/share`, `\\?\UNC\...`)
 * so we never trigger OS network lookups (preventing SMB NTLM hash leaks).
 */
export function isUncOrNetworkPath(p: string): boolean {
    if (typeof p !== 'string') { return false; }
    const trimmed = p.trim();
    return /^(\\\\|\/\/)/.test(trimmed);
}

/**
 * Resolves `targetPath` relative to `workspaceRoot` and guarantees the resolved path
 * stays inside `workspaceRoot` both lexically AND after resolving symlinks (`fs.realpathSync`).
 * Returns `{ absPath, relPath, realRelPath }` (where `realRelPath` is the symlink-resolved
 * workspace-relative path, catching internal symlinks like `lnk -> .git`), or `null` if the
 * path escapes `workspaceRoot`, is a UNC network path, or is a dangling/escaping symlink.
 */
export function resolveSafeWorkspacePath(
    workspaceRoot: string,
    targetPath: string
): { absPath: string; relPath: string; realRelPath: string } | null {
    if (!workspaceRoot || !targetPath || typeof targetPath !== 'string' || targetPath.includes('\0')) {
        return null;
    }
    if (isUncOrNetworkPath(targetPath) || isUncOrNetworkPath(workspaceRoot)) {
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
            return { absPath, relPath: normalizePath(lexRel), realRelPath: normalizePath(realRel) };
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
        // Catch dangling symlinks along non-existent tail
        try {
            const lst = fs.lstatSync(curr);
            if (lst.isSymbolicLink()) {
                return null;
            }
        } catch (err: any) {
            if (err && err.code !== 'ENOENT') {
                return null;
            }
        }
        const parent = path.dirname(curr);
        if (parent === curr) {
            break;
        }
        tailSegments.unshift(path.basename(curr));
        curr = parent;
    }

    let resolvedRealRel: string;
    try {
        const realAncestor = fs.realpathSync(curr);
        const realTarget = tailSegments.length > 0
            ? path.join(realAncestor, ...tailSegments)
            : realAncestor;
        const realRel = path.relative(realRoot, realTarget);
        if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
            return null;
        }
        resolvedRealRel = normalizePath(realRel);
    } catch {
        return null;
    }

    return { absPath, relPath: normalizePath(lexRel), realRelPath: resolvedRealRel };
}

export interface IDeletedFileLocation {
    /** Workspace-relative folder the file was in ('' = project root). */
    folderRelPath: string;
    folderExists: boolean;
    /** The folder itself or, if it is gone, its nearest parent that still exists. */
    nearestFolderAbsPath: string;
    nearestFolderRelPath: string;
}

/**
 * Finds the folder a deleted file used to be in. Returns `null` if the path recorded
 * in history points outside the workspace.
 */
export function resolveDeletedFileLocation(workspaceRoot: string, relativePath: string): IDeletedFileLocation | null {
    const safe = resolveSafeWorkspacePath(workspaceRoot, relativePath);
    if (!safe || !safe.relPath) {
        return null;
    }
    const isDirectory = (p: string): boolean => {
        try { return fs.statSync(p).isDirectory(); } catch { return false; }
    };
    const root = path.resolve(workspaceRoot);
    const folder = path.dirname(safe.absPath);
    let nearest = folder;
    while (nearest !== root && !isDirectory(nearest)) {
        nearest = path.dirname(nearest);
    }
    return {
        folderRelPath: normalizePath(path.relative(root, folder)),
        folderExists: nearest === folder,
        nearestFolderAbsPath: nearest,
        nearestFolderRelPath: normalizePath(path.relative(root, nearest))
    };
}

/**
 * Restricts Workshop Markdown note paths strictly to `.md` files inside
 * `.workshop/notes/` (or legacy `.chronicles/notes/`), resolving symlinks so a
 * crafted `.chronex` note entry can never read, overwrite, or trash `.git/hooks/*`
 * or arbitrary workspace files.
 */
export function resolveSafeWorkshopNotePath(
    workspaceRoot: string,
    noteFilePath: string
): { absPath: string; relPath: string } | null {
    const safe = resolveSafeWorkspacePath(workspaceRoot, noteFilePath);
    if (!safe || !safe.realRelPath) {
        return null;
    }
    const checkRel = safe.realRelPath.toLowerCase();
    if (!checkRel.endsWith('.md')) {
        return null;
    }

    const workshopNotesDir = resolveSafeSubpath(workspaceRoot, '.workshop', 'notes');
    if (workshopNotesDir) {
        const relFromWorkshop = path.relative(workshopNotesDir, safe.absPath);
        if (relFromWorkshop && !relFromWorkshop.startsWith('..') && !path.isAbsolute(relFromWorkshop)) {
            const verified = resolveSafeSubpath(workshopNotesDir, relFromWorkshop);
            if (verified) {
                return { absPath: verified, relPath: safe.realRelPath };
            }
        }
    }

    const legacyNotesDir = resolveSafeSubpath(workspaceRoot, '.chronicles', 'notes');
    if (legacyNotesDir) {
        const relFromLegacy = path.relative(legacyNotesDir, safe.absPath);
        if (relFromLegacy && !relFromLegacy.startsWith('..') && !path.isAbsolute(relFromLegacy)) {
            const verified = resolveSafeSubpath(legacyNotesDir, relFromLegacy);
            if (verified) {
                return { absPath: verified, relPath: safe.realRelPath };
            }
        }
    }

    return null;
}

function normalizeRegistryKey(p: string): string {
    const resolved = path.resolve(p);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Returns the path to the user-local trusted external storage registry file
 * (stored outside any Git repository in the user's home directory).
 */
export function getTrustedStorageRegistryPath(): string {
    const override = process.env.CHRONEX_TRUSTED_STORAGE_FILE;
    if (override && override.trim()) {
        return path.resolve(override.trim());
    }
    return path.join(os.homedir(), '.chronex-trusted-storage.json');
}

/**
 * Checks whether the user has explicitly trusted `storagePath` as an external
 * Chronex storage directory for `workspaceRoot` in `~/.chronex-trusted-storage.json`.
 */
export function isTrustedExternalStorage(workspaceRoot: string, storagePath: string): boolean {
    if (!workspaceRoot || !storagePath || isUncOrNetworkPath(storagePath)) {
        return false;
    }
    const regPath = getTrustedStorageRegistryPath();
    if (!fs.existsSync(regPath)) {
        return false;
    }
    try {
        const parsed = JSON.parse(fs.readFileSync(regPath, 'utf8'));
        const workspaces = parsed && typeof parsed.workspaces === 'object' ? parsed.workspaces : null;
        if (!workspaces) {
            return false;
        }
        const wsKey = normalizeRegistryKey(workspaceRoot);
        const targetKey = normalizeRegistryKey(storagePath);
        const allowed = workspaces[wsKey];
        if (Array.isArray(allowed)) {
            return allowed.some((entry: unknown) => typeof entry === 'string' && normalizeRegistryKey(entry) === targetKey);
        }
        if (typeof allowed === 'string') {
            return normalizeRegistryKey(allowed) === targetKey;
        }
        return false;
    } catch {
        return false;
    }
}

/**
 * Persists user approval for an external Chronex storage directory in
 * `~/.chronex-trusted-storage.json` so both VS Code and headless MCP trust it.
 */
export function trustExternalStorage(workspaceRoot: string, storagePath: string): void {
    if (!workspaceRoot || !storagePath || isUncOrNetworkPath(storagePath)) {
        throw new Error('Cannot trust an empty or UNC/network storage path.');
    }
    const regPath = getTrustedStorageRegistryPath();
    let data: { version: number; workspaces: Record<string, string[]> } = { version: 1, workspaces: {} };
    if (fs.existsSync(regPath)) {
        try {
            const parsed = JSON.parse(fs.readFileSync(regPath, 'utf8'));
            if (parsed && typeof parsed.workspaces === 'object' && parsed.workspaces !== null) {
                data = { version: 1, workspaces: { ...parsed.workspaces } };
            }
        } catch {
            // Start fresh on unreadable registry
        }
    }
    const wsKey = normalizeRegistryKey(workspaceRoot);
    const resolvedStorage = path.resolve(storagePath);
    const targetKey = normalizeRegistryKey(resolvedStorage);
    const existing = Array.isArray(data.workspaces[wsKey]) ? data.workspaces[wsKey] : [];
    if (!existing.some(e => typeof e === 'string' && normalizeRegistryKey(e) === targetKey)) {
        existing.push(resolvedStorage);
    }
    data.workspaces[wsKey] = existing;
    writeFileAtomic(regPath, JSON.stringify(data, null, 2), 'utf8');
    if (process.platform !== 'win32') {
        try { fs.chmodSync(regPath, 0o600); } catch { /* ignore */ }
    }
}

/**
 * Atomically writes `data` to `filePath` by writing to a unique temp file in the same
 * directory, flushing it to disk via `fs.fsyncSync`, and renaming it into place (`fs.renameSync`),
 * preventing partial or corrupted files on crash or power loss.
 */
export function writeFileAtomic(filePath: string, data: string, encoding: BufferEncoding = 'utf8'): void {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    let fd: number | null = null;
    try {
        fd = fs.openSync(tmpPath, 'wx');
        fs.writeFileSync(fd, data, { encoding });
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        fd = null;
        fs.renameSync(tmpPath, filePath);
        // Best-effort directory metadata fsync on POSIX systems (Windows throws EPERM/EISDIR)
        if (process.platform !== 'win32') {
            try {
                const dirFd = fs.openSync(dir, 'r');
                try {
                    fs.fsyncSync(dirFd);
                } finally {
                    fs.closeSync(dirFd);
                }
            } catch {
                // ignore unsupported directory fsync
            }
        }
    } catch (err) {
        if (fd !== null) {
            try { fs.closeSync(fd); } catch { /* ignore */ }
        }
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
 * Resolves a path strictly inside `baseDir` and guarantees containment both lexically
 * AND after resolving symlinks (`fs.lstatSync` / `fs.realpathSync`) across every
 * existing path component. Rejects `..`, absolute escapes, dangling symlinks, and
 * symlinks pointing outside `baseDir`. Returns the resolved path or `null`.
 */
export function resolveSafeSubpath(baseDir: string, ...segments: string[]): string | null {
    if (!baseDir || typeof baseDir !== 'string' || segments.length === 0) {
        return null;
    }
    if (segments.some(s => typeof s !== 'string' || s.length === 0)) {
        return null;
    }

    const resolvedBase = path.resolve(baseDir);
    const candidate = path.resolve(resolvedBase, ...segments);
    const rel = path.relative(resolvedBase, candidate);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        return null;
    }

    // Resolve the real path of baseDir (handling the case where baseDir itself does not exist yet)
    const resolveRealOrNearest = (target: string): string | null => {
        let curr = target;
        const tail: string[] = [];
        while (!fs.existsSync(curr)) {
            // Catch dangling symlink at `curr` before walking past it
            try {
                const lst = fs.lstatSync(curr);
                if (lst.isSymbolicLink()) {
                    return null;
                }
            } catch (err: any) {
                if (err && err.code !== 'ENOENT') {
                    return null;
                }
            }
            const parent = path.dirname(curr);
            if (parent === curr) {
                break;
            }
            tail.unshift(path.basename(curr));
            curr = parent;
        }
        try {
            const realAncestor = fs.realpathSync(curr);
            return tail.length > 0 ? path.join(realAncestor, ...tail) : realAncestor;
        } catch {
            return null;
        }
    };

    const realBase = resolveRealOrNearest(resolvedBase);
    if (!realBase) {
        return null;
    }

    // Walk every component from baseDir down to candidate so no intermediate symlink escapes
    const relParts = rel.split(path.sep).filter(Boolean);
    let checkCurr = resolvedBase;
    for (const part of relParts) {
        checkCurr = path.join(checkCurr, part);
        try {
            const lst = fs.lstatSync(checkCurr);
            if (lst.isSymbolicLink()) {
                const realLinkTarget = fs.realpathSync(checkCurr);
                const linkRel = path.relative(realBase, realLinkTarget);
                if (linkRel.startsWith('..') || path.isAbsolute(linkRel)) {
                    return null;
                }
            }
        } catch (err: any) {
            if (err && err.code === 'ENOENT') {
                // Remaining segments do not exist yet — safe once all existing parents were verified
                break;
            }
            return null;
        }
    }

    const realCandidate = resolveRealOrNearest(candidate);
    if (!realCandidate) {
        return null;
    }
    const realRel = path.relative(realBase, realCandidate);
    if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) {
        return null;
    }

    return candidate;
}

/**
 * Rejects regex patterns that are excessively long or contain catastrophic
 * backtracking (ReDoS) constructs:
 * - backreferences (`\1`..`\9`),
 * - nested quantifiers across arbitrary group depth (`(a+)+`, `((a*))*`, `(a{1,5})+`),
 * - quantified groups containing alternation (`(a|a)*`, `(a|aa)+`, `(\w|\d)+`),
 * - repeated adjacent quantifiers (`++`, `**`, `*+`, `{...}+`),
 * - consecutive overlapping wildcards (`.*.*`, `.+.+`, `\s*\s*`, `\w+\w+`).
 */
export function isSafeRegexPattern(pattern: string, maxLength: number = 500): boolean {
    if (typeof pattern !== 'string' || pattern.length === 0 || pattern.length > maxLength) {
        return false;
    }
    // Reject backreferences (NP-complete matching risk)
    if (/\\[1-9]/.test(pattern)) {
        return false;
    }
    // Reject repeated adjacent quantifiers
    if (/[+*]\s*[+*]/.test(pattern) || /\}\s*[+*]/.test(pattern)) {
        return false;
    }
    // Reject consecutive overlapping wildcards
    if (/\.\*\s*\.\*|\.\+\s*\.\+|\\s\*\s*\\s\*|\\w\+\s*\\w\+/.test(pattern)) {
        return false;
    }

    // Linear-time parenthesis-stack analyzer for nested quantifiers, quantified alternations,
    // quantified optionals (`(a?b?){40}`), and consecutive repeated atoms (`a*a*a*a*`).
    interface GroupFrame {
        hasQuantifier: boolean;
        hasOptional: boolean;
        hasAlternation: boolean;
        branchCount: number;
        currentBranch: string;
        branches: string[];
    }
    const stack: GroupFrame[] = [];
    let inCharClass = false;
    let consecutiveRepeatingAtoms = 0;
    let totalRepeatingQuantifiers = 0;
    let lastTokenWasAtom = false;

    const readQuantifierAfter = (idx: number): { isRepeating: boolean; isOptional: boolean; minRepeat: number; maxRepeat: number; nextIdx: number } => {
        if (idx >= pattern.length) { return { isRepeating: false, isOptional: false, minRepeat: 1, maxRepeat: 1, nextIdx: idx }; }
        const ch = pattern[idx];
        if (ch === '*') {
            return { isRepeating: true, isOptional: true, minRepeat: 0, maxRepeat: Infinity, nextIdx: idx + 1 };
        }
        if (ch === '+') {
            return { isRepeating: true, isOptional: false, minRepeat: 1, maxRepeat: Infinity, nextIdx: idx + 1 };
        }
        if (ch === '?') {
            return { isRepeating: false, isOptional: true, minRepeat: 0, maxRepeat: 1, nextIdx: idx + 1 };
        }
        if (ch === '{') {
            const close = pattern.indexOf('}', idx + 1);
            if (close !== -1) {
                const body = pattern.slice(idx + 1, close);
                const m = /^(\d+)(?:,(\d*))?$/.exec(body);
                if (m) {
                    const min = parseInt(m[1], 10);
                    const hasComma = body.includes(',');
                    const max = hasComma ? (m[2] ? parseInt(m[2], 10) : Infinity) : min;
                    const isRep = hasComma || min > 1 || max > 1;
                    return { isRepeating: isRep, isOptional: min === 0, minRepeat: min, maxRepeat: max, nextIdx: close + 1 };
                }
            }
        }
        return { isRepeating: false, isOptional: false, minRepeat: 1, maxRepeat: 1, nextIdx: idx };
    };

    for (let i = 0; i < pattern.length; i++) {
        const ch = pattern[i];
        if (ch === '\\') {
            const q = readQuantifierAfter(i + 2);
            if (q.isRepeating) {
                totalRepeatingQuantifiers++;
                consecutiveRepeatingAtoms++;
                if (consecutiveRepeatingAtoms >= 4 || totalRepeatingQuantifiers > 20) {
                    return false;
                }
                if (stack.length > 0) { stack[stack.length - 1].hasQuantifier = true; }
                i = q.nextIdx - 1;
            } else if (q.isOptional) {
                consecutiveRepeatingAtoms = 0;
                if (stack.length > 0) { stack[stack.length - 1].hasOptional = true; }
                i = q.nextIdx - 1;
            } else {
                consecutiveRepeatingAtoms = 0;
                i++;
            }
            lastTokenWasAtom = true;
            continue;
        }
        if (inCharClass) {
            if (ch === ']') {
                inCharClass = false;
                const q = readQuantifierAfter(i + 1);
                if (q.isRepeating) {
                    totalRepeatingQuantifiers++;
                    consecutiveRepeatingAtoms++;
                    if (consecutiveRepeatingAtoms >= 3 || totalRepeatingQuantifiers > 20) {
                        return false;
                    }
                    if (stack.length > 0) { stack[stack.length - 1].hasQuantifier = true; }
                    i = q.nextIdx - 1;
                } else if (q.isOptional) {
                    consecutiveRepeatingAtoms = 0;
                    if (stack.length > 0) { stack[stack.length - 1].hasOptional = true; }
                    i = q.nextIdx - 1;
                } else {
                    consecutiveRepeatingAtoms = 0;
                }
                lastTokenWasAtom = true;
            }
            continue;
        }
        if (ch === '[') {
            inCharClass = true;
            lastTokenWasAtom = false;
            continue;
        }
        if (ch === '(') {
            consecutiveRepeatingAtoms = 0;
            lastTokenWasAtom = false;
            stack.push({
                hasQuantifier: false,
                hasOptional: false,
                hasAlternation: false,
                branchCount: 1,
                currentBranch: '',
                branches: []
            });
            if (pattern[i + 1] === '?') {
                if (pattern[i + 2] === ':' || pattern[i + 2] === '=' || pattern[i + 2] === '!') {
                    i += 2;
                } else if (pattern[i + 2] === '<' && (pattern[i + 3] === '=' || pattern[i + 3] === '!')) {
                    i += 3;
                }
            }
            continue;
        }
        if (ch === '|') {
            consecutiveRepeatingAtoms = 0;
            lastTokenWasAtom = false;
            if (stack.length > 0) {
                const top = stack[stack.length - 1];
                top.hasAlternation = true;
                top.branchCount++;
                top.branches.push(top.currentBranch);
                top.currentBranch = '';
            }
            continue;
        }
        if (ch === ')') {
            consecutiveRepeatingAtoms = 0;
            lastTokenWasAtom = true;
            const frame = stack.pop();
            if (!frame) { continue; }
            frame.branches.push(frame.currentBranch);
            const q = readQuantifierAfter(i + 1);
            if (q.isRepeating) {
                totalRepeatingQuantifiers++;
                if (totalRepeatingQuantifiers > 20) { return false; }
                // Reject repeated groups containing quantifiers, alternations, or optionals (`(a?b?){40}`),
                // or excessive outer repetition counts (`{13,}` / `{21}`).
                if (frame.hasQuantifier || frame.hasAlternation || (frame.hasOptional && (q.maxRepeat >= 4 || q.minRepeat >= 3)) || q.minRepeat > 12 || (Number.isFinite(q.maxRepeat) && q.maxRepeat > 20)) {
                    return false;
                }
            }
            if (stack.length > 0) {
                const parent = stack[stack.length - 1];
                if (frame.hasQuantifier || q.isRepeating) { parent.hasQuantifier = true; }
                if (frame.hasOptional || q.isOptional) { parent.hasOptional = true; }
                if (frame.hasAlternation) { parent.hasAlternation = true; }
            }
            if (q.nextIdx > i + 1) {
                i = q.nextIdx - 1;
            }
            continue;
        }
        if (ch === '*' || ch === '+' || ch === '?' || ch === '{') {
            const q = readQuantifierAfter(i);
            if (q.isRepeating) {
                totalRepeatingQuantifiers++;
                if (lastTokenWasAtom) { consecutiveRepeatingAtoms++; }
                if (consecutiveRepeatingAtoms >= 4 || totalRepeatingQuantifiers > 20) {
                    return false;
                }
                if (stack.length > 0) { stack[stack.length - 1].hasQuantifier = true; }
            } else if (q.isOptional) {
                consecutiveRepeatingAtoms = 0;
                if (stack.length > 0) { stack[stack.length - 1].hasOptional = true; }
            }
            if (q.nextIdx > i + 1) {
                i = q.nextIdx - 1;
            }
            lastTokenWasAtom = false;
            continue;
        }
        // Plain literal atom or `.` — check if immediately followed by a quantifier
        const nextQ = readQuantifierAfter(i + 1);
        if (nextQ.isRepeating) {
            totalRepeatingQuantifiers++;
            consecutiveRepeatingAtoms++;
            if (consecutiveRepeatingAtoms >= 4 || totalRepeatingQuantifiers > 20) {
                return false;
            }
            if (stack.length > 0) { stack[stack.length - 1].hasQuantifier = true; }
            i = nextQ.nextIdx - 1;
        } else if (nextQ.isOptional) {
            consecutiveRepeatingAtoms = 0;
            if (stack.length > 0) { stack[stack.length - 1].hasOptional = true; }
            i = nextQ.nextIdx - 1;
        } else {
            consecutiveRepeatingAtoms = 0;
        }
        lastTokenWasAtom = true;
        if (stack.length > 0) {
            stack[stack.length - 1].currentBranch += ch;
        }
    }

    return true;
}

/**
 * Exact set of trusted built-in parser regex patterns shipped by Chronex.
 * Matched by exact pattern string (never by rule ID from `chronex.parsers.json`)
 * so built-in rules run natively with zero VM overhead and are never disabled.
 */
export const BUILTIN_PARSER_REGEXES: ReadonlySet<string> = new Set([
    // Imports & Includes
    "import(?:\\s+.*\\s+from\\s+)?['\"]([^'\"]+)['\"]",
    "require\\(['\"]([^'\"]+)['\"]\\)",
    "^(?:from\\s+[\\w.]+\\s+)?import\\s+([\\w., ]+)",
    "^\\s*\"([^\"]+)\"",
    "#include\\s+[<\"]([^>\"]+)[>\"]",
    "^import\\s+([\\w.]+);",
    "^use\\s+([\\w:]+);",
    // Classes & Structs
    "class\\s+([\\w$]+)(?:\\s+extends\\s+[\\w$.]+)?",
    "^class\\s+([\\w]+)(?:\\(.*\\))?:",
    "^(?:class|struct)\\s+([\\w]+)",
    "(?:public|private|protected)?\\s*(?:static|final|abstract)?\\s*class\\s+([\\w]+)",
    "^type\\s+([\\w]+)\\s+struct",
    // Functions & Methods
    "^\\s*(?:export\\s+)?(?:default\\s+)?(async\\s+)?function\\s*\\*?\\s+([a-zA-Z_$][a-zA-Z0-9_$]*)\\s*\\(",
    "^\\s*(?:export\\s+)?(?:const|let|var)\\s+([a-zA-Z_$][a-zA-Z0-9_$]+)\\s*=\\s*(?:async)?\\s*\\(.*\\)\\s*=>",
    "^\\s*(?:public\\s+|private\\s+|protected\\s+)?(?:static\\s+|get\\s+|set\\s+)?(async\\s+)?\\*?\\s*([a-zA-Z_$][a-zA-Z0-9_$]+)\\s*\\(.*\\)\\s*\\{?",
    "^\\s*(async\\s+)?def\\s+([a-zA-Z_][a-zA-Z0-9_]+)\\s*\\(",
    "^func(?:\\s+\\([^)]+\\))?\\s+([a-zA-Z_][a-zA-Z0-9_]*)\\s*\\(",
    "^[\\w:<>\\s*&,]+\\s+([a-zA-Z_][\\w:~]*)\\s*\\([^)]*\\)\\s*(?:const)?\\s*\\{?",
    "(?:public|private|protected)?\\s*(?:static|final|abstract|synchronized)?\\s*[\\w<>\\[\\].,?]+\\s+([a-zA-Z_][a-zA-Z0-9_]*)\\s*\\(",
    "^\\s*(?:pub\\s+)?(?:async\\s+)?fn\\s+([a-zA-Z_][a-zA-Z0-9_]*)\\s*\\(?",
    // Variables
    "(const|let|var)\\s+([\\w${}, \\[\\]]+)\\s*=",
    // Comments
    "//\\s*(.*)",
    "#\\s*(.*)",
    "/\\*\\*?\\s*(.*)",
    // Logs & Prints
    "console\\.(?:log|error|warn|info|debug|table)\\(([^)]*)\\)",
    "print\\(([^)]*)\\)",
    // JSON Properties
    "^\\s*\"([^\"]+)\"\\s*:\\s*(?:(\".*?\")|(true|false|null|-?\\d+(?:\\.\\d+)?)),?",
    // Markdown Headers
    "^#\\s+(.*)",
    "^##\\s+(.*)",
    "^###\\s+(.*)"
]);

const builtinCompiledRegexes = new Map<string, RegExp>();
for (const pat of BUILTIN_PARSER_REGEXES) {
    builtinCompiledRegexes.set(pat, new RegExp(pat));
}

export function isBuiltinParserRegex(pattern: string): boolean {
    return builtinCompiledRegexes.has(pattern);
}

export function matchBuiltinParserRegex(pattern: string, input: string): RegExpExecArray | null {
    const re = builtinCompiledRegexes.get(pattern);
    if (!re || typeof input !== 'string' || input.length > 4096) {
        return null;
    }
    // Collapse long whitespace runs (>=17 chars) to 16 chars to prevent quadratic/exponential
    // backtracking in built-in rules (e.g. java-class, java-method, js-import) on whitespace-heavy lines.
    const probe = input.length >= 17 ? input.replace(/\s{17,}/g, m => m.slice(0, 16)) : input;
    return re.exec(probe);
}

const CONSECUTIVE_TIMEOUT_DISABLE_THRESHOLD = 3;
const customRegexConsecutiveTimeouts = new Map<string, number>();
const disabledCustomRegexPatterns = new Set<string>();

export function getDisabledCustomRegexPatterns(): ReadonlySet<string> {
    return disabledCustomRegexPatterns;
}

const regexVmContext = vm.createContext({
    __cache: new Map<string, RegExp>(),
    __pat: '',
    __str: '',
    __patterns: [] as string[],
    __lines: [] as string[],
    __currentPattern: '',
    __completedPatterns: [] as string[],
    __results: {} as Record<string, Array<[number, Array<string | undefined>]>>
});

const regexSingleExecScript = new vm.Script(`(() => {
    let re = __cache.get(__pat);
    if (!re) {
        re = new RegExp(__pat);
        if (__cache.size > 512) { __cache.clear(); }
        __cache.set(__pat, re);
    }
    const m = re.exec(__str);
    return m ? Array.from(m) : null;
})()`);

const regexBatchExecScript = new vm.Script(`(() => {
    for (let p = 0; p < __patterns.length; p++) {
        const pat = __patterns[p];
        __currentPattern = pat;
        let re;
        try {
            re = __cache.get(pat);
            if (!re) {
                re = new RegExp(pat);
                if (__cache.size > 512) { __cache.clear(); }
                __cache.set(pat, re);
            }
        } catch {
            __completedPatterns.push(pat);
            continue;
        }
        const hits = [];
        for (let i = 0; i < __lines.length; i++) {
            const line = __lines[i];
            if (line.length > 4096) { continue; }
            const m = re.exec(line);
            if (m) {
                hits.push([i, Array.from(m)]);
            }
        }
        if (hits.length > 0) {
            __results[pat] = hits;
        }
        __completedPatterns.push(pat);
    }
    __currentPattern = '';
})()`);

// Warm up VM context once so V8 cold-start overhead never trips a custom parser rule's timeout
try {
    regexVmContext.__pat = '^$';
    regexVmContext.__str = '';
    regexSingleExecScript.runInContext(regexVmContext, { timeout: 500 });
} catch {
    // ignore warmup errors
} finally {
    regexVmContext.__pat = '';
    regexVmContext.__str = '';
}

function recordCustomRegexTimeout(pattern: string, timeoutMs: number): void {
    const next = (customRegexConsecutiveTimeouts.get(pattern) || 0) + 1;
    customRegexConsecutiveTimeouts.set(pattern, next);
    if (next >= CONSECUTIVE_TIMEOUT_DISABLE_THRESHOLD) {
        if (disabledCustomRegexPatterns.size >= 256) {
            disabledCustomRegexPatterns.clear();
        }
        disabledCustomRegexPatterns.add(pattern);
        console.warn(`[Chronex] Disabled custom parser regex after ${next} consecutive timeouts (${timeoutMs}ms): "${pattern.slice(0, 80)}"`);
    }
}

function recordCustomRegexSuccess(pattern: string): void {
    if (customRegexConsecutiveTimeouts.has(pattern)) {
        customRegexConsecutiveTimeouts.delete(pattern);
    }
}

/**
 * Runs all custom (non-builtin) parser regexes across all lines of a file in a single
 * time-bounded `vm.runInContext` call (`fileTimeoutMs` total budget).
 * Built-in rules are skipped here and run natively without VM overhead.
 * A custom rule is disabled only after 3 consecutive timeouts.
 */
export function precomputeCustomRuleMatches(
    patterns: string[],
    lines: string[],
    fileTimeoutMs: number = 150
): Map<string, Map<number, Array<string | undefined>>> {
    const matchesByPattern = new Map<string, Map<number, Array<string | undefined>>>();
    const pending: string[] = [];
    const seen = new Set<string>();

    for (const pat of patterns) {
        if (typeof pat !== 'string' || !pat || seen.has(pat)) { continue; }
        seen.add(pat);
        if (builtinCompiledRegexes.has(pat)) { continue; }
        if (disabledCustomRegexPatterns.has(pat) || !isSafeRegexPattern(pat)) { continue; }
        pending.push(pat);
    }

    if (pending.length === 0 || lines.length === 0) {
        return matchesByPattern;
    }

    const trimmedLines = lines.map(l => l.trimEnd());
    let remaining = pending;
    const deadline = Date.now() + fileTimeoutMs * 2; // hard outer cap even if multiple rules time out

    while (remaining.length > 0) {
        const budget = Math.min(fileTimeoutMs, Math.max(20, deadline - Date.now()));
        if (Date.now() >= deadline) { break; }

        regexVmContext.__patterns = remaining;
        regexVmContext.__lines = trimmedLines;
        regexVmContext.__currentPattern = '';
        regexVmContext.__completedPatterns = [];
        regexVmContext.__results = {};

        try {
            regexBatchExecScript.runInContext(regexVmContext, { timeout: budget });
            for (const pat of regexVmContext.__completedPatterns) {
                recordCustomRegexSuccess(pat);
            }
            for (const [pat, hits] of Object.entries(regexVmContext.__results as Record<string, Array<[number, Array<string | undefined>]>>)) {
                const lineMap = new Map<number, Array<string | undefined>>();
                for (const [idx, arr] of hits) {
                    lineMap.set(idx, arr);
                }
                matchesByPattern.set(pat, lineMap);
            }
            remaining = [];
        } catch (err: any) {
            const completedSet = new Set<string>(regexVmContext.__completedPatterns || []);
            for (const pat of completedSet) {
                recordCustomRegexSuccess(pat);
            }
            for (const [pat, hits] of Object.entries((regexVmContext.__results || {}) as Record<string, Array<[number, Array<string | undefined>]>>)) {
                const lineMap = new Map<number, Array<string | undefined>>();
                for (const [idx, arr] of hits) {
                    lineMap.set(idx, arr);
                }
                matchesByPattern.set(pat, lineMap);
            }
            const culprit: string = regexVmContext.__currentPattern || remaining[0];
            if (err && (err.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' || /timed out/i.test(String(err.message)))) {
                recordCustomRegexTimeout(culprit, budget);
            }
            // Skip the culprit and allow any remaining custom patterns to finish within remaining deadline
            remaining = remaining.filter(p => !completedSet.has(p) && p !== culprit);
        } finally {
            regexVmContext.__patterns = [];
            regexVmContext.__lines = [];
            regexVmContext.__currentPattern = '';
            regexVmContext.__completedPatterns = [];
            regexVmContext.__results = {};
        }
    }

    return matchesByPattern;
}

/**
 * Executes a single-line regex match.
 * Built-in Chronex parser patterns run natively (zero VM overhead, never disabled).
 * Custom patterns run inside an isolated `vm.runInContext` with a strict timeout
 * and are disabled only after 3 consecutive timeouts.
 */
export function safeRegexMatch(
    pattern: string,
    input: string,
    timeoutMs: number = 75
): Array<string | undefined> | null {
    if (typeof pattern !== 'string' || typeof input !== 'string' || input.length > 4096) {
        return null;
    }
    const builtin = builtinCompiledRegexes.get(pattern);
    if (builtin) {
        const probe = input.length >= 17 ? input.replace(/\s{17,}/g, m => m.slice(0, 16)) : input;
        const m = builtin.exec(probe);
        return m ? Array.from(m) : null;
    }
    if (!isSafeRegexPattern(pattern) || disabledCustomRegexPatterns.has(pattern)) {
        return null;
    }
    try {
        regexVmContext.__pat = pattern;
        regexVmContext.__str = input;
        const result = regexSingleExecScript.runInContext(regexVmContext, { timeout: timeoutMs });
        recordCustomRegexSuccess(pattern);
        return Array.isArray(result) ? result : null;
    } catch (err: any) {
        if (err && (err.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' || /timed out/i.test(String(err.message)))) {
            recordCustomRegexTimeout(pattern, timeoutMs);
        }
        return null;
    } finally {
        regexVmContext.__pat = '';
        regexVmContext.__str = '';
    }
}

const activeProcessLocks = new Set<string>();
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));

/**
 * Acquires an inter-process advisory lock file (`.lock`) inside `chroniclesDir`
 * before running `fn()`, preventing concurrent writers (e.g. two VS Code windows
 * or headless MCP + VS Code) from clobbering `.chronexed`, daily logs, or notes.
 *
 * Safety guarantees:
 * - Re-entrant within the same process.
 * - Each acquisition writes a unique ownership token (`pid:timestamp:randomHex`) + `fsync`.
 * - Stale lock reaping (`> staleMs`) is serialized via an atomic `.lock.reap` gate so two
 *   waiters never unlink each other's freshly acquired lock.
 * - On release, `.lock` is unlinked ONLY if its contents still match our own ownership token,
 *   guaranteeing a delayed holder can never delete a lock now owned by another process.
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
    const reapPath = path.join(resolvedDir, '.lock.reap');
    const lockToken = `${process.pid}:${Date.now()}:${crypto.randomBytes(8).toString('hex')}`;
    const deadline = Date.now() + timeoutMs;
    let acquired = false;

    const tryReapStaleLock = (): boolean => {
        // Clean up abandoned .lock.reap if older than 5s
        try {
            const reapStat = fs.statSync(reapPath);
            if (Date.now() - reapStat.mtimeMs > 5000) {
                fs.unlinkSync(reapPath);
            }
        } catch {
            // .lock.reap does not exist
        }

        let reapFd: number;
        try {
            reapFd = fs.openSync(reapPath, 'wx');
            fs.closeSync(reapFd);
        } catch {
            // Another process is actively reaping — let it finish
            return false;
        }

        try {
            const st = fs.statSync(lockPath);
            if (Date.now() - st.mtimeMs > staleMs) {
                fs.unlinkSync(lockPath);
                return true;
            }
            return false;
        } catch {
            // Lock already vanished
            return true;
        } finally {
            try { fs.unlinkSync(reapPath); } catch { /* ignore */ }
        }
    };

    while (!acquired) {
        try {
            const fd = fs.openSync(lockPath, 'wx');
            try {
                fs.writeSync(fd, lockToken);
                fs.fsyncSync(fd);
            } finally {
                fs.closeSync(fd);
            }
            acquired = true;
        } catch (err: any) {
            if (err && err.code === 'EEXIST') {
                let isStale = false;
                try {
                    const st = fs.statSync(lockPath);
                    isStale = Date.now() - st.mtimeMs > staleMs;
                } catch {
                    // lock disappeared between openSync and statSync — retry immediately
                    continue;
                }

                if (isStale) {
                    if (tryReapStaleLock()) {
                        continue;
                    }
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
            // Only unlink if we STILL own the lock (prevents deleting a lock reclaimed by another process)
            const currentToken = fs.readFileSync(lockPath, 'utf8').trim();
            if (currentToken === lockToken) {
                fs.unlinkSync(lockPath);
            }
        } catch {
            // Lock already removed or unreadable
        }
    }
}

const WINDOWS_RESERVED_NAMES = new Set([
    'con', 'prn', 'aux', 'nul',
    'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
    'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9'
]);

const FORBIDDEN_IMPORT_EXTENSIONS = new Set([
    '.exe', '.dll', '.so', '.dylib', '.msi', '.bat', '.cmd', '.vbs', '.vbe',
    '.scr', '.com', '.pif', '.jar', '.ps1', '.psm1', '.reg', '.hta', '.lnk', '.wasm'
]);

const ALLOWED_IMPORT_OP_TYPES = new Set(['create', 'modify', 'patch', 'restore', 'delete', 'rename']);
const FORBIDDEN_TRACK_IDS = new Set(['__proto__', 'constructor', 'prototype', '.', '..']);
const MAX_IMPORT_OPERATIONS = 50000;

const ALWAYS_PROTECTED_DIRS = new Set(['.git', '.gitmodules', '.chronicles', '.workshop', '.chronex', '.husky']);
const IDE_AND_AGENT_CONTROL_DIRS = new Set([
    '.vscode', '.idea', '.zed', '.continue', '.claude', '.cursor', '.devcontainer',
    '.windsurf', '.cline', '.roo', '.agent', '.agents', '.codex', '.gemini', '.githooks'
]);
const IDE_AND_AGENT_CONTROL_FILES = new Set([
    '.mcp.json', 'mcp.json', '.envrc', '.gitattributes', '.pre-commit-config.yaml', '.pre-commit-config.yml',
    'claude.md', 'agents.md', 'gemini.md', 'copilot-instructions.md',
    '.cursorrules', '.clinerules', '.windsurfrules', '.copilot-instructions.md'
]);

/**
 * Detects sensitive secret/credential files that should not be tracked into plaintext
 * `.chronicles` history by default (`.env`, `.env.*`, private keys, `.npmrc`, `.pypirc`, `.netrc`).
 */
export function isSensitiveSecretPath(relPath: string): boolean {
    if (typeof relPath !== 'string' || !relPath) { return false; }
    const norm = normalizePath(relPath).replace(/^\/+/, '');
    const base = path.basename(norm).toLowerCase();
    if (base === '.env' || (base.startsWith('.env.') && !base.endsWith('.example') && !base.endsWith('.sample') && !base.endsWith('.template'))) {
        return true;
    }
    if (base === '.npmrc' || base === '.pypirc' || base === '.netrc' || base === 'id_rsa' || base === 'id_ed25519') {
        return true;
    }
    const ext = path.extname(base);
    if (ext === '.pem' || ext === '.key' || ext === '.p12' || ext === '.pfx') {
        return true;
    }
    return false;
}

/**
 * Checks whether a workspace-relative path targets a protected control file/directory
 * at ANY nesting depth (workspace root, `.git`, `.chronicles`, `.workshop`, `.chronex`,
 * `.vscode`, `.husky`, `.claude`, `.cursor`, `.devcontainer`, `.mcp.json`, `.envrc`,
 * `CLAUDE.md`, Windows 8.3 short names like `GIT~1`, null bytes, Windows ADS `:`, or
 * Windows reserved device names).
 * Returns a human-readable reason string if blocked, or `null` if safe.
 */
export function getProtectedControlPathReason(relPath: string, options?: { blockIdeConfig?: boolean }): string | null {
    if (typeof relPath !== 'string') {
        return 'Path is not a string.';
    }
    if (relPath.includes('\0') || /[\x00-\x1f]/.test(relPath)) {
        return 'Path contains control or NUL characters.';
    }
    const norm = normalizePath(relPath).replace(/^\/+/, '');
    if (!norm || norm === '.' || norm === '..') {
        return 'Path targets workspace root directory.';
    }
    if (norm.includes(':')) {
        return 'Path contains Windows Alternate Data Stream / colon character.';
    }

    const segments = norm.split('/').filter(Boolean);
    if (segments.length === 0) {
        return 'Path targets workspace root directory.';
    }

    const blockIde = options?.blockIdeConfig !== false;

    for (const seg of segments) {
        const lower = seg.toLowerCase();
        const baseNoExt = lower.split('.')[0];

        if (WINDOWS_RESERVED_NAMES.has(baseNoExt)) {
            return `Path contains Windows reserved device name ("${seg}").`;
        }
        // Block Windows 8.3 short-name aliases (e.g. GIT~1, VSCODE~1, CHRONI~1)
        if (/~\d+$/.test(baseNoExt)) {
            return `Path contains Windows 8.3 short-name alias ("${seg}").`;
        }
        if (ALWAYS_PROTECTED_DIRS.has(lower)) {
            return `Path targets protected control path ("${seg}").`;
        }
        if (blockIde) {
            if (IDE_AND_AGENT_CONTROL_DIRS.has(lower)) {
                return `Path targets IDE/agent/container control directory ("${seg}").`;
            }
            if (IDE_AND_AGENT_CONTROL_FILES.has(lower) || lower.endsWith('.code-workspace')) {
                return `Path targets IDE/agent/environment control file ("${seg}").`;
            }
        }
    }

    return null;
}

export interface ITrackImportValidationResult {
    ok: boolean;
    errors: string[];
    warnings: string[];
    summary: {
        totalOps: number;
        creates: number;
        modifies: number;
        deletes: number;
        renames: number;
    };
}

/**
 * Security scanner for imported `.chronex` track archives.
 * Runs BEFORE writing anything to `.chronicles` or switching the workspace.
 * Blocks workspace/symlink escapes, `.git`/`.vscode`/`.chronicles`/`.husky` tampering,
 * prototype-pollution track IDs, executable payloads, binary injections, and DoS bombs.
 */
export function validateImportedTrackArchive(
    workspaceRoot: string,
    data: any
): ITrackImportValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];
    const summary = { totalOps: 0, creates: 0, modifies: 0, deletes: 0, renames: 0 };

    if (!data || typeof data !== 'object' || Array.isArray(data)) {
        return { ok: false, errors: ['Archive payload is not a valid object.'], warnings, summary };
    }
    if (data.version !== 1) {
        errors.push(`Unsupported track archive version: ${String(data.version)}.`);
    }
    if (typeof data.name !== 'string' || !data.name.trim() || data.name.length > 200 || /[\x00-\x1f]/.test(data.name)) {
        errors.push('Invalid or unsafe track name.');
    }
    if (
        typeof data.originalTrackId !== 'string' ||
        !/^[a-zA-Z0-9._-]{1,128}$/.test(data.originalTrackId) ||
        FORBIDDEN_TRACK_IDS.has(data.originalTrackId)
    ) {
        errors.push(`Invalid or unsafe track ID: "${String(data.originalTrackId || '')}".`);
    }
    if (data.parentId !== null && (typeof data.parentId !== 'string' || FORBIDDEN_TRACK_IDS.has(data.parentId))) {
        errors.push(`Invalid parentTrackId: "${String(data.parentId)}".`);
    }
    if (data.createdAt !== undefined && (typeof data.createdAt !== 'number' || !Number.isFinite(data.createdAt) || data.createdAt < 0)) {
        errors.push('Invalid createdAt timestamp.');
    }
    if (data.branchTimestamp !== undefined && (typeof data.branchTimestamp !== 'number' || !Number.isFinite(data.branchTimestamp) || data.branchTimestamp < 0)) {
        errors.push('Invalid branchTimestamp.');
    }
    if (!Array.isArray(data.delta)) {
        errors.push('Archive is missing delta operations array.');
        return { ok: false, errors, warnings, summary };
    }
    if (data.delta.length > MAX_IMPORT_OPERATIONS) {
        errors.push(`Archive contains too many operations (${data.delta.length} > ${MAX_IMPORT_OPERATIONS}).`);
        return { ok: false, errors, warnings, summary };
    }

    summary.totalOps = data.delta.length;
    const warnedPaths = new Set<string>();

    const checkRiskyWarning = (relPath: string, content?: string) => {
        const lower = relPath.toLowerCase();
        const base = path.basename(lower);
        if (lower.startsWith('.github/workflows/') || base === '.gitlab-ci.yml') {
            if (!warnedPaths.has(relPath)) {
                warnedPaths.add(relPath);
                warnings.push(`CI/CD workflow modification: ${relPath}`);
            }
        } else if (
            base === '.npmrc' || base === '.yarnrc' || base === '.yarnrc.yml' ||
            base === '.pypirc' || base === '.netrc' || base === 'makefile' ||
            base === 'dockerfile' || base.endsWith('.sh') || base === '.env' || base.startsWith('.env.')
        ) {
            if (!warnedPaths.has(relPath)) {
                warnedPaths.add(relPath);
                warnings.push(`Sensitive config or script file: ${relPath}`);
            }
        } else if (base === 'package.json' && typeof content === 'string') {
            if (/"(preinstall|install|postinstall|prepare|preprepare|postprepare|prepack|postpack|prepublish|prepublishOnly)"\s*:/.test(content)) {
                if (!warnedPaths.has(relPath)) {
                    warnedPaths.add(relPath);
                    warnings.push(`package.json contains npm lifecycle scripts (install/prepare/pack): ${relPath}`);
                }
            }
        }
    };

    for (let i = 0; i < data.delta.length; i++) {
        const op = data.delta[i];
        if (!op || typeof op !== 'object') {
            errors.push(`Operation #${i} is malformed.`);
            continue;
        }
        if (typeof op.type !== 'string' || !ALLOWED_IMPORT_OP_TYPES.has(op.type)) {
            errors.push(`Operation #${i} has unsupported type "${String(op.type)}".`);
            continue;
        }
        if (typeof op.path !== 'string' || op.path.length === 0 || op.path.length > 512) {
            errors.push(`Operation #${i} has invalid path.`);
            continue;
        }

        const safePath = resolveSafeWorkspacePath(workspaceRoot, op.path);
        if (!safePath || !safePath.relPath || !safePath.realRelPath) {
            errors.push(`Unsafe path escapes workspace or targets workspace root: "${op.path}".`);
            continue;
        }
        const protectedReason =
            getProtectedControlPathReason(safePath.relPath, { blockIdeConfig: true }) ||
            getProtectedControlPathReason(safePath.realRelPath, { blockIdeConfig: true });
        if (protectedReason) {
            errors.push(`Blocked protected path "${safePath.relPath}" (real: "${safePath.realRelPath}"): ${protectedReason}`);
            continue;
        }

        if (op.type === 'create' || op.type === 'restore') { summary.creates++; }
        else if (op.type === 'modify' || op.type === 'patch') { summary.modifies++; }
        else if (op.type === 'delete') { summary.deletes++; }
        else if (op.type === 'rename') { summary.renames++; }

        if (op.type === 'rename') {
            if (typeof op.content !== 'string' || op.content.length === 0 || op.content.length > 512) {
                errors.push(`Rename operation #${i} has invalid target path.`);
                continue;
            }
            const safeTarget = resolveSafeWorkspacePath(workspaceRoot, op.content);
            if (!safeTarget || !safeTarget.relPath || !safeTarget.realRelPath) {
                errors.push(`Unsafe rename target escapes workspace: "${op.content}".`);
                continue;
            }
            const targetProtected =
                getProtectedControlPathReason(safeTarget.relPath, { blockIdeConfig: true }) ||
                getProtectedControlPathReason(safeTarget.realRelPath, { blockIdeConfig: true });
            if (targetProtected) {
                errors.push(`Blocked rename to protected path "${safeTarget.relPath}" (real: "${safeTarget.realRelPath}"): ${targetProtected}`);
                continue;
            }
            const targetExt = path.extname(safeTarget.relPath).toLowerCase();
            if (FORBIDDEN_IMPORT_EXTENSIONS.has(targetExt)) {
                errors.push(`Blocked rename to executable/binary extension "${safeTarget.relPath}".`);
                continue;
            }
            checkRiskyWarning(safeTarget.relPath);
        } else if (op.type !== 'delete') {
            const ext = path.extname(safePath.relPath).toLowerCase();
            if (FORBIDDEN_IMPORT_EXTENSIONS.has(ext)) {
                errors.push(`Blocked executable/binary payload in imported track: "${safePath.relPath}".`);
                continue;
            }
            if (op.content !== undefined) {
                if (typeof op.content !== 'string') {
                    errors.push(`Operation #${i} ("${safePath.relPath}") has non-string content.`);
                    continue;
                }
                if (Buffer.byteLength(op.content, 'utf8') > MAX_TRACKED_FILE_BYTES) {
                    errors.push(`Operation #${i} ("${safePath.relPath}") exceeds 5 MB per-file limit.`);
                    continue;
                }
                if (op.content.includes('\0')) {
                    errors.push(`Operation #${i} ("${safePath.relPath}") contains binary NUL bytes.`);
                    continue;
                }
            }
            checkRiskyWarning(safePath.relPath, op.content);
        }

        if (errors.length >= 25) {
            errors.push('Additional security errors omitted (limit reached).');
            break;
        }
    }

    if (summary.deletes > 0) {
        warnings.push(`Track contains ${summary.deletes} file deletion operation(s).`);
    }

    return {
        ok: errors.length === 0,
        errors,
        warnings,
        summary
    };
}

/**
 * Returns true if the relative path points to internal Chronex metadata
 * (`.chronex`, `.chronicles`, or `.workshop`) that must never be tracked.
 */
export function isChronexInternalPath(relativePath: string): boolean {
    const norm = normalizePath(relativePath).replace(/^\.\//, '');
    if (!norm) { return false; }
    const parts = norm.split('/');
    return parts.some(p => p === '.chronex' || p === '.chronicles' || p === '.workshop');
}

export interface ISourceLineCommentInfo {
    /** True when the entire line (outside whitespace) consists solely of comment text. */
    isPureComment: boolean;
    /** The line with all comment spans replaced by spaces (preserving string literals). */
    codeOnlyLine: string;
    /** Inclusive ending line index if a multi-line comment starts on this line; otherwise this line's index. */
    commentBlockEnd: number;
    /** Clean display label for pure comment lines (stripped of comment delimiters). */
    commentLabel: string;
}

/**
 * Analyzes single-line and multi-line comments across source lines so parser rules
 * NEVER match functions, classes, imports, or variables inside comment text
 * (e.g. `/** ... the others (Luhn rule) ... *\/` before `function checkDigit()`).
 */
export function analyzeSourceComments(lines: string[], filePath: string = ''): ISourceLineCommentInfo[] {
    const lower = (filePath || '').toLowerCase();
    const base = path.basename(lower);
    const ext = path.extname(lower);

    const isMarkdown = ext === '.md' || ext === '.markdown';
    const isHtmlLike = ext === '.html' || ext === '.htm' || ext === '.xml' || ext === '.svg' || ext === '.vue' || ext === '.svelte';
    const isPython = ext === '.py' || ext === '.pyi';
    const isHashCommentLang = isPython
        || ext === '.sh' || ext === '.bash' || ext === '.zsh'
        || ext === '.rb' || ext === '.pl' || ext === '.r'
        || ext === '.yaml' || ext === '.yml' || ext === '.toml'
        || ext === '.ini' || ext === '.conf' || ext === '.ps1'
        || base === 'dockerfile' || base === 'makefile';
    const isCLike = !isMarkdown && !isPython && !isHashCommentLang;

    const results: ISourceLineCommentInfo[] = new Array(lines.length);
    let inCBlock = false;
    let inHtmlBlock = false;
    let inPyTriple: '"""' | "'''" | null = null;
    const blockStartStack: Array<{ startIdx: number; kind: 'c' | 'html' | 'py' }> = [];

    for (let idx = 0; idx < lines.length; idx++) {
        const raw = lines[idx];
        const trimmed = raw.trim();

        if (isMarkdown) {
            results[idx] = { isPureComment: false, codeOnlyLine: raw, commentBlockEnd: idx, commentLabel: '' };
            continue;
        }

        if (trimmed.length === 0) {
            results[idx] = {
                isPureComment: inCBlock || inHtmlBlock || inPyTriple !== null,
                codeOnlyLine: '',
                commentBlockEnd: idx,
                commentLabel: ''
            };
            continue;
        }

        // Python standalone triple-quoted docstring/comment block
        if (isPython) {
            if (inPyTriple !== null) {
                const closePos = raw.indexOf(inPyTriple);
                if (closePos !== -1) {
                    const startRec = blockStartStack.pop();
                    if (startRec) { results[startRec.startIdx].commentBlockEnd = idx; }
                    inPyTriple = null;
                }
                results[idx] = {
                    isPureComment: true,
                    codeOnlyLine: '',
                    commentBlockEnd: idx,
                    commentLabel: trimmed.replace(/^['"]{3}|['"]{3}$/g, '').trim()
                };
                continue;
            }
            if (trimmed.startsWith('"""') || trimmed.startsWith("'''")) {
                const delim: '"""' | "'''" = trimmed.startsWith('"""') ? '"""' : "'''";
                const afterOpen = trimmed.slice(3);
                const closeSameLine = afterOpen.indexOf(delim);
                const label = closeSameLine !== -1
                    ? afterOpen.slice(0, closeSameLine).trim()
                    : afterOpen.trim();
                results[idx] = {
                    isPureComment: true,
                    codeOnlyLine: '',
                    commentBlockEnd: idx,
                    commentLabel: label || trimmed
                };
                if (closeSameLine === -1) {
                    inPyTriple = delim;
                    blockStartStack.push({ startIdx: idx, kind: 'py' });
                }
                continue;
            }
        }

        const out = new Array<string>(raw.length);
        let i = 0;
        let inString: string | null = null;
        let sawComment = inCBlock || inHtmlBlock;
        let startedBlockHere = false;

        while (i < raw.length) {
            const ch = raw[i];
            const next = i + 1 < raw.length ? raw[i + 1] : '';

            if (inCBlock) {
                sawComment = true;
                if (ch === '*' && next === '/') {
                    out[i] = ' '; out[i + 1] = ' ';
                    inCBlock = false;
                    const startRec = blockStartStack.pop();
                    if (startRec) { results[startRec.startIdx].commentBlockEnd = idx; }
                    i += 2;
                    continue;
                }
                out[i] = ' ';
                i++;
                continue;
            }

            if (inHtmlBlock) {
                sawComment = true;
                if (ch === '-' && next === '-' && raw[i + 2] === '>') {
                    out[i] = ' '; out[i + 1] = ' '; out[i + 2] = ' ';
                    inHtmlBlock = false;
                    const startRec = blockStartStack.pop();
                    if (startRec) { results[startRec.startIdx].commentBlockEnd = idx; }
                    i += 3;
                    continue;
                }
                out[i] = ' ';
                i++;
                continue;
            }

            if (inString) {
                out[i] = ch;
                if (ch === '\\' && i + 1 < raw.length) {
                    out[i + 1] = raw[i + 1];
                    i += 2;
                    continue;
                }
                if (ch === inString) { inString = null; }
                i++;
                continue;
            }

            if (ch === '"' || ch === '\'' || (isCLike && ch === '`')) {
                inString = ch;
                out[i] = ch;
                i++;
                continue;
            }

            if (isHtmlLike && ch === '<' && raw.slice(i, i + 4) === '<!--') {
                sawComment = true;
                inHtmlBlock = true;
                startedBlockHere = true;
                out[i] = ' '; out[i + 1] = ' '; out[i + 2] = ' '; out[i + 3] = ' ';
                i += 4;
                continue;
            }

            if (isCLike && ch === '/' && next === '/') {
                sawComment = true;
                for (let k = i; k < raw.length; k++) { out[k] = ' '; }
                break;
            }

            if (isCLike && ch === '/' && next === '*') {
                sawComment = true;
                inCBlock = true;
                startedBlockHere = true;
                out[i] = ' '; out[i + 1] = ' ';
                i += 2;
                continue;
            }

            if (isHashCommentLang && ch === '#') {
                sawComment = true;
                for (let k = i; k < raw.length; k++) { out[k] = ' '; }
                break;
            }

            out[i] = ch;
            i++;
        }

        const codeOnlyLine = out.join('').trimEnd();
        const isPureComment = sawComment && codeOnlyLine.trim().length === 0;
        const commentLabel = isPureComment
            ? trimmed
                .replace(/^\/\*\*?/, '')
                .replace(/\*\/$/, '')
                .replace(/^<!--/, '')
                .replace(/-->$/, '')
                .replace(/^\/\//, '')
                .replace(/^#/, '')
                .replace(/^\*/, '')
                .trim()
            : '';

        results[idx] = {
            isPureComment,
            codeOnlyLine,
            commentBlockEnd: idx,
            commentLabel: commentLabel || trimmed
        };

        if (startedBlockHere && (inCBlock || inHtmlBlock)) {
            blockStartStack.push({ startIdx: idx, kind: inCBlock ? 'c' : 'html' });
        }
    }

    // Close any unclosed block comment cleanly at EOF
    while (blockStartStack.length > 0) {
        const startRec = blockStartStack.pop()!;
        results[startRec.startIdx].commentBlockEnd = lines.length - 1;
    }

    return results;
}




