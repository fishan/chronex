// src/mcp/disk-reader.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import { CdiffService, CdiffOptions } from '@fishan/cdiff';

const CdiffOptions: CdiffOptions = {
    debug: false,
    compress: true,
    diffStrategyName: 'preserveStructure',
    deletionStrategy: 'safe',
    validationLevel: 'compressed-invert'
};
import * as fs from 'fs';
import * as path from 'path';
import { resolveSafeWorkspacePath, resolveSafeWorkshopNotePath, resolveSafeSubpath, writeFileAtomic, readTrackableFile, isBuiltinParserRegex, matchBuiltinParserRegex, precomputeCustomRuleMatches, analyzeSourceComments, withChroniclesLock, getProtectedControlPathReason, isSensitiveSecretPath, isChronexInternalPath, isUncOrNetworkPath, isTrustedExternalStorage, MAX_TRACKED_FILE_BYTES } from '../utils';

const MAX_CHUNK_SIZE_BYTES = 1 * 1024 * 1024; // 1 MB chunk rotation threshold

export interface IDiskWorkspaceInfo {
    workspaceRoot: string;
    chroniclesDir: string;
    activeTrack: any | null;
    mainstreamTrackId: string | null;
    mainstreamPath: Array<{ id: string; name: string }>;
    tracks: any[];
    checkpoints: any[];
}

export interface IParsedEntity {
    id: string;
    label: string;
    type: string;
    signature: string;
    content: string;
    startLine: number;
    endLine: number;
    children: IParsedEntity[];
}

export class ChronexDiskReader {
        public static findTrackById(rootTrack: any, trackId: string): any | null {
        let found: any = null;
        const search = (t: any) => {
            if (!t || found) return;
            if (t.id === trackId) { found = t; return; }
            const subs = Array.isArray(t.tracks)
                ? t.tracks
                : (Array.isArray(t.subtracks) ? t.subtracks : (Array.isArray(t.children) ? t.children : []));
            for (const child of subs) {
                search(child);
            }
        };
        search(rootTrack);
        return found;
    }

    public static readChunkOnDisk(chroniclesDir: string, relativePath: string, chunkNum: any, offset: number, length: number): string | null {
        const norm = relativePath.replace(/\\/g, '/');
        const chunkFile = typeof chunkNum === 'number'
            ? `${String(chunkNum).padStart(4, '0')}.chunk`
            : String(chunkNum);
        const deltasRoot = resolveSafeSubpath(chroniclesDir, 'deltas');
        if (!deltasRoot) {
            return null;
        }
        const chunkPath = resolveSafeSubpath(deltasRoot, norm, chunkFile);
        if (!chunkPath || !fs.existsSync(chunkPath)) {
            return null;
        }
        try {
            const chunkBuffer = Buffer.alloc(length);
            const fd = fs.openSync(chunkPath, 'r');
            try {
                fs.readSync(fd, chunkBuffer, 0, length, offset);
            } finally {
                fs.closeSync(fd);
            }
            return chunkBuffer.toString('utf8').replace(/\n---\n$/, '');
        } catch {
            return null;
        }
    }

    public static writeChunkOnDisk(chroniclesDir: string, relativePath: string, content: string | string[], isDelta: boolean = false): [number, number, number] {
        const norm = relativePath.replace(/\\/g, '/');
        const deltasRoot = resolveSafeSubpath(chroniclesDir, 'deltas');
        if (!deltasRoot) {
            throw new Error(`Unsafe deltas directory escapes chronicles root: "${chroniclesDir}"`);
        }
        const fileDeltaDir = resolveSafeSubpath(deltasRoot, norm);
        if (!fileDeltaDir) {
            throw new Error(`Unsafe chunk path escapes .chronicles/deltas: "${relativePath}"`);
        }
        fs.mkdirSync(fileDeltaDir, { recursive: true });
        let chunkNumber = 1;
        try {
            const existingChunks = fs.readdirSync(fileDeltaDir)
                .map(f => /^(\d+)\.chunk$/.exec(f))
                .filter((m): m is RegExpExecArray => m !== null)
                .map(m => parseInt(m[1], 10))
                .sort((a, b) => a - b);
            if (existingChunks.length > 0) {
                const latestNum = existingChunks[existingChunks.length - 1];
                const latestPath = resolveSafeSubpath(fileDeltaDir, `${String(latestNum).padStart(4, '0')}.chunk`);
                const latestSize = latestPath && fs.existsSync(latestPath) ? fs.statSync(latestPath).size : 0;
                chunkNumber = latestSize >= MAX_CHUNK_SIZE_BYTES ? latestNum + 1 : latestNum;
            }
        } catch {
            chunkNumber = 1;
        }
        const chunkFileName = `${String(chunkNumber).padStart(4, '0')}.chunk`;
        const chunkFilePath = resolveSafeSubpath(fileDeltaDir, chunkFileName);
        if (!chunkFilePath) {
            throw new Error(`Unsafe chunk file escapes .chronicles/deltas: "${relativePath}/${chunkFileName}"`);
        }
        const offset = fs.existsSync(chunkFilePath) ? fs.statSync(chunkFilePath).size : 0;
        const contentAsString = Array.isArray(content) ? content.join('\n') : content;
        const dataToWrite = contentAsString + '\n---\n';
        const fd = fs.openSync(chunkFilePath, 'a');
        try {
            fs.writeFileSync(fd, dataToWrite, 'utf8');
            fs.fsyncSync(fd);
        } finally {
            fs.closeSync(fd);
        }
        const length = Buffer.byteLength(dataToWrite, 'utf8');
        return [chunkNumber, offset, length];
    }

    public static reconstructFileOnDisk(chroniclesDir: string, trackId: string, relativePath: string): string | null {
        const norm = relativePath.replace(/\\/g, '/');
        const allCommits = this.getFileHistory(chroniclesDir, norm).reverse(); // chronological order
        const trackCommits = allCommits.filter(c => c[1] === trackId);
        if (trackCommits.length === 0) {
            return null;
        }

        let currentContent: string | null = null;
        for (const commit of trackCommits) {
            const changes = commit[2] || [];
            for (const change of changes) {
                if (!Array.isArray(change)) continue;
                const op = change[0];
                const p = (change[1] || '').replace(/\\/g, '/');
                if (p !== norm) continue;

                if (op === 'DELETE') {
                    currentContent = null;
                } else if (op === 'MODIFY') {
                    const chunkNum = change[2];
                    const offset = change[3];
                    const length = change[4];
                    const chunkContent = this.readChunkOnDisk(chroniclesDir, norm, chunkNum, offset, length);
                    if (chunkContent !== null) {
                        if (currentContent === null) {
                            currentContent = chunkContent;
                        } else {
                            const isPatch = chunkContent.startsWith('~\n') || chunkContent === '~';
                            if (!isPatch) {
                                currentContent = chunkContent;
                            } else {
                                try {
                                    const patched = CdiffService.applyPatch(currentContent, chunkContent.split('\n'));
                                    if (patched !== null) {
                                        currentContent = patched;
                                    } else {
                                        currentContent = chunkContent;
                                    }
                                } catch {
                                    currentContent = chunkContent;
                                }
                            }
                        }
                    }
                }
            }
        }
        return currentContent;
    }

