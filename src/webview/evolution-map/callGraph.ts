// src/webview/evolution-map/callGraph.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

export interface ICallFlowEntityInput {
    label: string;
    type?: string;
    signature?: string;
    content?: string;
    startLine?: number;
    endLine?: number;
    changeType?: string;
    children?: ICallFlowEntityInput[];
}

export interface ICallFlowFileInput {
    filePath: string;
    entities?: ICallFlowEntityInput[];
}

export interface ICallFlowOptions {
    direction?: 'both' | 'callers' | 'callees';
    maxDepth?: number;
}

export interface ICallFlowNodeInfo {
    key: string;
    filePath: string;
    entityIndex: number;
    entityPath: string;
    parentClassName?: string;
    name: string;
    label: string;
    type: string;
    role: 'target' | 'caller' | 'callee' | 'both';
    depth: number;
    order?: number;
    count: number;
    viaSymbol?: string;
}

export interface ICallFlowEdge {
    fromKey: string;
    toKey: string;
    role: 'caller' | 'callee';
    order?: number;
    count: number;
    kind: 'call' | 'ref';
}

export interface ICallFlowResult {
    targetKey: string;
    targetName: string;
    targetFilePath: string;
    targetEntityIndex: number;
    targetEntityPath: string;
    nodes: Record<string, ICallFlowNodeInfo>;
    callers: ICallFlowNodeInfo[];
    callees: ICallFlowNodeInfo[];
    edges: ICallFlowEdge[];
    filePaths: string[];
}

/**
 * Self-contained AST-entity Call & Dependency Flow analyzer.
 * Designed to be both directly callable in Node/tests AND serialized into the
 * Evolution Map webview via `buildCallFlowGraph.toString()`.
 */
