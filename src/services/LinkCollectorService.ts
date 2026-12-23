// src/services/LinkCollectorService.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import * as fs from 'fs';
import * as path from 'path';

interface TsConfigPaths {
    baseDir: string;
    baseUrl?: string;
    paths?: Record<string, string[]>;
}

const JS_TS_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.json', '.vue', '.svelte', '.css', '.scss', '.less'];
const STYLE_EXTENSIONS = ['.scss', '.sass', '.css', '.less'];

export class LinkCollectorService {

    /**
     * Extracts and resolves local project file links referenced by `filePath`.
     * Returns paths relative to `path.dirname(filePath)` using forward slashes.
     */
    public static collectLinks(filePath: string, workspaceRoot?: string): string[] {
        try {
            if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
                return [];
            }

            const content = fs.readFileSync(filePath, 'utf-8');
            const fileDir = path.dirname(filePath);
            const ext = path.extname(filePath).toLowerCase();
            const root = workspaceRoot ? path.resolve(workspaceRoot) : undefined;
            const selfAbs = path.resolve(filePath);
            const foundLinks = new Set<string>();

            const addResolved = (candidateAbsPath: string | null, allowDirectory = false) => {
                if (!candidateAbsPath) { return; }
                const resolved = path.resolve(candidateAbsPath);
                if (resolved === selfAbs) { return; }
                if (!fs.existsSync(resolved)) { return; }

                let stat: fs.Stats;
                try {
                    stat = fs.statSync(resolved);
                } catch {
                    return;
                }
                if (!stat.isFile() && !(allowDirectory && stat.isDirectory())) {
                    return;
                }

                // Keep links inside workspaceRoot (if provided) and skip vendor/meta folders
                if (root) {
                    const relToRoot = path.relative(root, resolved).replace(/\\/g, '/');
                    if (relToRoot.startsWith('..') || path.isAbsolute(relToRoot)) {
                        return;
                    }
                    const segments = relToRoot.split('/');
                    if (segments.includes('node_modules') || segments.includes('.git') || segments.includes('.chronicles')) {
                        return;
                    }
                }

                let rel = path.relative(fileDir, resolved).replace(/\\/g, '/');
                if (!rel.startsWith('.')) {
                    rel = './' + rel;
                }
                foundLinks.add(rel);
            };

            switch (ext) {
                case '.js':
                case '.jsx':
                case '.ts':
                case '.tsx':
                case '.mjs':
                case '.cjs':
                case '.mts':
                case '.cts':
                    this.collectJsTsLinks(content, fileDir, root, addResolved);
                    break;

                case '.vue':
                case '.svelte':
                    this.collectJsTsLinks(content, fileDir, root, addResolved);
                    this.collectStyleLinks(content, fileDir, addResolved);
                    this.collectHtmlLinks(content, fileDir, root, addResolved);
                    break;

                case '.py':
                case '.pyi':
                    this.collectPythonLinks(content, fileDir, root, addResolved);
                    break;

                case '.c':
                case '.cc':
                case '.cpp':
                case '.cxx':
                case '.h':
                case '.hh':
                case '.hpp':
                case '.hxx':
                case '.m':
                case '.mm':
                    this.collectCppLinks(content, fileDir, root, addResolved);
                    break;

                case '.css':
                case '.scss':
                case '.sass':
                case '.less':
                    this.collectStyleLinks(content, fileDir, addResolved);
                    break;

                case '.rs':
                    this.collectRustLinks(content, filePath, fileDir, root, addResolved);
                    break;

                case '.go':
                    this.collectGoLinks(content, fileDir, root, addResolved);
                    break;

                case '.php':
                    this.collectPhpLinks(content, fileDir, root, addResolved);
                    break;

                case '.html':
                case '.htm':
                    this.collectHtmlLinks(content, fileDir, root, addResolved);
                    this.collectStyleLinks(content, fileDir, addResolved);
                    break;

                case '.md':
                case '.mdx':
                    this.collectMarkdownLinks(content, fileDir, root, addResolved);
                    break;

                case '.java':
                case '.kt':
                case '.kts':
                    this.collectJvmLinks(content, ext, root, addResolved);
                    break;

                case '.cs':
                    this.collectCSharpLinks(content, root, addResolved);
                    break;

                default:
                    this.collectGenericRelativeLinks(content, fileDir, addResolved);
                    break;
            }

            return Array.from(foundLinks);
        } catch (error) {
            console.error(`[Chronex LinkCollectorService] Error collecting links for ${filePath}:`, error);
            return [];
        }
    }

    // -------------------------------------------------------------------------
    // JS / TS / JSX / TSX
    // -------------------------------------------------------------------------

    private static collectJsTsLinks(
        content: string,
        fileDir: string,
        workspaceRoot: string | undefined,
        addResolved: (absPath: string | null, allowDir?: boolean) => void
    ): void {
        const cleaned = this.stripBlockComments(content);
        const specifiers = new Set<string>();

        const patterns = [
            /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g,
            /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
            /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g
        ];

        for (const regex of patterns) {
            let match: RegExpExecArray | null;
            while ((match = regex.exec(cleaned)) !== null) {
                if (match[1]) {
                    specifiers.add(match[1].trim());
                }
            }
        }

        const tsConfig = this.loadTsConfigPaths(fileDir, workspaceRoot);

        for (const spec of specifiers) {
            if (spec.startsWith('./') || spec.startsWith('../') || spec === '.' || spec === '..') {
                addResolved(this.resolveJsTsPath(path.resolve(fileDir, spec)));
            } else if (tsConfig) {
                const aliased = this.resolveTsConfigAlias(spec, tsConfig);
                if (aliased) {
                    addResolved(aliased);
                }
            }
        }
    }

    private static resolveJsTsPath(baseAbsPath: string): string | null {
        if (this.isFile(baseAbsPath)) {
            return baseAbsPath;
        }

        // Handle TypeScript ESM imports written with .js/.mjs/.cjs/.jsx pointing to .ts/.mts/.cts/.tsx
        const ext = path.extname(baseAbsPath).toLowerCase();
        if (ext === '.js' || ext === '.jsx' || ext === '.mjs' || ext === '.cjs') {
            const stem = baseAbsPath.slice(0, -ext.length);
            const tsSwap = ext === '.js' ? ['.ts', '.tsx']
                : ext === '.jsx' ? ['.tsx', '.ts']
                : ext === '.mjs' ? ['.mts']
                : ['.cts'];
            for (const candidateExt of tsSwap) {
                if (this.isFile(stem + candidateExt)) {
                    return stem + candidateExt;
                }
            }
        }

        for (const candidateExt of JS_TS_EXTENSIONS) {
            if (this.isFile(baseAbsPath + candidateExt)) {
                return baseAbsPath + candidateExt;
            }
        }

        if (this.isDirectory(baseAbsPath)) {
            for (const candidateExt of JS_TS_EXTENSIONS) {
                const idx = path.join(baseAbsPath, 'index' + candidateExt);
                if (this.isFile(idx)) {
                    return idx;
                }
            }
        }

        return null;
    }

    private static loadTsConfigPaths(startDir: string, workspaceRoot?: string): TsConfigPaths | null {
        const configFile = this.findNearestFile(startDir, ['tsconfig.json', 'jsconfig.json'], workspaceRoot);
        if (!configFile) { return null; }
        try {
            const raw = fs.readFileSync(configFile, 'utf-8');
            const parsed = JSON.parse(this.stripJsonComments(raw));
            const opts = parsed?.compilerOptions;
            if (!opts || (!opts.paths && !opts.baseUrl)) {
                return null;
            }
            return {
                baseDir: path.dirname(configFile),
                baseUrl: typeof opts.baseUrl === 'string' ? opts.baseUrl : undefined,
                paths: opts.paths && typeof opts.paths === 'object' ? opts.paths : undefined
            };
        } catch {
            return null;
        }
    }

    private static resolveTsConfigAlias(specifier: string, tsConfig: TsConfigPaths): string | null {
        const base = tsConfig.baseUrl
            ? path.resolve(tsConfig.baseDir, tsConfig.baseUrl)
            : tsConfig.baseDir;

        if (tsConfig.paths) {
            for (const [pattern, targets] of Object.entries(tsConfig.paths)) {
                if (!Array.isArray(targets)) { continue; }
                const starIdx = pattern.indexOf('*');
                if (starIdx === -1) {
                    if (specifier === pattern) {
                        for (const target of targets) {
                            const resolved = this.resolveJsTsPath(path.resolve(base, target));
                            if (resolved) { return resolved; }
                        }
                    }
                } else {
                    const prefix = pattern.slice(0, starIdx);
                    const suffix = pattern.slice(starIdx + 1);
                    if (specifier.startsWith(prefix) && specifier.endsWith(suffix)) {
                        const wildcardValue = specifier.slice(prefix.length, specifier.length - suffix.length);
                        for (const target of targets) {
                            const mapped = target.replace('*', wildcardValue);
                            const resolved = this.resolveJsTsPath(path.resolve(base, mapped));
                            if (resolved) { return resolved; }
                        }
                    }
                }
            }
        }

        if (tsConfig.baseUrl) {
            return this.resolveJsTsPath(path.resolve(base, specifier));
        }

        return null;
    }

    // -------------------------------------------------------------------------
    // Python (.py, .pyi)
    // -------------------------------------------------------------------------

    private static collectPythonLinks(
        content: string,
        fileDir: string,
        workspaceRoot: string | undefined,
        addResolved: (absPath: string | null) => void
    ): void {
        const searchRoots: string[] = [];
        if (workspaceRoot) {
            searchRoots.push(workspaceRoot);
            const srcDir = path.join(workspaceRoot, 'src');
            if (this.isDirectory(srcDir)) {
                searchRoots.push(srcDir);
            }
        }
        searchRoots.push(fileDir);

        // 1. from <dots><module> import <names>
        const fromRegex = /^[ \t]*from[ \t]+(\.*)([a-zA-Z0-9_.]*)[ \t]+import[ \t]+([^\r\n#]+)/gm;
        let match: RegExpExecArray | null;
        while ((match = fromRegex.exec(content)) !== null) {
            const dots = match[1] || '';
            const modulePath = (match[2] || '').trim();
            const importedNamesRaw = (match[3] || '').replace(/[()]/g, '');
            const importedNames = importedNamesRaw
                .split(',')
                .map(part => part.trim().split(/\s+as\s+/)[0].trim())
                .filter(name => name && name !== '*');

            if (dots.length > 0) {
                // Relative import: "." -> fileDir, ".." -> parent of fileDir, etc.
                let baseDir = fileDir;
                for (let i = 1; i < dots.length; i++) {
                    baseDir = path.dirname(baseDir);
                }

                if (modulePath) {
                    const modBase = path.join(baseDir, ...modulePath.split('.'));
                    const resolvedMod = this.resolvePythonModule(modBase);
                    if (resolvedMod) {
                        addResolved(resolvedMod);
                    }
                    // Also check if imported names are submodules under modBase
                    for (const name of importedNames) {
                        const sub = this.resolvePythonModule(path.join(modBase, name));
                        if (sub) { addResolved(sub); }
                    }
                } else {
                    for (const name of importedNames) {
                        const sub = this.resolvePythonModule(path.join(baseDir, name));
                        if (sub) { addResolved(sub); }
                    }
                }
            } else if (modulePath) {
                for (const rootDir of searchRoots) {
                    const modBase = path.join(rootDir, ...modulePath.split('.'));
                    const resolvedMod = this.resolvePythonModule(modBase);
                    if (resolvedMod) {
                        addResolved(resolvedMod);
                        for (const name of importedNames) {
                            const sub = this.resolvePythonModule(path.join(modBase, name));
                            if (sub) { addResolved(sub); }
                        }
                        break;
                    }
                }
            }
        }

        // 2. import a.b, c.d as e
        const importRegex = /^[ \t]*import[ \t]+([^\r\n#]+)/gm;
        while ((match = importRegex.exec(content)) !== null) {
            const items = match[1]
                .split(',')
                .map(part => part.trim().split(/\s+as\s+/)[0].trim())
                .filter(Boolean);

            for (const mod of items) {
                for (const rootDir of searchRoots) {
                    const resolved = this.resolvePythonModule(path.join(rootDir, ...mod.split('.')));
                    if (resolved) {
                        addResolved(resolved);
                        break;
                    }
                }
            }
        }
    }

    private static resolvePythonModule(baseAbsPath: string): string | null {
        if (this.isFile(baseAbsPath + '.py')) {
            return baseAbsPath + '.py';
        }
        if (this.isFile(baseAbsPath + '.pyi')) {
            return baseAbsPath + '.pyi';
        }
        const initPy = path.join(baseAbsPath, '__init__.py');
        if (this.isFile(initPy)) {
            return initPy;
        }
        return null;
    }

    // -------------------------------------------------------------------------
    // C / C++ / Objective-C
    // -------------------------------------------------------------------------

    private static collectCppLinks(
        content: string,
        fileDir: string,
        workspaceRoot: string | undefined,
        addResolved: (absPath: string | null) => void
    ): void {
        const cleaned = this.stripBlockComments(content);
        const includeRegex = /^[ \t]*#(?:include|import)[ \t]*"([^"]+)"/gm;
        const searchDirs = [fileDir];
        if (workspaceRoot) {
            searchDirs.push(workspaceRoot);
            for (const sub of ['include', 'src']) {
                const candidate = path.join(workspaceRoot, sub);
                if (this.isDirectory(candidate)) {
                    searchDirs.push(candidate);
                }
            }
        }

        let match: RegExpExecArray | null;
        while ((match = includeRegex.exec(cleaned)) !== null) {
            const incPath = match[1].trim();
            for (const dir of searchDirs) {
                const candidate = path.resolve(dir, incPath);
                if (this.isFile(candidate)) {
                    addResolved(candidate);
                    break;
                }
            }
        }
    }

    // -------------------------------------------------------------------------
    // CSS / SCSS / Sass / Less
    // -------------------------------------------------------------------------

    private static collectStyleLinks(
        content: string,
        fileDir: string,
        addResolved: (absPath: string | null) => void
    ): void {
        const cleaned = this.stripBlockComments(content);
        const specs = new Set<string>();

        const atRuleRegex = /@(?:import|use|forward)\s+(?:url\s*\(\s*)?['"]([^'"]+)['"]/g;
        let match: RegExpExecArray | null;
        while ((match = atRuleRegex.exec(cleaned)) !== null) {
            specs.add(match[1].trim());
        }

        const urlRegex = /url\(\s*['"]?([^'")\s]+)['"]?\s*\)/g;
        while ((match = urlRegex.exec(cleaned)) !== null) {
            specs.add(match[1].trim());
        }

        for (const rawSpec of specs) {
            const spec = this.stripQueryAndHash(rawSpec);
            if (!spec || this.isExternalUrl(spec)) { continue; }
            addResolved(this.resolveStylePath(fileDir, spec));
        }
    }

    private static resolveStylePath(fileDir: string, spec: string): string | null {
        const base = path.resolve(fileDir, spec);
        if (this.isFile(base)) {
            return base;
        }

        const dir = path.dirname(base);
        const name = path.basename(base);

        // Try direct extensions and SCSS partials (_name.ext)
        for (const ext of STYLE_EXTENSIONS) {
            if (this.isFile(base + ext)) {
                return base + ext;
            }
            if (!name.startsWith('_')) {
                const partial = path.join(dir, '_' + name + ext);
                if (this.isFile(partial)) {
                    return partial;
                }
            }
        }

        if (!name.startsWith('_')) {
            const partialExact = path.join(dir, '_' + name);
            if (this.isFile(partialExact)) {
                return partialExact;
            }
        }

        // Directory index (_index.scss / index.scss)
        if (this.isDirectory(base)) {
            for (const idxName of ['_index.scss', 'index.scss', '_index.sass', 'index.sass', 'index.css', 'index.less']) {
                const candidate = path.join(base, idxName);
                if (this.isFile(candidate)) {
                    return candidate;
                }
            }
        }

        return null;
    }

    // -------------------------------------------------------------------------
    // Rust (.rs)
    // -------------------------------------------------------------------------

    private static collectRustLinks(
        content: string,
        filePath: string,
        fileDir: string,
        workspaceRoot: string | undefined,
        addResolved: (absPath: string | null) => void
    ): void {
        const cleaned = this.stripBlockComments(content);
        const stem = path.basename(filePath, '.rs');

        // 1. mod foo;
        const modRegex = /^[ \t]*(?:pub(?:\([^)]*\))?\s+)?mod\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*;/gm;
        let match: RegExpExecArray | null;
        while ((match = modRegex.exec(cleaned)) !== null) {
            const modName = match[1];
            const candidates = [
                path.join(fileDir, `${modName}.rs`),
                path.join(fileDir, modName, 'mod.rs'),
                path.join(fileDir, stem, `${modName}.rs`),
                path.join(fileDir, stem, modName, 'mod.rs')
            ];
            for (const c of candidates) {
                if (this.isFile(c)) {
                    addResolved(c);
                    break;
                }
            }
        }

        // 2. use crate::..., use super::..., use self::...
        const cargoToml = this.findNearestFile(fileDir, ['Cargo.toml'], workspaceRoot);
        const crateSrc = cargoToml
            ? path.join(path.dirname(cargoToml), 'src')
            : (workspaceRoot ? path.join(workspaceRoot, 'src') : fileDir);

        const useRegex = /^[ \t]*(?:pub(?:\([^)]*\))?\s+)?use\s+(crate|super|self)::([a-zA-Z0-9_:]+)/gm;
        while ((match = useRegex.exec(cleaned)) !== null) {
            const rootKind = match[1];
            const segments = match[2].split('::').filter(Boolean);
            let baseDir = rootKind === 'crate'
                ? crateSrc
                : rootKind === 'super'
                    ? path.dirname(fileDir)
                    : fileDir;

            // Walk longest matching module prefix (last segment is often a symbol name)
            for (let len = segments.length; len >= 1; len--) {
                const sub = segments.slice(0, len);
                const asFile = path.join(baseDir, ...sub) + '.rs';
                const asMod = path.join(baseDir, ...sub, 'mod.rs');
                if (this.isFile(asFile)) {
                    addResolved(asFile);
                    break;
                }
                if (this.isFile(asMod)) {
                    addResolved(asMod);
                    break;
                }
            }
        }
    }

    // -------------------------------------------------------------------------
    // Go (.go)
    // -------------------------------------------------------------------------

    private static collectGoLinks(
        content: string,
        fileDir: string,
        workspaceRoot: string | undefined,
        addResolved: (absPath: string | null, allowDir?: boolean) => void
    ): void {
        const goModPath = this.findNearestFile(fileDir, ['go.mod'], workspaceRoot);
        if (!goModPath) { return; }

        let moduleName: string | null = null;
        try {
            const goModContent = fs.readFileSync(goModPath, 'utf-8');
            const m = goModContent.match(/^\s*module\s+(\S+)/m);
            if (m) { moduleName = m[1].trim(); }
        } catch {
            return;
        }
        if (!moduleName) { return; }

        const goModDir = path.dirname(goModPath);
        const cleaned = this.stripBlockComments(content);
        const imports = new Set<string>();

        // Single-line import "pkg"
        const singleRegex = /^\s*import\s+(?:[a-zA-Z0-9_.]+\s+)?"([^"]+)"/gm;
        let match: RegExpExecArray | null;
        while ((match = singleRegex.exec(cleaned)) !== null) {
            imports.add(match[1]);
        }

        // Block import ( ... )
        const blockRegex = /\bimport\s*\(([\s\S]*?)\)/g;
        while ((match = blockRegex.exec(cleaned)) !== null) {
            const inner = match[1];
            const lineRegex = /"([^"]+)"/g;
            let innerMatch: RegExpExecArray | null;
            while ((innerMatch = lineRegex.exec(inner)) !== null) {
                imports.add(innerMatch[1]);
            }
        }

        for (const imp of imports) {
            if (imp.startsWith(moduleName + '/')) {
                const subPath = imp.slice(moduleName.length + 1);
                const pkgDir = path.join(goModDir, subPath);
                if (this.isDirectory(pkgDir)) {
                    // If the package directory has a single non-test .go file, link it directly; otherwise link the package folder.
                    try {
                        const goFiles = fs.readdirSync(pkgDir)
                            .filter(f => f.endsWith('.go') && !f.endsWith('_test.go'));
                        if (goFiles.length === 1) {
                            addResolved(path.join(pkgDir, goFiles[0]));
                        } else {
                            addResolved(pkgDir, true);
                        }
                    } catch {
                        addResolved(pkgDir, true);
                    }
                }
            }
        }
    }

    // -------------------------------------------------------------------------
    // PHP (.php)
    // -------------------------------------------------------------------------

    private static collectPhpLinks(
        content: string,
        fileDir: string,
        workspaceRoot: string | undefined,
        addResolved: (absPath: string | null) => void
    ): void {
        const cleaned = this.stripBlockComments(content);

        // require / require_once / include / include_once with optional __DIR__ . '...'
        const incRegex = /\b(?:require|include)(?:_once)?\s*\(?\s*(?:(?:__DIR__|dirname\s*\(\s*__FILE__\s*\))\s*\.\s*)?['"]([^'"]+)['"]\s*\)?/g;
        let match: RegExpExecArray | null;
        while ((match = incRegex.exec(cleaned)) !== null) {
            const raw = match[1].trim();
            const relPath = raw.startsWith('/') ? '.' + raw : raw;
            const candidate = path.resolve(fileDir, relPath);
            if (this.isFile(candidate)) {
                addResolved(candidate);
            } else if (workspaceRoot) {
                const fromRoot = path.resolve(workspaceRoot, raw.replace(/^\/+/, ''));
                if (this.isFile(fromRoot)) {
                    addResolved(fromRoot);
                }
            }
        }

        // PSR-4 `use Namespace\Class;`
        const psr4Map = this.loadComposerPsr4(fileDir, workspaceRoot);
        const useRegex = /^[ \t]*use\s+([A-Za-z0-9_\\]+)(?:\s+as\s+\w+)?\s*;/gm;
        while ((match = useRegex.exec(cleaned)) !== null) {
            const fqcn = match[1].replace(/^\\+/, '');
            let matched = false;
            if (psr4Map) {
                for (const [prefix, baseDir] of psr4Map) {
                    if (fqcn.startsWith(prefix)) {
                        const rel = fqcn.slice(prefix.length).replace(/\\/g, '/') + '.php';
                        const candidate = path.join(baseDir, rel);
                        if (this.isFile(candidate)) {
                            addResolved(candidate);
                            matched = true;
                            break;
                        }
                    }
                }
            }
            if (!matched && workspaceRoot) {
                const rel = fqcn.replace(/\\/g, '/') + '.php';
                for (const rootSub of ['', 'src', 'app']) {
                    const candidate = path.join(workspaceRoot, rootSub, rel);
                    if (this.isFile(candidate)) {
                        addResolved(candidate);
                        break;
                    }
                }
            }
        }
    }

    private static loadComposerPsr4(startDir: string, workspaceRoot?: string): Array<[string, string]> | null {
        const composerFile = this.findNearestFile(startDir, ['composer.json'], workspaceRoot);
        if (!composerFile) { return null; }
        try {
            const parsed = JSON.parse(fs.readFileSync(composerFile, 'utf-8'));
            const psr4 = {
                ...(parsed?.autoload?.['psr-4'] || {}),
                ...(parsed?.['autoload-dev']?.['psr-4'] || {})
            };
            const baseDir = path.dirname(composerFile);
            const entries: Array<[string, string]> = [];
            for (const [ns, dirs] of Object.entries(psr4)) {
                const dirList = Array.isArray(dirs) ? dirs : [dirs];
                for (const d of dirList) {
                    if (typeof d === 'string') {
                        entries.push([ns, path.resolve(baseDir, d)]);
                    }
                }
            }
            return entries.length > 0 ? entries : null;
        } catch {
            return null;
        }
    }

    // -------------------------------------------------------------------------
    // HTML (.html, .htm) & Markdown (.md, .mdx)
    // -------------------------------------------------------------------------

    private static collectHtmlLinks(
        content: string,
        fileDir: string,
        workspaceRoot: string | undefined,
        addResolved: (absPath: string | null) => void
    ): void {
        const attrRegex = /\b(?:src|href)\s*=\s*['"]([^'"]+)['"]/gi;
        let match: RegExpExecArray | null;
        while ((match = attrRegex.exec(content)) !== null) {
            const raw = this.stripQueryAndHash(match[1].trim());
            if (!raw || this.isExternalUrl(raw)) { continue; }
            if (raw.startsWith('/') && workspaceRoot) {
                addResolved(path.join(workspaceRoot, raw.replace(/^\/+/, '')));
            } else {
                addResolved(path.resolve(fileDir, raw));
            }
        }
    }

    private static collectMarkdownLinks(
        content: string,
        fileDir: string,
        workspaceRoot: string | undefined,
        addResolved: (absPath: string | null) => void
    ): void {
        const mdLinkRegex = /!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+["'][^"']*["'])?\s*\)/g;
        let match: RegExpExecArray | null;
        while ((match = mdLinkRegex.exec(content)) !== null) {
            const raw = this.stripQueryAndHash(match[1].trim());
            if (!raw || this.isExternalUrl(raw)) { continue; }
            let decoded = raw;
            try { decoded = decodeURIComponent(raw); } catch { /* ignore malformed URI */ }
            if (decoded.startsWith('/') && workspaceRoot) {
                addResolved(path.join(workspaceRoot, decoded.replace(/^\/+/, '')));
            } else {
                addResolved(path.resolve(fileDir, decoded));
            }
        }
    }

    // -------------------------------------------------------------------------
    // Java / Kotlin (.java, .kt, .kts) & C# (.cs)
    // -------------------------------------------------------------------------

    private static collectJvmLinks(
        content: string,
        ext: string,
        workspaceRoot: string | undefined,
        addResolved: (absPath: string | null) => void
    ): void {
        if (!workspaceRoot) { return; }
        const cleaned = this.stripBlockComments(content);
        const importRegex = /^[ \t]*import\s+(?:static\s+)?([a-zA-Z0-9_.]+)\s*;?/gm;

        const sourceRoots = [
            path.join(workspaceRoot, 'src', 'main', 'java'),
            path.join(workspaceRoot, 'src', 'main', 'kotlin'),
            path.join(workspaceRoot, 'src'),
            workspaceRoot
        ].filter(d => this.isDirectory(d));

        const targetExts = ext === '.java' ? ['.java'] : ['.kt', '.java'];
        let match: RegExpExecArray | null;
        while ((match = importRegex.exec(cleaned)) !== null) {
            const fqn = match[1];
            if (fqn.endsWith('.*')) { continue; }
            const relBase = fqn.replace(/\./g, path.sep);
            for (const srcRoot of sourceRoots) {
                let found = false;
                for (const targetExt of targetExts) {
                    const candidate = path.join(srcRoot, relBase + targetExt);
                    if (this.isFile(candidate)) {
                        addResolved(candidate);
                        found = true;
                        break;
                    }
                }
                if (found) { break; }
            }
        }
    }

    private static collectCSharpLinks(
        content: string,
        workspaceRoot: string | undefined,
        addResolved: (absPath: string | null, allowDir?: boolean) => void
    ): void {
        if (!workspaceRoot) { return; }
        const cleaned = this.stripBlockComments(content);
        const usingRegex = /^[ \t]*using\s+(?:static\s+)?(?:[a-zA-Z_][a-zA-Z0-9_]*\s*=\s*)?([a-zA-Z0-9_.]+)\s*;/gm;
        const sourceRoots = [path.join(workspaceRoot, 'src'), workspaceRoot].filter(d => this.isDirectory(d));

        let match: RegExpExecArray | null;
        while ((match = usingRegex.exec(cleaned)) !== null) {
            const ns = match[1];
            const parts = ns.split('.');
            // Try full namespace path and without leading project-name segment
            const variants = [parts, parts.length > 1 ? parts.slice(1) : []].filter(v => v.length > 0);
            for (const variant of variants) {
                let matched = false;
                for (const srcRoot of sourceRoots) {
                    const asFile = path.join(srcRoot, ...variant) + '.cs';
                    if (this.isFile(asFile)) {
                        addResolved(asFile);
                        matched = true;
                        break;
                    }
                    const asDir = path.join(srcRoot, ...variant);
                    if (this.isDirectory(asDir)) {
                        addResolved(asDir, true);
                        matched = true;
                        break;
                    }
                }
                if (matched) { break; }
            }
        }
    }

    // -------------------------------------------------------------------------
    // Generic fallback for other file types
    // -------------------------------------------------------------------------

    private static collectGenericRelativeLinks(
        content: string,
        fileDir: string,
        addResolved: (absPath: string | null) => void
    ): void {
        const regex = /['"](\.{1,2}\/[^'"\r\n]+)['"]/g;
        let match: RegExpExecArray | null;
        while ((match = regex.exec(content)) !== null) {
            const candidate = path.resolve(fileDir, this.stripQueryAndHash(match[1].trim()));
            if (this.isFile(candidate)) {
                addResolved(candidate);
            }
        }
    }

    // -------------------------------------------------------------------------
    // Utilities
    // -------------------------------------------------------------------------

    private static isFile(p: string): boolean {
        try {
            return fs.existsSync(p) && fs.statSync(p).isFile();
        } catch {
            return false;
        }
    }

    private static isDirectory(p: string): boolean {
        try {
            return fs.existsSync(p) && fs.statSync(p).isDirectory();
        } catch {
            return false;
        }
    }

    private static isExternalUrl(value: string): boolean {
        return /^(?:https?:|mailto:|tel:|javascript:|data:|#|\/\/)/i.test(value);
    }

    private static stripQueryAndHash(value: string): string {
        return value.split('#')[0].split('?')[0].trim();
    }

    private static stripBlockComments(content: string): string {
        return content.replace(/\/\*[\s\S]*?\*\//g, '');
    }

    private static stripJsonComments(content: string): string {
        return content
            .replace(/\/\*[\s\S]*?\*\//g, '')
            .replace(/(^|[^:\\])\/\/[^\r\n]*/g, '$1')
            .replace(/,\s*([}\]])/g, '$1');
    }

    private static findNearestFile(startDir: string, filenames: string[], stopAt?: string): string | null {
        let current = path.resolve(startDir);
        const stopResolved = stopAt ? path.resolve(stopAt) : undefined;
        while (true) {
            for (const name of filenames) {
                const candidate = path.join(current, name);
                if (this.isFile(candidate)) {
                    return candidate;
                }
            }
            if (stopResolved && current.toLowerCase() === stopResolved.toLowerCase()) {
                return null;
            }
            const parent = path.dirname(current);
            if (parent === current) {
                return null;
            }
            current = parent;
        }
    }
}