    public static getFileContentBeforeTrackingOnDisk(chroniclesDir: string, trackId: string, relativePath: string): string | null {
        const norm = relativePath.replace(/\\/g, '/');
        const indexPath = path.join(chroniclesDir, '.chronexed');
        if (!fs.existsSync(indexPath)) return null;
        let rootTrack: any;
        try {
            rootTrack = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
        } catch {
            return null;
        }

        const track = this.findTrackById(rootTrack, trackId);
        if (!track) return null;

        // 1. in track
        const inTrack = this.reconstructFileOnDisk(chroniclesDir, trackId, norm);
        if (inTrack !== null) return inTrack;

        // 2. parent lineage
        let parentId = track.parentId;
        while (parentId) {
            const parentTrack = this.findTrackById(rootTrack, parentId);
            if (!parentTrack) break;
            const parentState = this.reconstructFileOnDisk(chroniclesDir, parentTrack.id, norm);
            if (parentState !== null) return parentState;
            parentId = parentTrack.parentId;
        }

        // 3. mainstream track
        const workspaceInfo = this.getWorkspaceInfo(chroniclesDir);
        const mainstreamTrackId = workspaceInfo?.mainstreamTrackId || rootTrack.id;
        if (mainstreamTrackId && mainstreamTrackId !== trackId) {
            const mainstreamState = this.reconstructFileOnDisk(chroniclesDir, mainstreamTrackId, norm);
            if (mainstreamState !== null) return mainstreamState;
        }

        // 4. root track fallback
        if (rootTrack.id !== trackId && rootTrack.id !== mainstreamTrackId) {
            const rootState = this.reconstructFileOnDisk(chroniclesDir, rootTrack.id, norm);
            if (rootState !== null) return rootState;
        }

        return null;
    }

    public static findActiveTrack(rootTrack: any): any {
        let active: any = null;
        const traverse = (t: any) => {
            if (!t) { return; }
            if (t.status === 'active') { active = t; return; }
            if (Array.isArray(t.tracks)) {
                for (const sub of t.tracks) {
                    traverse(sub);
                    if (active) { return; }
                }
            }
        };
        traverse(rootTrack);
        return active || rootTrack;
    }