export function buildCallFlowGraph(
    files: ICallFlowFileInput[],
    targetFilePath: string,
    targetEntityRef: number | string,
    options?: ICallFlowOptions
): ICallFlowResult | null {
    const direction = (options && options.direction) || 'both';
    const maxDepth = Math.max(1, Math.min(4, (options && options.maxDepth) || 1));

    const KEYWORDS = new Set([
        // Control flow & language keywords
        'if', 'else', 'elif', 'for', 'while', 'do', 'switch', 'case', 'default', 'try', 'catch', 'finally',
        'throw', 'return', 'break', 'continue', 'import', 'from', 'export', 'as', 'class', 'extends',
        'implements', 'interface', 'type', 'enum', 'function', 'async', 'await', 'var', 'let', 'const',
        'new', 'delete', 'typeof', 'instanceof', 'void', 'this', 'super', 'null', 'undefined', 'true',
        'false', 'True', 'False', 'None', 'in', 'of', 'with', 'yield', 'static', 'public', 'private',
        'protected', 'readonly', 'get', 'set', 'constructor', 'def', 'self', 'cls', 'pass', 'none',
        'and', 'or', 'not', 'is', 'lambda', 'global', 'nonlocal', 'assert', 'raise', 'except', 'del',
        'fn', 'pub', 'mut', 'struct', 'impl', 'trait', 'match', 'loop', 'mod', 'use', 'crate', 'func',
        'package', 'go', 'defer', 'chan', 'select', 'range', 'map',
        // Python & JS/TS built-in types and stdlib functions
        'int', 'str', 'string', 'bool', 'boolean', 'float', 'bytes', 'bytearray', 'memoryview',
        'list', 'dict', 'tuple', 'set', 'frozenset', 'complex', 'object', 'any', 'unknown', 'never',
        'number', 'symbol', 'bigint', 'len', 'print', 'open', 'enumerate', 'zip', 'sorted', 'reversed',
        'min', 'max', 'sum', 'abs', 'round', 'pow', 'divmod', 'isinstance', 'issubclass', 'hasattr',
        'getattr', 'setattr', 'delattr', 'id', 'repr', 'hash', 'iter', 'next', 'all', 'chr', 'ord',
        'hex', 'bin', 'oct', 'format', 'input', 'property', 'staticmethod', 'classmethod', 'callable',
        'Exception', 'BaseException', 'ValueError', 'TypeError', 'KeyError', 'RuntimeError', 'OSError',
        'IOError', 'IndexError', 'AttributeError', 'StopIteration', 'NotImplementedError', 'AssertionError',
        'Array', 'Object', 'String', 'Number', 'Boolean', 'Map', 'Set', 'WeakMap', 'WeakSet', 'Promise',
        'Error', 'RegExp', 'Date', 'Math', 'JSON', 'Buffer', 'Uint8Array', 'URL', 'Symbol', 'Proxy',
        'Reflect', 'console', 'window', 'document', 'globalThis', 'process', 'require', 'module', 'exports',
        'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'setTimeout', 'clearTimeout', 'setInterval',
        'clearInterval', 'requestAnimationFrame', 'fetch', 'encodeURIComponent', 'decodeURIComponent',
        // Ultra-common built-in methods / dunder methods
        '__init__', '__str__', '__repr__', '__len__', '__eq__', '__ne__', '__lt__', '__gt__',
        '__hash__', '__enter__', '__exit__', '__call__', '__getitem__', '__setitem__', '__contains__',
        'log', 'warn', 'error', 'info', 'debug', 'length', 'size', 'push', 'pop', 'shift', 'unshift',
        'slice', 'splice', 'join', 'split', 'strip', 'lstrip', 'rstrip', 'trim', 'lower', 'upper',
        'startswith', 'endswith', 'replace', 'test', 'forEach', 'filter', 'reduce', 'some', 'every',
        'find', 'includes', 'indexOf', 'keys', 'values', 'items', 'entries', 'assign', 'stringify',
        'parse', 'then', 'resolve', 'reject', 'toString', 'valueOf', 'has', 'add', 'clear', 'append',
        'extend', 'remove', 'copy', 'update', 'close', 'read', 'write', 'encode', 'decode',
        // Common Python/JS stdlib module names that should not be mistaken for project call targets
        'time', 'os', 'sys', 're', 'json', 'math', 'hashlib', 'struct', 'threading', 'asyncio',
        'logging', 'typing', 'pathlib', 'collections', 'itertools', 'functools', 'dataclasses',
        'socket', 'ssl', 'http', 'urllib', 'base64', 'binascii', 'hmac', 'secrets', 'random',
        'uuid', 'datetime', 'traceback', 'inspect', 'io', 'tempfile', 'shutil', 'subprocess',
        'signal', 'queue', 'warnings', 'unittest', 'pytest', 'fs', 'path', 'crypto', 'util'
    ]);

    const isClassType = (t: string): boolean => t === 'class' || t === 'classe';
    const isCallableDefType = (t: string): boolean => t === 'function' || t === 'method' || isClassType(t);

    const extractSymbolName = (entity: any): string => {
        if (!entity) { return ''; }
        const raw = String(entity.label || entity.signature || '').trim();
        if (!raw) { return ''; }
        const cleaned = raw
            .replace(/^(?:export\s+|default\s+|public\s+|private\s+|protected\s+|static\s+|async\s+|function\s*\*?\s+|def\s+|fn\s+|func\s+|class\s+|struct\s+|const\s+|let\s+|var\s+|get\s+|set\s+)+/i, '')
            .trim();
        const m = /^([A-Za-z_$][A-Za-z0-9_$]*)/.exec(cleaned);
        if (m) { return m[1]; }
        const fallback = /([A-Za-z_$][A-Za-z0-9_$]*)/.exec(raw);
        return fallback ? fallback[1] : '';
    };

    // Strip string literals (including Python triple-quoted docstrings) and comments while preserving offsets
    const stripCodeNoise = (src: string, isPython: boolean): string => {
        if (!src) { return ''; }
        const len = src.length;
        const out = new Array(len);
        let i = 0;
        let state = 0; // 0=code, 1=single, 2=double, 3=template, 4=lineComment, 5=blockComment, 6=pyTripleSingle, 7=pyTripleDouble
        while (i < len) {
            const ch = src[i];
            const next = i + 1 < len ? src[i + 1] : '';
            const next2 = i + 2 < len ? src[i + 2] : '';
            if (state === 0) {
                if (!isPython && ch === '/' && next === '/') {
                    state = 4; out[i] = ' '; out[i + 1] = ' '; i += 2; continue;
                }
                if (!isPython && ch === '/' && next === '*') {
                    state = 5; out[i] = ' '; out[i + 1] = ' '; i += 2; continue;
                }
                if (isPython && ch === '#') {
                    state = 4; out[i] = ' '; i++; continue;
                }
                if (isPython && ch === '\'' && next === '\'' && next2 === '\'') {
                    state = 6; out[i] = ' '; out[i + 1] = ' '; out[i + 2] = ' '; i += 3; continue;
                }
                if (isPython && ch === '"' && next === '"' && next2 === '"') {
                    state = 7; out[i] = ' '; out[i + 1] = ' '; out[i + 2] = ' '; i += 3; continue;
                }
                if (ch === '\'') {
                    state = 1; out[i] = ' '; i++; continue;
                }
                if (ch === '"') {
                    state = 2; out[i] = ' '; i++; continue;
                }
                if (!isPython && ch === '`') {
                    state = 3; out[i] = ' '; i++; continue;
                }
                out[i] = ch;
                i++;
            } else if (state === 4) {
                if (ch === '\n') { state = 0; out[i] = '\n'; }
                else { out[i] = ' '; }
                i++;
            } else if (state === 5) {
                if (ch === '*' && next === '/') {
                    state = 0; out[i] = ' '; out[i + 1] = ' '; i += 2; continue;
                }
                out[i] = ch === '\n' ? '\n' : ' ';
                i++;
            } else if (state === 6) {
                if (ch === '\\' && i + 1 < len) {
                    out[i] = ' '; out[i + 1] = ' '; i += 2; continue;
                }
                if (ch === '\'' && next === '\'' && next2 === '\'') {
                    state = 0; out[i] = ' '; out[i + 1] = ' '; out[i + 2] = ' '; i += 3; continue;
                }
                out[i] = ch === '\n' ? '\n' : ' ';
                i++;
            } else if (state === 7) {
                if (ch === '\\' && i + 1 < len) {
                    out[i] = ' '; out[i + 1] = ' '; i += 2; continue;
                }
                if (ch === '"' && next === '"' && next2 === '"') {
                    state = 0; out[i] = ' '; out[i + 1] = ' '; out[i + 2] = ' '; i += 3; continue;
                }
                out[i] = ch === '\n' ? '\n' : ' ';
                i++;
            } else {
                if (ch === '\\' && i + 1 < len) {
                    out[i] = ' '; out[i + 1] = ' '; i += 2; continue;
                }
                if (state === 3 && ch === '$' && next === '{') {
                    out[i] = ' '; out[i + 1] = ' '; i += 2;
                    let depth = 1;
                    while (i < len && depth > 0) {
                        const c2 = src[i];
                        if (c2 === '{') { depth++; out[i] = c2; }
                        else if (c2 === '}') { depth--; out[i] = depth === 0 ? ' ' : c2; }
                        else { out[i] = c2; }
                        i++;
                    }
                    continue;
                }
                if ((state === 1 && ch === '\'') || (state === 2 && ch === '"') || (state === 3 && ch === '`')) {
                    state = 0;
                }
                out[i] = ch === '\n' ? '\n' : ' ';
                i++;
            }
        }
        return out.join('');
    };

    const getBodyWithoutHeader = (stripped: string, entityType: string): string => {
        if (!stripped) { return ''; }
        if (entityType === 'function' || entityType === 'method' || isClassType(entityType)) {
            const nl = stripped.indexOf('\n');
            if (nl !== -1) {
                return ' '.repeat(nl + 1) + stripped.slice(nl + 1);
            }
            const brace = stripped.indexOf('{');
            if (brace !== -1) {
                return ' '.repeat(brace + 1) + stripped.slice(brace + 1);
            }
        }
        return stripped;
    };

    // Strip lines owned by nested child entities out of a class's body so class containers
    // don't falsely claim every call made inside their member methods.
    const stripChildRangesFromClassContent = (ent: any): string => {
        const raw = String(ent.content || '');
        if (!raw || !Array.isArray(ent.children) || ent.children.length === 0) {
            return raw;
        }
        const classStart = typeof ent.startLine === 'number' ? ent.startLine : 1;
        const lines = raw.split('\n');
        const masked = lines.slice();
        for (const ch of ent.children) {
            if (!ch || typeof ch.startLine !== 'number') { continue; }
            const s = Math.max(0, ch.startLine - classStart);
            const e = typeof ch.endLine === 'number'
                ? Math.min(masked.length - 1, ch.endLine - classStart)
                : s;
            for (let li = s; li <= e; li++) {
                masked[li] = '';
            }
        }
        return masked.join('\n');
    };

    // 1. Collect all entity nodes (top-level AND nested class children!) across all files
    const allNodes = new Map<string, {
        key: string;
        filePath: string;
        entityIndex: number;
        entityPath: string;
        parentClassName?: string;
        hasChildren: boolean;
        name: string;
        label: string;
        type: string;
        strippedFull: string;
        strippedBody: string;
    }>();
    const nodesByName = new Map<string, string[]>();
    const fileImportTargets = new Map<string, Set<string>>();

    const registerEntity = (
        filePath: string,
        isPy: boolean,
        ent: any,
        entityIndex: number,
        entityPath: string,
        parentClassName?: string
    ) => {
        if (!ent) { return; }
        const key = `${filePath}::${entityPath}`;
        const rawType = String(ent.type || 'unknown');
        const entType = rawType === 'classe' ? 'class' : rawType;
        const hasChildren = Array.isArray(ent.children) && ent.children.length > 0;

        if (entType === 'import' && ent.label) {
            const impBase = String(ent.label).replace(/['"]/g, '').split('/').pop()?.replace(/\.[a-z0-9]+$/i, '') || '';
            if (impBase) { fileImportTargets.get(filePath)?.add(impBase.toLowerCase()); }
        }

        const name = extractSymbolName(ent);
        const effectiveContent = (isClassType(entType) && hasChildren)
            ? stripChildRangesFromClassContent(ent)
            : String(ent.content || '');
        const strippedFull = stripCodeNoise(effectiveContent, isPy);
        const strippedBody = getBodyWithoutHeader(strippedFull, entType);

        allNodes.set(key, {
            key,
            filePath,
            entityIndex,
            entityPath,
            parentClassName,
            hasChildren,
            name,
            label: parentClassName ? `${parentClassName}.${String(ent.label || name)}` : String(ent.label || name),
            type: entType,
            strippedFull,
            strippedBody
        });

        // Index ONLY callable / structural definitions (functions, methods, classes) — never variables/imports/comments!
        if (name && name.length >= 2 && isCallableDefType(entType) && !KEYWORDS.has(name)) {
            const list = nodesByName.get(name);
            if (list) { list.push(key); }
            else { nodesByName.set(name, [key]); }
        }

        if (hasChildren) {
            const classLabel = name || String(ent.label || '');
            for (let cIdx = 0; cIdx < ent.children.length; cIdx++) {
                registerEntity(filePath, isPy, ent.children[cIdx], cIdx, `${entityPath}.${cIdx}`, classLabel);
            }
        }
    };

    const NON_CODE_EXT = /\.(txt|md|markdown|json|jsonc|log|ya?ml|toml|ini|cfg|conf|csv|tsv|xml|svg|lock|env)$/i;

    for (const file of (files || [])) {
        if (!file || !file.filePath || !Array.isArray(file.entities)) { continue; }
        if (file.filePath !== targetFilePath && NON_CODE_EXT.test(file.filePath)) { continue; }
        const isPy = file.filePath.toLowerCase().endsWith('.py');
        fileImportTargets.set(file.filePath, new Set<string>());

        for (let idx = 0; idx < file.entities.length; idx++) {
            registerEntity(file.filePath, isPy, file.entities[idx], idx, String(idx), undefined);
        }
    }

    const targetPathStr = String(targetEntityRef);
    const targetKey = `${targetFilePath}::${targetPathStr}`;
    const targetNode = allNodes.get(targetKey);
    if (!targetNode || !targetNode.name || targetNode.type === 'comment' || targetNode.type === 'plaintext') {
        return null;
    }

    // If user explicitly focused on a variable or keyword-excluded symbol, ensure it is indexed for caller lookup
    if (!nodesByName.has(targetNode.name)) {
        nodesByName.set(targetNode.name, [targetKey]);
    } else if (!nodesByName.get(targetNode.name)!.includes(targetKey)) {
        nodesByName.get(targetNode.name)!.push(targetKey);
    }

    // Disambiguate when multiple definitions share a symbol name (respecting qualifier like `self.` / `ClassName.`)
    const pickBestCandidates = (
        sourceNode: { filePath: string; parentClassName?: string },
        candidateKeys: string[],
        qualifier: string | null
    ): string[] => {
        if (qualifier === 'self' || qualifier === 'this' || qualifier === 'cls') {
            if (sourceNode.parentClassName) {
                const sameClass = candidateKeys.filter(k => {
                    const n = allNodes.get(k);
                    return n && n.filePath === sourceNode.filePath && n.parentClassName === sourceNode.parentClassName;
                });
                if (sameClass.length > 0) { return sameClass; }
            }
        } else if (qualifier) {
            const byClass = candidateKeys.filter(k => allNodes.get(k)?.parentClassName === qualifier);
            if (byClass.length > 0) { return byClass; }
        }

        if (candidateKeys.length <= 1) { return candidateKeys; }

        const sameFile = candidateKeys.filter(k => allNodes.get(k)?.filePath === sourceNode.filePath);
        if (sameFile.length > 0) { return sameFile; }

        const impSet = fileImportTargets.get(sourceNode.filePath);
        if (impSet && impSet.size > 0) {
            const imported = candidateKeys.filter(k => {
                const fp = allNodes.get(k)?.filePath || '';
                const base = fp.replace(/\\/g, '/').split('/').pop()?.replace(/\.[a-z0-9]+$/i, '').toLowerCase() || '';
                return impSet.has(base);
            });
            if (imported.length > 0) { return imported; }
        }

        const funcs = candidateKeys.filter(k => {
            const t = allNodes.get(k)?.type;
            return t === 'function' || t === 'method';
        });
        return funcs.length > 0 ? funcs.slice(0, 3) : candidateKeys.slice(0, 3);
    };

    // 2. Build directed adjacency lists (outgoing: caller -> callee, incoming: callee -> caller)
    const outgoing = new Map<string, Array<{ toKey: string; firstOffset: number; count: number; kind: 'call' | 'ref' }>>();
    const incoming = new Map<string, Array<{ fromKey: string; firstOffset: number; count: number; kind: 'call' | 'ref' }>>();

    const tokenRegex = /[A-Za-z_$][A-Za-z0-9_$]*/g;

    // Extract locally declared variable names (`const x =`, `const [a, b] =`, `const { a, b } =`)
    // so local variables with the same name as an external function never produce false caller links.
    const collectLocalVarDecls = (src: string): Set<string> => {
        const locals = new Set<string>();
        if (!src) { return locals; }
        const simpleRe = /\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/g;
        let sm: RegExpExecArray | null;
        while ((sm = simpleRe.exec(src)) !== null) {
            locals.add(sm[1]);
        }
        const destructRe = /\b(?:const|let|var)\s*[\[{]([^\]}=]+)[\]}]\s*=/g;
        let dm: RegExpExecArray | null;
        while ((dm = destructRe.exec(src)) !== null) {
            const inner = dm[1];
            const idRe = /\b([A-Za-z_$][A-Za-z0-9_$]*)\b/g;
            let im: RegExpExecArray | null;
            while ((im = idRe.exec(inner)) !== null) {
                locals.add(im[1]);
            }
        }
        return locals;
    };

    for (const node of allNodes.values()) {
        if (node.type === 'comment' || node.type === 'plaintext' || node.type === 'import' || node.type === 'log') { continue; }
        // Container classes with child methods are pure folder headers — all calls belong strictly
        // to their member methods (never duplicated onto both the class container and __init__!).
        if (isClassType(node.type) && node.hasChildren && node.key !== targetKey) { continue; }
        const body = node.strippedBody;
        if (!body) { continue; }
        const localVars = collectLocalVarDecls(node.strippedFull);

        const refsByTarget = new Map<string, { firstOffset: number; count: number; kind: 'call' | 'ref' }>();
        tokenRegex.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = tokenRegex.exec(body)) !== null) {
            const tok = m[0];
            if (tok.length < 2) { continue; }
            if (KEYWORDS.has(tok) && tok !== targetNode.name) { continue; }
            const candKeys = nodesByName.get(tok);
            if (!candKeys || candKeys.length === 0) { continue; }

            // Inspect immediate following non-space char
            let afterIdx = m.index + tok.length;
            while (afterIdx < body.length && (body[afterIdx] === ' ' || body[afterIdx] === '\t')) { afterIdx++; }
            const nextCh = body[afterIdx] || '';
            const isCall = nextCh === '(';

            // Skip object/dict keys (`foo: ...`) and parameter type annotations
            if (!isCall && nextCh === ':') { continue; }

            // Inspect preceding non-space char to detect qualifier (`obj.foo`) or type annotation (`: Foo`, `-> Foo`)
            let prevIdx = m.index - 1;
            while (prevIdx >= 0 && (body[prevIdx] === ' ' || body[prevIdx] === '\t')) { prevIdx--; }
            const prevCh = prevIdx >= 0 ? body[prevIdx] : '';

            // Skip Python/TS type annotations (`x: Foo`, `-> Foo`)
            if (!isCall && (prevCh === ':' || (prevCh === '>' && prevIdx > 0 && body[prevIdx - 1] === '-'))) {
                continue;
            }
            // Skip plain variable assignment LHS (`foo = ...`, not `==`) and destructuring LHS (`const [foo, bar] = ...`)
            if (!isCall && nextCh === '=' && body[afterIdx + 1] !== '=') {
                continue;
            }
            if (!isCall && (prevCh === '[' || prevCh === '{') && (nextCh === ',' || nextCh === ']' || nextCh === '}')) {
                const lineStart = body.lastIndexOf('\n', m.index) + 1;
                const linePrefix = body.slice(lineStart, m.index);
                if (/\b(?:const|let|var)\s*[\[{][^\]}\n]*$/.test(linePrefix)) {
                    continue;
                }
            }

            let qualifier: string | null = null;
            if (prevCh === '.') {
                let qEnd = prevIdx;
                let qStart = qEnd - 1;
                while (qStart >= 0 && /[A-Za-z0-9_$]/.test(body[qStart])) { qStart--; }
                const qWord = body.slice(qStart + 1, qEnd);
                if (qWord) { qualifier = qWord; }
            }

            const resolved = pickBestCandidates(node, candKeys, qualifier);
            for (const destKey of resolved) {
                if (destKey === node.key) { continue; }
                const destNode = allNodes.get(destKey);
                if (!destNode) { continue; }

                // If the destination is a function/method and this isn't a direct `name(` call:
                // - Ignore local variable shadows (`const others = ...; others.map(...)`, `!others`)
                // - Ignore member access on a value (`others.map(...)`) except `.call`/`.apply`/`.bind`
                // - Ignore boolean negation (`!others`)
                // - Ignore short 2-char names unless member/same-file
                // - Ignore bare identifier tokens inside unrelated files unless direct call or explicitly imported
                if ((destNode.type === 'function' || destNode.type === 'method') && !isCall) {
                    if (!qualifier && localVars.has(tok) && destNode.filePath !== node.filePath) {
                        continue;
                    }
                    if (prevCh === '!') {
                        continue;
                    }
                    if (nextCh === '.') {
                        const afterDot = body.slice(afterIdx + 1, afterIdx + 10);
                        if (!/^(?:call|apply|bind)\b/.test(afterDot)) {
                            continue;
                        }
                    }
                    if (tok.length <= 2 && !qualifier && destNode.filePath !== node.filePath) {
                        continue;
                    }
                    // Ignore bare identifier tokens inside unrelated files unless direct call or explicitly imported
                    if (destNode.filePath !== node.filePath && !qualifier) {
                        const impSet = fileImportTargets.get(node.filePath);
                        const destBase = destNode.filePath.replace(/\\/g, '/').split('/').pop()?.replace(/\.[a-z0-9]+$/i, '').toLowerCase() || '';
                        if (!impSet || !impSet.has(destBase)) {
                            continue;
                        }
                    }
                }

                // Skip linking a class container directly when calling a static/class method (`P2PBridge.encode(...)`
                // should link to `encode`, NOT treat `P2PBridge` as a function caller/callee bridge!)
                if (isClassType(destNode.type) && nextCh === '.') {
                    continue;
                }

                const existing = refsByTarget.get(destKey);
                if (existing) {
                    existing.count++;
                    if (isCall) { existing.kind = 'call'; }
                } else {
                    refsByTarget.set(destKey, { firstOffset: m.index, count: 1, kind: isCall ? 'call' : 'ref' });
                }
            }
        }

        if (refsByTarget.size > 0) {
            const outList = Array.from(refsByTarget.entries())
                .map(([toKey, info]) => ({ toKey, firstOffset: info.firstOffset, count: info.count, kind: info.kind }))
                .sort((a, b) => a.firstOffset - b.firstOffset);
            outgoing.set(node.key, outList);

            for (const edge of outList) {
                const incList = incoming.get(edge.toKey);
                const incEntry = { fromKey: node.key, firstOffset: edge.firstOffset, count: edge.count, kind: edge.kind };
                if (incList) { incList.push(incEntry); }
                else { incoming.set(edge.toKey, [incEntry]); }
            }
        }
    }

    // 3. BFS from targetKey up to maxDepth (never routing transitive hops through class containers!)
    const resultNodes: Record<string, ICallFlowNodeInfo> = {};
    const resultEdges: ICallFlowEdge[] = [];
    const seenEdges = new Set<string>();
    const MAX_NODES_PER_SIDE = 60;

    resultNodes[targetKey] = {
        key: targetKey,
        filePath: targetNode.filePath,
        entityIndex: targetNode.entityIndex,
        entityPath: targetNode.entityPath,
        parentClassName: targetNode.parentClassName,
        name: targetNode.name,
        label: targetNode.label,
        type: targetNode.type,
        role: 'target',
        depth: 0,
        count: 0
    };

    const callersList: ICallFlowNodeInfo[] = [];
    const calleesList: ICallFlowNodeInfo[] = [];

    // Traverse Callers (incoming)
    if (direction === 'both' || direction === 'callers') {
        const visited = new Set<string>([targetKey]);
        const queue: Array<{ key: string; depth: number; symbolName: string }> = [{ key: targetKey, depth: 0, symbolName: targetNode.name }];
        while (queue.length > 0 && callersList.length < MAX_NODES_PER_SIDE) {
            const cur = queue.shift()!;
            if (cur.depth >= maxDepth) { continue; }
            const inc = incoming.get(cur.key) || [];
            for (const e of inc) {
                if (callersList.length >= MAX_NODES_PER_SIDE) { break; }
                const n = allNodes.get(e.fromKey);
                if (!n) { continue; }
                const edgeId = `caller:${e.fromKey}->${cur.key}`;
                if (!seenEdges.has(edgeId)) {
                    seenEdges.add(edgeId);
                    resultEdges.push({
                        fromKey: e.fromKey,
                        toKey: cur.key,
                        role: 'caller',
                        count: e.count,
                        kind: e.kind
                    });
                }
                if (!visited.has(e.fromKey)) {
                    visited.add(e.fromKey);
                    const info: ICallFlowNodeInfo = {
                        key: n.key,
                        filePath: n.filePath,
                        entityIndex: n.entityIndex,
                        entityPath: n.entityPath,
                        parentClassName: n.parentClassName,
                        name: n.name,
                        label: n.label,
                        type: n.type,
                        role: 'caller',
                        depth: cur.depth + 1,
                        count: e.count,
                        viaSymbol: cur.symbolName
                    };
                    resultNodes[n.key] = info;
                    callersList.push(info);
                    // Never traverse transitively through class hubs when tracing function calls
                    if (!isClassType(n.type)) {
                        queue.push({ key: n.key, depth: cur.depth + 1, symbolName: n.name });
                    }
                }
            }
        }
    }

    // Traverse Callees (outgoing, preserving exact call sequence order #1, #2, #3...)
    if (direction === 'both' || direction === 'callees') {
        const visited = new Set<string>([targetKey]);
        const queue: Array<{ key: string; depth: number; symbolName: string }> = [{ key: targetKey, depth: 0, symbolName: targetNode.name }];
        let directOrder = 1;
        while (queue.length > 0 && calleesList.length < MAX_NODES_PER_SIDE) {
            const cur = queue.shift()!;
            if (cur.depth >= maxDepth) { continue; }
            const out = outgoing.get(cur.key) || [];
            for (const e of out) {
                if (calleesList.length >= MAX_NODES_PER_SIDE) { break; }
                const n = allNodes.get(e.toKey);
                if (!n) { continue; }
                const orderNum = cur.depth === 0 ? directOrder++ : undefined;
                const edgeId = `callee:${cur.key}->${e.toKey}`;
                if (!seenEdges.has(edgeId)) {
                    seenEdges.add(edgeId);
                    resultEdges.push({
                        fromKey: cur.key,
                        toKey: e.toKey,
                        role: 'callee',
                        order: orderNum,
                        count: e.count,
                        kind: e.kind
                    });
                }
                if (!visited.has(e.toKey)) {
                    visited.add(e.toKey);
                    const existing = resultNodes[n.key];
                    if (existing && existing.role === 'caller') {
                        existing.role = 'both';
                        existing.order = orderNum;
                        calleesList.push(existing);
                    } else if (!existing) {
                        const info: ICallFlowNodeInfo = {
                            key: n.key,
                            filePath: n.filePath,
                            entityIndex: n.entityIndex,
                            entityPath: n.entityPath,
                            parentClassName: n.parentClassName,
                            name: n.name,
                            label: n.label,
                            type: n.type,
                            role: 'callee',
                            depth: cur.depth + 1,
                            order: orderNum,
                            count: e.count,
                            viaSymbol: cur.symbolName
                        };
                        resultNodes[n.key] = info;
                        calleesList.push(info);
                    }
                    if (!isClassType(n.type)) {
                        queue.push({ key: n.key, depth: cur.depth + 1, symbolName: n.name });
                    }
                }
            }
        }
    }

    const filePathSet = new Set<string>();
    Object.values(resultNodes).forEach(n => filePathSet.add(n.filePath));

    return {
        targetKey,
        targetName: targetNode.name,
        targetFilePath: targetNode.filePath,
        targetEntityIndex: targetNode.entityIndex,
        targetEntityPath: targetNode.entityPath,
        nodes: resultNodes,
        callers: callersList,
        callees: calleesList,
        edges: resultEdges,
        filePaths: Array.from(filePathSet)
    };
}