    public static findChroniclesDir(startDir: string): { workspaceRoot: string; chroniclesDir: string } | null {
        let current = path.resolve(startDir);
        while (true) {
            // 1. Check .vscode/settings.json for configured chronex.storagePath (strip JSONC comments)
            const vscodeSettings = path.join(current, '.vscode', 'settings.json');
            if (fs.existsSync(vscodeSettings)) {
                try {
                    const rawSettings = fs.readFileSync(vscodeSettings, 'utf8')
                        .replace(/^\s*\/\/.*$/gm, '')
                        .replace(/\/\*[\s\S]*?\*\//g, '')
                        .replace(/,\s*([}\]])/g, '$1');
                    const parsed = JSON.parse(rawSettings);
                    if (parsed && typeof parsed['chronex.storagePath'] === 'string') {
                        const rawStorage = parsed['chronex.storagePath'].trim();
                        // Security: never follow UNC network paths; external paths require user trust outside the repo
                        if (rawStorage && !isUncOrNetworkPath(rawStorage)) {
                            const safeStorage = resolveSafeWorkspacePath(current, rawStorage);
                            if (safeStorage && fs.existsSync(path.join(safeStorage.absPath, '.chronexed'))) {
                                return { workspaceRoot: current, chroniclesDir: safeStorage.absPath };
                            }
                            if (!safeStorage) {
                                const absStorage = path.isAbsolute(rawStorage) ? path.resolve(rawStorage) : path.resolve(current, rawStorage);
                                if (isTrustedExternalStorage(current, absStorage) && fs.existsSync(path.join(absStorage, '.chronexed'))) {
                                    return { workspaceRoot: current, chroniclesDir: absStorage };
                                }
                            }
                        }
                    }
                } catch {}
            }

            // 2. Check standard .chronicles folder (block untrusted symlink escaping workspace root)
            const candidate = path.join(current, '.chronicles');
            if (fs.existsSync(candidate) && fs.existsSync(path.join(candidate, '.chronexed'))) {
                const safeDefault = resolveSafeWorkspacePath(current, '.chronicles');
                if (safeDefault) {
                    return { workspaceRoot: current, chroniclesDir: safeDefault.absPath };
                }
                try {
                    const realCandidate = fs.realpathSync(candidate);
                    if (!isUncOrNetworkPath(realCandidate) && isTrustedExternalStorage(current, realCandidate)) {
                        return { workspaceRoot: current, chroniclesDir: realCandidate };
                    }
                } catch {
                    // ignore unreadable symlink
                }
            }

            // 3. Check if .chronexed is in current directory directly
            if (fs.existsSync(path.join(current, '.chronexed'))) {
                return { workspaceRoot: current, chroniclesDir: current };
            }

            const parent = path.dirname(current);
            if (parent === current) {
                break;
            }
            current = parent;
        }
        return null;
    }

    public static getWorkspaceInfo(chroniclesDir: string): IDiskWorkspaceInfo | null {
        const indexPath = path.join(chroniclesDir, '.chronexed');
        if (!fs.existsSync(indexPath)) {
            return null;
        }

        try {
            const raw = fs.readFileSync(indexPath, 'utf8');
            const rootTrack = JSON.parse(raw);
            const allTracksRaw: any[] = [];
            const allCheckpoints: any[] = [];
            let activeTrack: any = null;
            let explicitMainstreamTrack: any = null;

            const traverse = (t: any) => {
                if (!t) { return; }
                allTracksRaw.push(t);

                if (t.status === 'active') {
                    activeTrack = t;
                }
                if (t.isMainstream) {
                    explicitMainstreamTrack = t;
                }

                if (Array.isArray(t.checkpoints)) {
                    for (const cp of t.checkpoints) {
                        allCheckpoints.push({
                            ...cp,
                            trackName: t.name
                        });
                    }
                }

                if (Array.isArray(t.tracks)) {
                    for (const child of t.tracks) {
                        traverse(child);
                    }
                }
            };

            traverse(rootTrack);

            const mainstreamHead = explicitMainstreamTrack || rootTrack;
            const mainstreamTrackId: string | null = mainstreamHead ? mainstreamHead.id : null;

            const mainstreamPath: Array<{ id: string; name: string }> = [];
            const mainstreamLineageIds = new Set<string>();
            let curr = mainstreamHead;
            while (curr) {
                mainstreamPath.unshift({ id: curr.id, name: curr.name });
                mainstreamLineageIds.add(curr.id);
                curr = curr.parentId ? allTracksRaw.find(x => x.id === curr.parentId) : null;
            }

            const allTracks = allTracksRaw.map(t => ({
                id: t.id,
                name: t.name,
                status: t.status,
                parentId: t.parentId,
                isMainstream: t.id === mainstreamTrackId,
                onMainstreamPath: mainstreamLineageIds.has(t.id),
                createdAt: t.createdAt,
                filesCount: Array.isArray(t.files) ? t.files.length : 0,
                checkpointsCount: Array.isArray(t.checkpoints) ? t.checkpoints.length : 0
            }));

            return {
                workspaceRoot: path.dirname(chroniclesDir),
                chroniclesDir,
                activeTrack: activeTrack ? {
                    id: activeTrack.id,
                    name: activeTrack.name,
                    status: activeTrack.status,
                    isMainstream: activeTrack.id === mainstreamTrackId,
                    createdAt: activeTrack.createdAt,
                    trackCommitId: activeTrack.trackCommitId
                } : null,
                mainstreamTrackId,
                mainstreamPath,
                tracks: allTracks,
                checkpoints: allCheckpoints
            };
        } catch (e) {
            console.error('[ChronexDiskReader] Failed to parse .chronexed:', e);
            return null;
        }
    }

    public static getFileHistory(chroniclesDir: string, filePath?: string): any[] {
        const logsDir = path.join(chroniclesDir, 'logs');
        const commits: any[] = [];
        const normalizedTarget = filePath ? filePath.replace(/\\/g, '/') : undefined;

        if (fs.existsSync(logsDir)) {
            try {
                const logFiles = fs.readdirSync(logsDir).filter(f => f.endsWith('.json')).sort();
                for (const lf of logFiles) {
                    const content = fs.readFileSync(path.join(logsDir, lf), 'utf8');
                    if (!content.trim()) { continue; }
                    const dailyCommits = JSON.parse(content);
                    if (Array.isArray(dailyCommits)) {
                        for (const commit of dailyCommits) {
                            if (!Array.isArray(commit) || commit.length < 3) { continue; }
                            if (normalizedTarget) {
                                const changes = commit[2] || [];
                                const hasFile = changes.some((c: any) =>
                                    (c[1] && String(c[1]).replace(/\\/g, '/') === normalizedTarget) ||
                                    (c[2] && String(c[2]).replace(/\\/g, '/') === normalizedTarget)
                                );
                                if (hasFile) {
                                    commits.push(commit);
                                }
                            } else {
                                commits.push(commit);
                            }
                        }
                    }
                }
            } catch (e) {
                console.error('[ChronexDiskReader] Error reading logs directory:', e);
            }
        }

        return commits.sort((a, b) => b[0] - a[0]);
    }

    public static parseEntitiesFromContent(chroniclesDir: string, content: string, filePath: string = ''): IParsedEntity[] {
        const parsersPath = path.join(chroniclesDir, 'chronex.parsers.json');
        let config: any = null;
        if (fs.existsSync(parsersPath)) {
            try {
                config = JSON.parse(fs.readFileSync(parsersPath, 'utf8'));
            } catch {
                config = null;
            }
        }
        if (!config) {
            config = {
                imports: {
                    rules: [
                        { id: 'js-import', regex: "import(?:\\s+.*\\s+from\\s+)?['\"]([^'\"]+)['\"]", labelCaptureGroup: 1 },
                        { id: 'python-import', regex: "^(?:from\\s+[\\w.]+\\s+)?import\\s+([\\w., ]+)", labelCaptureGroup: 1 }
                    ]
                },
                classes: {
                    rules: [
                        { id: 'js-class', regex: "class\\s+([\\w$]+)(?:\\s+extends\\s+[\\w$.]+)?", labelCaptureGroup: 1 },
                        { id: 'python-class', regex: "^class\\s+([\\w]+)(?:\\(.*\\))?:", labelCaptureGroup: 1 }
                    ]
                },
                functions: {
                    rules: [
                        { id: 'js-function-keyword', regex: "^\\s*(?:export\\s+)?(?:default\\s+)?(async\\s+)?function\\s*\\*?\\s+([a-zA-Z_$][a-zA-Z0-9_$]*)\\s*\\(", labelCaptureGroup: 2 },
                        { id: 'js-arrow-function-const', regex: "^\\s*(?:export\\s+)?(?:const|let|var)\\s+([a-zA-Z_$][a-zA-Z0-9_$]+)\\s*=\\s*(?:async)?\\s*\\(.*\\)\\s*=>", labelCaptureGroup: 1 },
                        { id: 'js-class-method', regex: "^\\s*(?:public\\s+|private\\s+|protected\\s+)?(?:static\\s+|get\\s+|set\\s+)?(async\\s+)?\\*?\\s*([a-zA-Z_$][a-zA-Z0-9_$]+)\\s*\\(.*\\)\\s*\\{?", labelCaptureGroup: 2 },
                        { id: 'python-def', regex: "^\\s*(async\\s+)?def\\s+([a-zA-Z_][a-zA-Z0-9_]+)\\s*\\(", labelCaptureGroup: 2 }
                    ]
                },
                variables: {
                    rules: [
                        { id: 'js-assignment', regex: "(const|let|var)\\s+([\\w${}, \\[\\]]+)\\s*=", labelCaptureGroup: 2 }
                    ]
                }
            };
        }

        const EXCLUDED_FUNCTION_NAMES = new Set([
            'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'try', 'catch',
            'finally', 'throw', 'return', 'break', 'continue', 'import', 'from',
            'export', 'default', 'class', 'interface', 'extends', 'implements',
            'function', 'var', 'let', 'const', 'new', 'delete', 'typeof', 'instanceof',
            'void', 'this', 'super', 'null', 'undefined', 'true', 'false'
        ]);

        const entityTypes = Object.keys(config);
        const allPatterns: string[] = [];
        for (const et of entityTypes) {
            if (et === 'comments') { continue; }
            const group = config[et];
            if (!group || !Array.isArray(group.rules)) { continue; }
            for (const rule of group.rules) {
                if (rule && typeof rule.regex === 'string') {
                    allPatterns.push(rule.regex);
                }
            }
        }
        const effectiveDeadline = Date.now() + 500;
        const fullLines = content.split('\n');
        const fullCommentInfo = analyzeSourceComments(fullLines, filePath);
        const customMatches = precomputeCustomRuleMatches(allPatterns, fullCommentInfo.map(ci => ci.codeOnlyLine));

        const parseRange = (text: string, startLineNumber: number): IParsedEntity[] => {
            const lines = text.split('\n');
            const rangeCommentInfo = startLineNumber === 1 ? fullCommentInfo : analyzeSourceComments(lines, filePath);
            const isIndentBased = filePath.endsWith('.py');
            const filePrefix = filePath ? `${filePath.replace(/[^a-zA-Z0-9]/g, '_')}_` : '';
            const entities: IParsedEntity[] = [];
            const getIndent = (line: string): number => line.match(/^\s*/)?.[0].length ?? 0;

            const findEntityEnd = (startIndex: number, baseIndent: number): number => {
                if (!isIndentBased) {
                    let braceCount = 0;
                    let inString = false;
                    let inComment = false;
                    for (let idx = startIndex; idx < lines.length; idx++) {
                        const line = lines[idx];
                        let i = 0;
                        while (i < line.length) {
                            const char = line[i];
                            const prevChar = i > 0 ? line[i - 1] : null;
                            if (!inComment && !inString && char === '/' && i + 1 < line.length && line[i + 1] === '/') { break; }
                            if (!inComment && !inString && char === '/' && i + 1 < line.length && line[i + 1] === '*') { inComment = true; i++; continue; }
                            if (inComment && char === '*' && i + 1 < line.length && line[i + 1] === '/') { inComment = false; i++; continue; }
                            if (inComment) { i++; continue; }
                            if ((char === '"' || char === '\'' || char === '`') && (prevChar === null || prevChar !== '\\')) { inString = !inString; }
                            if (!inString) {
                                if (char === '{') { braceCount++; }
                                else if (char === '}') {
                                    braceCount--;
                                    if (braceCount === 0) { return idx; }
                                }
                            }
                            i++;
                        }
                    }
                    return -1;
                } else {
                    let firstBodyLineIndex = -1;
                    for (let j = startIndex + 1; j < lines.length; j++) {
                        if (lines[j].trim() !== '') { firstBodyLineIndex = j; break; }
                    }
                    if (firstBodyLineIndex === -1) { return startIndex; }
                    const bodyIndent = getIndent(lines[firstBodyLineIndex]);
                    if (bodyIndent <= baseIndent) { return startIndex; }
                    for (let j = firstBodyLineIndex + 1; j < lines.length; j++) {
                        if (lines[j].trim() === '') { continue; }
                        if (getIndent(lines[j]) < bodyIndent) {
                            let endLine = j - 1;
                            while (endLine > startIndex && lines[endLine].trim() === '') { endLine--; }
                            return endLine;
                        }
                    }
                    let endLine = lines.length - 1;
                    while (endLine > startIndex && lines[endLine].trim() === '') { endLine--; }
                    return endLine;
                }
            };

            let i = 0;
            while (i < lines.length) {
                if (Date.now() > effectiveDeadline) {
                    break;
                }
                const rawLine = lines[i].trimEnd();
                if (rawLine.length > 4096) {
                    i++;
                    continue;
                }
                const currentLineNumber = startLineNumber + i;
                const globalLineIdx = currentLineNumber - 1;
                const cInfo = rangeCommentInfo[i];

                // Never match code entities inside pure comment lines or let comments swallow code below them
                if (cInfo && cInfo.isPureComment) {
                    const endIdx = Math.max(i, Math.min(lines.length - 1, cInfo.commentBlockEnd));
                    i = endIdx + 1;
                    continue;
                }

                const line = cInfo ? cInfo.codeOnlyLine : rawLine;
                if (!line.trim()) {
                    i++;
                    continue;
                }
                let entityFound = false;

                for (const currentEntityType of entityTypes) {
                    if (currentEntityType === 'comments') { continue; }
                    const group = config[currentEntityType];
                    if (!group || !Array.isArray(group.rules)) { continue; }

                    for (const rule of group.rules) {
                        const match = isBuiltinParserRegex(rule.regex)
                            ? matchBuiltinParserRegex(rule.regex, line)
                            : (customMatches.get(rule.regex)?.get(globalLineIdx) ?? null);
                        if (match) {
                            const label = (match[rule.labelCaptureGroup] || match[0] || '').trim();
                            if (currentEntityType === 'functions' && EXCLUDED_FUNCTION_NAMES.has(label)) {
                                continue;
                            }
                            let closingIndex = i;
                            let signatureEndIndex = i;
                            let openingBraceIndex = -1;

                            if (['classes', 'functions'].includes(currentEntityType)) {
                                if (!isIndentBased) {
                                    const scanLimit = Math.min(lines.length, i + 8);
                                    for (let k = i; k < scanLimit; k++) {
                                        const scanCode = rangeCommentInfo[k] ? rangeCommentInfo[k].codeOnlyLine : lines[k];
                                        const bracePos = scanCode.indexOf('{');
                                        const semiPos = scanCode.indexOf(';');
                                        if (semiPos !== -1 && (bracePos === -1 || semiPos < bracePos)) {
                                            break;
                                        }
                                        if (bracePos !== -1) {
                                            openingBraceIndex = k;
                                            signatureEndIndex = k;
                                            closingIndex = findEntityEnd(k, 0);
                                            break;
                                        }
                                    }
                                } else {
                                    openingBraceIndex = i;
                                    signatureEndIndex = i;
                                    closingIndex = findEntityEnd(i, getIndent(lines[i]));
                                }
                                if (closingIndex === -1 || closingIndex < openingBraceIndex) {
                                    continue;
                                }
                            }

                            const entityContent = lines.slice(i, closingIndex + 1).join('\n');
                            const newEntity: IParsedEntity = {
                                id: `${filePrefix}${currentEntityType}_${label}_${currentLineNumber}`,
                                label,
                                type: currentEntityType === 'classes' ? 'class' : (currentEntityType.endsWith('s') ? currentEntityType.slice(0, -1) : currentEntityType),
                                signature: lines.slice(i, signatureEndIndex + 1).join('\n').trim(),
                                content: entityContent,
                                startLine: currentLineNumber,
                                endLine: startLineNumber + closingIndex,
                                children: []
                            };

                            if (currentEntityType === 'classes' && openingBraceIndex !== -1 && closingIndex > openingBraceIndex) {
                                const bodyContent = lines.slice(openingBraceIndex + 1, closingIndex).join('\n');
                                const bodyStartLine = startLineNumber + (openingBraceIndex + 1);
                                newEntity.children = parseRange(bodyContent, bodyStartLine);
                            }

                            entities.push(newEntity);
                            i = closingIndex + 1;
                            entityFound = true;
                            break;
                        }
                    }
                    if (entityFound) { break; }
                }
                if (!entityFound) { i++; }
            }
            return entities;
        };

        return parseRange(content, 1);
    }

    public static flattenEntities(entities: IParsedEntity[], parentLabel?: string): Array<IParsedEntity & { parentClass?: string }> {
        const result: Array<IParsedEntity & { parentClass?: string }> = [];
        for (const ent of entities) {
            result.push({ ...ent, parentClass: parentLabel });
            if (ent.children && ent.children.length > 0) {
                result.push(...this.flattenEntities(ent.children, ent.label));
            }
        }
        return result;
    }

    public static getIndexedEntityHistory(chroniclesDir: string, filePath: string, entityName: string): any[] {
        const shardsDir = path.join(chroniclesDir, 'indices', 'shards');
        if (!fs.existsSync(shardsDir)) { return []; }
        const normalizedTarget = filePath.replace(/\\/g, '/').toLowerCase();
        const info = this.getWorkspaceInfo(chroniclesDir);
        const trackMap = new Map<string, string>();
        for (const t of info?.tracks || []) {
            trackMap.set(t.id, t.name);
        }

        try {
            const shardFiles = fs.readdirSync(shardsDir).filter(f => f.endsWith('.json'));
            for (const sf of shardFiles) {
                const shard = JSON.parse(fs.readFileSync(path.join(shardsDir, sf), 'utf8'));
                if (!shard.filePath) { continue; }
                if (normalizedTarget && shard.filePath.replace(/\\/g, '/').toLowerCase() !== normalizedTarget) {
                    continue;
                }
                const entities = Object.values(shard.entities || {}) as any[];
                for (const rec of entities) {
                    const nameMatch = Array.isArray(rec.names) && rec.names.some((n: any) => n.name === entityName || n.name.includes(entityName));
                    const sigMatch = Array.isArray(rec.versions) && rec.versions.some((v: any) => v.signature && v.signature.includes(entityName));
                    if (nameMatch || sigMatch) {
                        return (rec.versions || []).map((v: any) => ({
                            timestamp: v.timestamp,
                            trackId: v.trackId,
                            trackName: trackMap.get(v.trackId) || v.trackId,
                            changeType: v.changeType,
                            startLine: v.startLine,
                            signature: v.signature
                        }));
                    }
                }
            }
        } catch (e) {
            console.error('[ChronexDiskReader] Failed to read shards:', e);
        }
        return [];
    }

    public static getWorkshopSummary(workspaceRoot: string): any {
        const configPath = path.join(workspaceRoot, '.chronex');
        if (!fs.existsSync(configPath)) {
            return { workshop: null };
        }
        try {
            const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
            if (!config.workshop) {
                return { workshop: null };
            }
            const parseChecklist = (txt: string) => {
                const lines = txt.split(/\r?\n/);
                let checked = 0;
                let unchecked = 0;
                for (const l of lines) {
                    if (/^\s*-\s*\[x\]/i.test(l)) { checked++; }
                    else if (/^\s*-\s*\[\s\]/.test(l)) { unchecked++; }
                }
                return { total: checked + unchecked, checked, unchecked };
            };
            const formatNode = (node: any): any => {
                const prefix = String(node.id || '').split('-')[0];
                const parsedTs = parseInt(prefix, 10);
                const createdAt = node.createdAt || (!isNaN(parsedTs) && parsedTs > 1000000000000 ? parsedTs : null);
                const files = (node.content || [])
                    .filter((c: any) => c.type === 'link')
                    .map((l: any) => {
                        const safe = resolveSafeWorkspacePath(workspaceRoot, l.path);
                        return {
                            id: l.id,
                            path: String(l.path).replace(/\\/g, '/'),
                            existsOnDisk: safe ? fs.existsSync(safe.absPath) : false
                        };
                    });
                const notes = (node.content || [])
                    .filter((c: any) => c.type === 'note')
                    .map((n: any) => {
                        const safe = resolveSafeWorkshopNotePath(workspaceRoot, n.filePath);
                        const cl = safe && fs.existsSync(safe.absPath)
                            ? parseChecklist(fs.readFileSync(safe.absPath, 'utf8'))
                            : { total: 0, checked: 0, unchecked: 0 };
                        return {
                            id: n.id,
                            title: n.title,
                            filePath: String(n.filePath).replace(/\\/g, '/'),
                            checklist: cl
                        };
                    });
                return {
                    id: node.id,
                    name: node.name,
                    createdAt,
                    description: node.description || null,
                    trackId: node.trackId || null,
                    trackName: node.trackName || null,
                    color: node.color || null,
                    filesCount: files.length,
                    notesCount: notes.length,
                    files,
                    notes,
                    workbenches: (node.groups || []).map(formatNode)
                };
            };
            return { workshop: formatNode(config.workshop) };
        } catch {
            return { workshop: null };
        }
    }

    public static readNoteOnDisk(workspaceRoot: string, params: { noteId?: string; title?: string }): any {
        const configPath = path.join(workspaceRoot, '.chronex');
        if (!fs.existsSync(configPath)) {
            throw new Error('No .chronex config found in workspace.');
        }
        const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        if (!config.workshop) {
            throw new Error('Workshop is empty.');
        }
        const search = (node: any): any => {
            for (const item of node.content || []) {
                if (item.type === 'note') {
                    if (params.noteId && item.id === params.noteId) { return { note: item, wb: node }; }
                    if (params.title && String(item.title).toLowerCase() === params.title.toLowerCase()) { return { note: item, wb: node }; }
                }
            }
            for (const g of node.groups || []) {
                const found = search(g);
                if (found) { return found; }
            }
            return null;
        };
        const found = search(config.workshop);
        if (!found) {
            throw new Error(`Note "${params.noteId || params.title || ''}" not found.`);
        }
        const safe = resolveSafeWorkshopNotePath(workspaceRoot, found.note.filePath);
        if (!safe) {
            throw new Error(`Note path "${found.note.filePath}" must be a .md file inside .workshop/notes/.`);
        }
        const content = fs.existsSync(safe.absPath) ? fs.readFileSync(safe.absPath, 'utf8') : '';
        return {
            noteId: found.note.id,
            title: found.note.title,
            workbenchId: found.wb.id,
            workbenchName: found.wb.name,
            filePath: String(found.note.filePath).replace(/\\/g, '/'),
            content
        };
    }

    public static listUntrackedFilesOnDisk(
        workspaceRoot: string,
        chroniclesDir: string,
        options?: { limit?: number; offset?: number; pathPrefix?: string }
    ): any {
        const rawLimit = typeof options?.limit === 'number' && options.limit > 0 ? options.limit : 50;
        const limit = Math.min(rawLimit, 200);
        const offset = typeof options?.offset === 'number' && options.offset >= 0 ? options.offset : 0;
        const prefix = typeof options?.pathPrefix === 'string' ? options.pathPrefix.trim().replace(/\\/g, '/').toLowerCase() : undefined;

        const info = this.getWorkspaceInfo(chroniclesDir);
        const activeTrack = info?.activeTrack;
        const trackedSet = new Set(
            activeTrack && activeTrack.files
                ? activeTrack.files.filter((f: any) => f.status !== 'deleted').map((f: any) => String(f.path).replace(/\\/g, '/'))
                : []
        );

        const binaryExtensions = new Set([
            '.png', '.jpg', '.jpeg', '.gif', '.ico', '.bin', '.exe', '.dll', '.so', '.dylib',
            '.zip', '.tar', '.gz', '.7z', '.rar', '.pdf', '.woff', '.woff2', '.ttf', '.eot',
            '.mp3', '.mp4', '.avi', '.mov', '.dat', '.dict', '.pyc', '.class', '.wasm', '.pak'
        ]);

        const allResults: Array<{ path: string; size: number; mtime: number }> = [];

        const scan = (dir: string) => {
            try {
                const entries = fs.readdirSync(dir, { withFileTypes: true });
                for (const entry of entries) {
                    const full = path.join(dir, entry.name);
                    const rel = path.relative(workspaceRoot, full).replace(/\\/g, '/');

                    if (
                        entry.name.startsWith('.') ||
                        entry.name === 'node_modules' ||
                        isChronexInternalPath(rel) ||
                        rel.startsWith('.git') ||
                        rel.startsWith('.vscode') ||
                        isSensitiveSecretPath(rel)
                    ) {
                        continue;
                    }

                    if (entry.isDirectory()) {
                        scan(full);
                    } else if (entry.isFile()) {
                        const ext = path.extname(entry.name).toLowerCase();
                        if (binaryExtensions.has(ext)) {
                            continue;
                        }
                        if (prefix && !rel.toLowerCase().startsWith(prefix) && !rel.toLowerCase().includes(prefix)) {
                            continue;
                        }
                        if (!trackedSet.has(rel)) {
                            try {
                                const st = fs.statSync(full);
                                if (st.size <= 5 * 1024 * 1024) {
                                    allResults.push({ path: rel, size: st.size, mtime: Math.round(st.mtimeMs) });
                                }
                            } catch {}
                        }
                    }
                }
            } catch {}
        };

        scan(workspaceRoot);

        const total = allResults.length;
        const paginated = allResults.slice(offset, offset + limit);
        const hasMore = offset + limit < total;

        return {
            totalUntracked: total,
            total,
            limit,
            offset,
            hasMore,
            untracked: paginated
        };
    }

    public static trackFilesOnDisk(workspaceRoot: string, chroniclesDir: string, paths: string[]): any {
        return withChroniclesLock(chroniclesDir, () => this._trackFilesOnDiskUnlocked(workspaceRoot, chroniclesDir, paths));
    }

    private static _trackFilesOnDiskUnlocked(workspaceRoot: string, chroniclesDir: string, paths: string[]): any {
        const indexPath = path.join(chroniclesDir, '.chronexed');
        if (!fs.existsSync(indexPath)) {
            throw new Error('Chronex database (.chronexed) not found.');
        }

        const rootTrack = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
        const activeTrack = this.findActiveTrack(rootTrack) || rootTrack;

        if (!activeTrack.files) {
            activeTrack.files = [];
        }

        const tracked: string[] = [];
        const skipped: Array<{ path: string; reason: string }> = [];

        const deltasDir = path.join(chroniclesDir, 'deltas');
        const logsDir = path.join(chroniclesDir, 'logs');
        fs.mkdirSync(deltasDir, { recursive: true });
        fs.mkdirSync(logsDir, { recursive: true });

        const baseTimestamp = Date.now();
        const pendingCommits: any[] = [];

        for (let i = 0; i < paths.length; i++) {
            const inputPath = paths[i];
            if (!inputPath || typeof inputPath !== 'string') {
                continue;
            }

            const safe = resolveSafeWorkspacePath(workspaceRoot, inputPath);
            if (!safe) {
                skipped.push({ path: inputPath, reason: 'Path is outside workspace root or escapes via symlink.' });
                continue;
            }
            const { absPath, relPath: rel, realRelPath } = safe;
            if (isChronexInternalPath(rel) || isChronexInternalPath(realRelPath)) {
                skipped.push({ path: rel, reason: 'Chronex internal metadata (.chronex, .chronicles, .workshop) is excluded by default.' });
                continue;
            }
            if (isSensitiveSecretPath(rel) || isSensitiveSecretPath(realRelPath)) {
                skipped.push({ path: rel, reason: 'Sensitive secret/credential file is excluded by default.' });
                continue;
            }

            const readRes = readTrackableFile(absPath);
            if (!readRes.ok) {
                skipped.push({ path: rel, reason: readRes.reason });
                continue;
            }

            try {
                const contentOnDisk = readRes.buffer.toString('utf8');
                const prevContent = this.getFileContentBeforeTrackingOnDisk(chroniclesDir, activeTrack.id, rel);

                const ts = baseTimestamp;
                if (prevContent !== null) {
                    if (prevContent !== contentOnDisk) {
                        // File has prior lineage and was modified before tracking
                        // 1. Baseline commit with prevContent
                        const baseChunk = this.writeChunkOnDisk(chroniclesDir, rel, prevContent);
                        pendingCommits.push([ts, activeTrack.id, [['MODIFY', rel, baseChunk[0], baseChunk[1], baseChunk[2]]]]);

                        // 2. Modification commit with cdiff patch
                        const patch = CdiffService.createPatch(prevContent, contentOnDisk, CdiffOptions);
                        const modChunk = this.writeChunkOnDisk(chroniclesDir, rel, patch, true);
                        pendingCommits.push([ts + 1, activeTrack.id, [['MODIFY', rel, modChunk[0], modChunk[1], modChunk[2]]]]);
                    } else {
                        // Unmodified from parent
                        const baseChunk = this.writeChunkOnDisk(chroniclesDir, rel, prevContent, false);
                        pendingCommits.push([ts, activeTrack.id, [['MODIFY', rel, baseChunk[0], baseChunk[1], baseChunk[2]]]]);
                    }
                } else {
                    // Completely new file
                    const chunk = this.writeChunkOnDisk(chroniclesDir, rel, contentOnDisk, false);
                    pendingCommits.push([ts, activeTrack.id, [['MODIFY', rel, chunk[0], chunk[1], chunk[2]]]]);
                }

                const existingFile = activeTrack.files.find((f: any) => f.path === rel);
                if (existingFile) {
                    existingFile.status = 'present';
                    existingFile.lastCommitTimestamp = ts + 1;
                    existingFile.commitCount = (existingFile.commitCount || 1) + 1;
                } else {
                    activeTrack.files.push({
                        path: rel,
                        status: 'present',
                        firstCommitTimestamp: ts,
                        lastCommitTimestamp: ts,
                        commitCount: 1
                    });
                }
                tracked.push(rel);
            } catch (err: any) {
                skipped.push({ path: rel, reason: err.message || String(err) });
            }
        }

        if (pendingCommits.length > 0) {
            const today = new Date(baseTimestamp).toISOString().split('T')[0];
            const logPath = path.join(logsDir, `${today}.json`);
            let dailyLog: any[] = [];
            if (fs.existsSync(logPath)) {
                try { dailyLog = JSON.parse(fs.readFileSync(logPath, 'utf8')); } catch {}
            }
            dailyLog.push(...pendingCommits);
            writeFileAtomic(logPath, JSON.stringify(dailyLog, null, 2), 'utf8');
            writeFileAtomic(indexPath, JSON.stringify(rootTrack, null, 4), 'utf8');
        }

        return { tracked, skipped };
    }

    public static commitChangesOnDisk(
        workspaceRoot: string,
        chroniclesDir: string,
        params?: { paths?: string[]; message?: string; source?: 'ai' | 'human' }
    ): {
        committed: Array<{ path: string; bytesBefore: number; bytesAfter: number; commitId: string }>;
        skipped: Array<{ path: string; reason: string }>;
        commitId: string | null;
        trackId: string | null;
    } {
        return withChroniclesLock(chroniclesDir, () => this._commitChangesOnDiskUnlocked(workspaceRoot, chroniclesDir, params));
    }

    private static _commitChangesOnDiskUnlocked(
        workspaceRoot: string,
        chroniclesDir: string,
        params?: { paths?: string[]; message?: string; source?: 'ai' | 'human' }
    ): {
        committed: Array<{ path: string; bytesBefore: number; bytesAfter: number; commitId: string }>;
        skipped: Array<{ path: string; reason: string }>;
        commitId: string | null;
        trackId: string | null;
    } {
        const indexPath = path.join(chroniclesDir, '.chronexed');
        if (!fs.existsSync(indexPath)) {
            throw new Error('Chronex database (.chronexed) not found.');
        }

        const rootTrack = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
        const activeTrack = this.findActiveTrack(rootTrack) || rootTrack;

        if (!activeTrack.files) {
            activeTrack.files = [];
        }

        const committed: Array<{ path: string; bytesBefore: number; bytesAfter: number; commitId: string }> = [];
        const skipped: Array<{ path: string; reason: string }> = [];

        let targetPaths: string[] = [];
        if (Array.isArray(params?.paths) && params.paths.length > 0) {
            targetPaths = params.paths.map(p => p.replace(/\\/g, '/'));
        } else {
            targetPaths = activeTrack.files
                .filter((f: any) => f.status !== 'deleted')
                .map((f: any) => String(f.path).replace(/\\/g, '/'));
        }

        const maxPrevTs = activeTrack.files.reduce(
            (max: number, f: any) => Math.max(max, Number(f.lastCommitTimestamp || 0)),
            0
        );
        const timestamp = Math.max(Date.now(), maxPrevTs + 1);
        const changes: any[] = [];

        for (const inputPath of targetPaths) {
            const safe = resolveSafeWorkspacePath(workspaceRoot, inputPath);
            if (!safe) {
                skipped.push({ path: inputPath, reason: 'Path is outside workspace root or escapes via symlink.' });
                continue;
            }
            const { absPath, relPath: rel, realRelPath } = safe;
            if (isChronexInternalPath(rel) || isChronexInternalPath(realRelPath)) {
                skipped.push({ path: rel, reason: 'Chronex internal metadata (.chronex, .chronicles, .workshop) is excluded by default.' });
                continue;
            }
            if (isSensitiveSecretPath(rel) || isSensitiveSecretPath(realRelPath)) {
                skipped.push({ path: rel, reason: 'Sensitive secret/credential file is excluded by default.' });
                continue;
            }

            const trackedEntry = activeTrack.files.find((f: any) => f.path === rel);
            if (!trackedEntry || trackedEntry.status === 'deleted') {
                skipped.push({ path: rel, reason: 'File is not tracked in active track' });
                continue;
            }

            if (!fs.existsSync(absPath)) {
                // Record deletion
                const lastContent = this.reconstructFileOnDisk(chroniclesDir, activeTrack.id, rel);
                const bytesBefore = lastContent ? Buffer.byteLength(lastContent, 'utf8') : 0;
                changes.push(['DELETE', rel, 1, 0, 0]);
                trackedEntry.status = 'deleted';
                trackedEntry.lastCommitTimestamp = timestamp;
                committed.push({
                    path: rel,
                    bytesBefore,
                    bytesAfter: 0,
                    commitId: `${timestamp}-1`
                });
                continue;
            }

            try {
                const readRes = readTrackableFile(absPath);
                if (!readRes.ok) {
                    skipped.push({ path: rel, reason: readRes.reason });
                    continue;
                }
                const contentOnDisk = readRes.buffer.toString('utf8');
                const lastContent = this.reconstructFileOnDisk(chroniclesDir, activeTrack.id, rel);

                if (lastContent !== null && lastContent === contentOnDisk) {
                    skipped.push({ path: rel, reason: 'no_changes' });
                    continue;
                }

                const bytesBefore = lastContent !== null ? Buffer.byteLength(lastContent, 'utf8') : 0;
                const bytesAfter = Buffer.byteLength(contentOnDisk, 'utf8');

                let chunkData: [number, number, number];
                if (lastContent === null) {
                    chunkData = this.writeChunkOnDisk(chroniclesDir, rel, contentOnDisk, false);
                } else {
                    const patch = CdiffService.createPatch(lastContent, contentOnDisk, CdiffOptions);
                    if (patch.length === 0) {
                        skipped.push({ path: rel, reason: 'no_changes' });
                        continue;
                    }
                    chunkData = this.writeChunkOnDisk(chroniclesDir, rel, patch, true);
                }
                changes.push(['MODIFY', rel, chunkData[0], chunkData[1], chunkData[2]]);

                trackedEntry.status = 'present';
                trackedEntry.lastCommitTimestamp = timestamp;
                trackedEntry.commitCount = (trackedEntry.commitCount || 1) + 1;

                committed.push({
                    path: rel,
                    bytesBefore,
                    bytesAfter,
                    commitId: `${timestamp}-${chunkData[0]}`
                });
            } catch (err: any) {
                skipped.push({ path: rel, reason: err.message || String(err) });
            }
        }

        let commitId: string | null = null;
        if (changes.length > 0) {
            const commit = [timestamp, activeTrack.id, changes];
            const logsDir = path.join(chroniclesDir, 'logs');
            fs.mkdirSync(logsDir, { recursive: true });
            const today = new Date(timestamp).toISOString().split('T')[0];
            const logPath = path.join(logsDir, `${today}.json`);
            let dailyLog: any[] = [];
            if (fs.existsSync(logPath)) {
                try { dailyLog = JSON.parse(fs.readFileSync(logPath, 'utf8')); } catch {}
            }
            dailyLog.push(commit);
            writeFileAtomic(logPath, JSON.stringify(dailyLog, null, 2), 'utf8');
            writeFileAtomic(indexPath, JSON.stringify(rootTrack, null, 4), 'utf8');
            commitId = `${timestamp}`;
        }

        return {
            committed,
            skipped,
            commitId,
            trackId: activeTrack.id
        };
    }

    public static createFileOnDisk(workspaceRoot: string, chroniclesDir: string, relPath: string, content: string): any {
        const safe = resolveSafeWorkspacePath(workspaceRoot, relPath);
        if (!safe || !safe.relPath) {
            throw new Error('Path is outside workspace root or escapes via symlink.');
        }
        const { absPath, relPath: rel, realRelPath } = safe;

        const protectedReason = getProtectedControlPathReason(rel, { blockIdeConfig: true })
            || getProtectedControlPathReason(realRelPath, { blockIdeConfig: true });
        if (protectedReason) {
            throw new Error(`Refused to create protected control file "${rel}": ${protectedReason}`);
        }
        if (isSensitiveSecretPath(rel) || isSensitiveSecretPath(realRelPath)) {
            throw new Error(`Refused to create sensitive secret/credential file via chronex_create_file: "${rel}".`);
        }
        if (fs.existsSync(absPath)) {
            throw new Error(`File "${rel}" already exists. chronex_create_file does not overwrite existing files.`);
        }
        if (typeof content !== 'string') {
            throw new Error('File content must be a string.');
        }
        if (content.includes('\0')) {
            throw new Error('Refused to write binary NUL bytes via chronex_create_file.');
        }
        const byteLen = Buffer.byteLength(content, 'utf8');
        if (byteLen > MAX_TRACKED_FILE_BYTES) {
            throw new Error('File content exceeds 5MB limit.');
        }

        writeFileAtomic(absPath, content, 'utf8');

        const trackRes = this.trackFilesOnDisk(workspaceRoot, chroniclesDir, [rel]);
        return {
            success: true,
            path: rel,
            bytesWritten: byteLen,
            trackingResult: trackRes
        };
    }

    public static untrackFilesOnDisk(workspaceRoot: string, chroniclesDir: string, paths: string[]): any {
        return withChroniclesLock(chroniclesDir, () => {
            const indexPath = path.join(chroniclesDir, '.chronexed');
            if (!fs.existsSync(indexPath)) {
                throw new Error('Chronex database (.chronexed) not found.');
            }

            const rootTrack = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
            const activeTrack = this.findActiveTrack(rootTrack) || rootTrack;

            if (!activeTrack.files) {
                return { untracked: [], notFound: paths };
            }

            const untracked: string[] = [];
            const notFound: string[] = [];

            for (const inputPath of paths) {
                const safe = resolveSafeWorkspacePath(workspaceRoot, inputPath);
                if (!safe) {
                    notFound.push(String(inputPath));
                    continue;
                }
                const rel = safe.relPath;

                const idx = activeTrack.files.findIndex((f: any) => String(f.path).replace(/\\/g, '/') === rel);
                if (idx !== -1) {
                    activeTrack.files.splice(idx, 1);
                    untracked.push(rel);
                } else {
                    notFound.push(rel);
                }
            }

            if (untracked.length > 0) {
                writeFileAtomic(indexPath, JSON.stringify(rootTrack, null, 4), 'utf8');
            }

            return { untracked, notFound };
        });
    }

    public static setMainstreamTrackOnDisk(chroniclesDir: string, trackQuery: string): { success: boolean; mainstreamTrackId?: string; mainstreamTrackName?: string; mainstreamPath?: Array<{ id: string; name: string }>; error?: string } {
        return withChroniclesLock(chroniclesDir, () => {
            const indexPath = path.join(chroniclesDir, '.chronexed');
            if (!fs.existsSync(indexPath)) {
                return { success: false, error: 'No .chronexed index file found.' };
            }
            try {
                const raw = fs.readFileSync(indexPath, 'utf8');
                const rootTrack = JSON.parse(raw);
                const allTracks: any[] = [];
                const collect = (t: any) => {
                    if (!t) { return; }
                    allTracks.push(t);
                    if (Array.isArray(t.tracks)) {
                        for (const c of t.tracks) { collect(c); }
                    }
                };
                collect(rootTrack);

                const target = allTracks.find(t => t.id === trackQuery || (typeof t.name === 'string' && t.name.toLowerCase() === trackQuery.toLowerCase()));
                if (!target) {
                    return { success: false, error: `Track "${trackQuery}" not found.` };
                }
                if (target.status === 'archived') {
                    return { success: false, error: `Track "${target.name}" (${target.id}) is archived and cannot be marked as Mainstream.` };
                }

                for (const t of allTracks) {
                    t.isMainstream = false;
                }
                target.isMainstream = true;

                writeFileAtomic(indexPath, JSON.stringify(rootTrack, null, 4), 'utf8');

                const mainstreamPath: Array<{ id: string; name: string }> = [];
                let curr: any = target;
                while (curr) {
                    mainstreamPath.unshift({ id: curr.id, name: curr.name });
                    curr = curr.parentId ? allTracks.find(x => x.id === curr.parentId) : null;
                }

                return {
                    success: true,
                    mainstreamTrackId: target.id,
                    mainstreamTrackName: target.name,
                    mainstreamPath
                };
            } catch (e: any) {
                return { success: false, error: e.message };
            }
        });
    }

    public static getQuickAccessTracksOnDisk(chroniclesDir: string): any[] {
        const indexPath = path.join(chroniclesDir, '.chronexed');
        if (!fs.existsSync(indexPath)) { return []; }
        try {
            const root = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
            return Array.isArray(root.quickAccess) ? root.quickAccess : [];
        } catch {
            return [];
        }
    }

    public static pinTrackOnDisk(chroniclesDir: string, trackId: string, aliasName?: string): any {
        return withChroniclesLock(chroniclesDir, () => {
            const indexPath = path.join(chroniclesDir, '.chronexed');
            if (!fs.existsSync(indexPath)) { throw new Error('.chronexed not found.'); }
            const root = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
            const track = this.findTrackById(root, trackId);
            if (!track) { throw new Error(`Track "${trackId}" not found.`); }
            if (!Array.isArray(root.quickAccess)) { root.quickAccess = []; }
            const existing = root.quickAccess.find((p: any) => p.trackId === trackId);
            if (existing) {
                if (aliasName) { existing.aliasName = aliasName.trim(); }
            } else {
                root.quickAccess.push({
                    trackId,
                    aliasName: aliasName ? aliasName.trim() : undefined,
                    createdAt: Date.now()
                });
            }
            writeFileAtomic(indexPath, JSON.stringify(root, null, 4), 'utf8');
            return { success: true, trackId, aliasName, pinnedTracks: root.quickAccess };
        });
    }

    public static unpinTrackOnDisk(chroniclesDir: string, trackId: string): any {
        return withChroniclesLock(chroniclesDir, () => {
            const indexPath = path.join(chroniclesDir, '.chronexed');
            if (!fs.existsSync(indexPath)) { throw new Error('.chronexed not found.'); }
            const root = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
            if (!Array.isArray(root.quickAccess)) { root.quickAccess = []; }
            root.quickAccess = root.quickAccess.filter((p: any) => p.trackId !== trackId);
            writeFileAtomic(indexPath, JSON.stringify(root, null, 4), 'utf8');
            return { success: true, trackId, pinnedTracks: root.quickAccess };
        });
    }

    /**
     * Verifies integrity of `.chronexed`, all daily log files (`logs/*.json`),
     * and every referenced chunk offset/length in `deltas/`.
     */
    public static verifyStorageOnDisk(chroniclesDir: string): {
        ok: boolean;
        tracksChecked: number;
        logFilesChecked: number;
        commitsChecked: number;
        chunkRefsChecked: number;
        issues: Array<{ severity: 'error' | 'warning'; file: string; message: string }>;
    } {
        const issues: Array<{ severity: 'error' | 'warning'; file: string; message: string }> = [];
        let tracksChecked = 0;
        let logFilesChecked = 0;
        let commitsChecked = 0;
        let chunkRefsChecked = 0;

        // 1. Verify .chronexed index
        const indexPath = path.join(chroniclesDir, '.chronexed');
        if (!fs.existsSync(indexPath)) {
            issues.push({ severity: 'error', file: '.chronexed', message: 'Missing .chronexed index file.' });
        } else {
            try {
                const root = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
                const walk = (t: any) => {
                    if (!t || typeof t !== 'object') { return; }
                    if (!t.id || !t.name) {
                        issues.push({ severity: 'error', file: '.chronexed', message: 'Track entry missing required id or name.' });
                    }
                    tracksChecked++;
                    if (Array.isArray(t.tracks)) {
                        for (const c of t.tracks) { walk(c); }
                    }
                };
                walk(root);
            } catch (err: any) {
                issues.push({ severity: 'error', file: '.chronexed', message: `Invalid JSON: ${err.message}` });
            }
        }

        // 2. Verify daily logs and all chunk references
        const logsDir = resolveSafeSubpath(chroniclesDir, 'logs');
        const deltasRoot = resolveSafeSubpath(chroniclesDir, 'deltas');
        if (!logsDir) {
            issues.push({ severity: 'error', file: 'logs', message: 'logs directory escapes chronicles root via symlink.' });
        }
        if (!deltasRoot) {
            issues.push({ severity: 'error', file: 'deltas', message: 'deltas directory escapes chronicles root via symlink.' });
        }
        const chunkSizeCache = new Map<string, number | null>();

        if (logsDir && fs.existsSync(logsDir)) {
            const logFiles = fs.readdirSync(logsDir).filter(f => f.endsWith('.json')).sort();
            for (const lf of logFiles) {
                logFilesChecked++;
                const fullLog = resolveSafeSubpath(logsDir, lf);
                if (!fullLog) {
                    issues.push({ severity: 'error', file: `logs/${lf}`, message: 'Log file escapes logs directory via symlink.' });
                    continue;
                }
                let commits: any[];
                try {
                    const raw = fs.readFileSync(fullLog, 'utf8');
                    commits = raw.trim() ? JSON.parse(raw) : [];
                    if (!Array.isArray(commits)) {
                        issues.push({ severity: 'error', file: `logs/${lf}`, message: 'Log file root is not an array.' });
                        continue;
                    }
                } catch (err: any) {
                    issues.push({ severity: 'error', file: `logs/${lf}`, message: `Corrupted JSON: ${err.message}` });
                    continue;
                }

                for (const commit of commits) {
                    commitsChecked++;
                    if (!Array.isArray(commit) || commit.length < 3 || !Array.isArray(commit[2])) {
                        issues.push({ severity: 'warning', file: `logs/${lf}`, message: 'Malformed commit tuple.' });
                        continue;
                    }
                    for (const change of commit[2]) {
                        if (!Array.isArray(change) || change[0] !== 'MODIFY' || change.length < 5) {
                            continue;
                        }
                        chunkRefsChecked++;
                        const relPath = String(change[1] || '').replace(/\\/g, '/');
                        const chunkNum = change[2];
                        const offset = Number(change[3]);
                        const length = Number(change[4]);
                        const chunkFile = typeof chunkNum === 'number'
                            ? `${String(chunkNum).padStart(4, '0')}.chunk`
                            : String(chunkNum);
                        const chunkPath = deltasRoot ? resolveSafeSubpath(deltasRoot, relPath, chunkFile) : null;
                        if (!chunkPath) {
                            issues.push({ severity: 'error', file: `logs/${lf}`, message: `Unsafe chunk path reference: ${relPath}/${chunkFile}` });
                            continue;
                        }
                        let fileSize = chunkSizeCache.get(chunkPath);
                        if (fileSize === undefined) {
                            fileSize = fs.existsSync(chunkPath) ? fs.statSync(chunkPath).size : null;
                            chunkSizeCache.set(chunkPath, fileSize);
                        }
                        if (fileSize === null) {
                            issues.push({ severity: 'error', file: `deltas/${relPath}/${chunkFile}`, message: 'Referenced chunk file is missing.' });
                        } else if (offset < 0 || length < 0 || offset + length > fileSize) {
                            issues.push({
                                severity: 'error',
                                file: `deltas/${relPath}/${chunkFile}`,
                                message: `Chunk range [${offset}..${offset + length}] exceeds file size (${fileSize} bytes).`
                            });
                        }
                    }
                }
            }
        }

        return {
            ok: issues.filter(i => i.severity === 'error').length === 0,
            tracksChecked,
            logFilesChecked,
            commitsChecked,
            chunkRefsChecked,
            issues
        };
    }
}
