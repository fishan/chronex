// src/services/ParserService.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { ICodeEntity } from '../models/chronicle.models';
import { IParserConfiguration } from '../models/parsing.models';
import { isBuiltinParserRegex, matchBuiltinParserRegex, precomputeCustomRuleMatches, analyzeSourceComments } from '../utils';

export class ParserService {
    private config: IParserConfiguration = {};
    private configPath: string | null = null;

    constructor(private workspaceRoot: string) {
    }

    public initialize(storageRoot: string): void {
        this.configPath = path.join(storageRoot, 'chronex.parsers.json');
        this.loadConfiguration();
    }

    private loadConfiguration(): void {
        if (!this.configPath) { return; }
        if (fs.existsSync(this.configPath)) {
            try {
                const rawConfig = fs.readFileSync(this.configPath, 'utf-8');
                this.config = JSON.parse(rawConfig);
            } catch (error) {
                console.error('[Chronex] Error parsing chronex.parsers.json. Using default configuration.', error);
                this.createDefaultConfiguration();
            }
        } else {
            this.createDefaultConfiguration();
        }
    }

    private createDefaultConfiguration(): void {
        if (!this.configPath) {
            console.error('[Chronex] ParserService: configPath is not set. Cannot create default configuration.');
            return;
        }
        const defaultConfig: IParserConfiguration = {
            "imports": {
                "displayName": "Imports & Includes",
                "rules": [
                    { "id": "js-import", "regex": "import(?:\\s+.*\\s+from\\s+)?['\"]([^'\"]+)['\"]", "labelCaptureGroup": 1 },
                    { "id": "js-require", "regex": "require\\(['\"]([^'\"]+)['\"]\\)", "labelCaptureGroup": 1 },
                    { "id": "python-import", "regex": "^(?:from\\s+[\\w.]+\\s+)?import\\s+([\\w., ]+)", "labelCaptureGroup": 1 },
                    { "id": "go-import", "regex": "^\\s*\"([^\"]+)\"", "labelCaptureGroup": 1 },
                    { "id": "c-include", "regex": "#include\\s+[<\"]([^>\"]+)[>\"]", "labelCaptureGroup": 1 },
                    { "id": "java-import", "regex": "^import\\s+([\\w.]+);", "labelCaptureGroup": 1 },
                    { "id": "rust-use", "regex": "^use\\s+([\\w:]+);", "labelCaptureGroup": 1 }
                ]
            },
            "classes": {
                "displayName": "Classes & Structs",
                "rules": [
                    { "id": "js-class", "regex": "class\\s+([\\w$]+)(?:\\s+extends\\s+[\\w$.]+)?", "labelCaptureGroup": 1 },
                    { "id": "python-class", "regex": "^class\\s+([\\w]+)(?:\\(.*\\))?:", "labelCaptureGroup": 1 },
                    { "id": "cpp-class", "regex": "^(?:class|struct)\\s+([\\w]+)", "labelCaptureGroup": 1 },
                    { "id": "java-class", "regex": "(?:public|private|protected)?\\s*(?:static|final|abstract)?\\s*class\\s+([\\w]+)", "labelCaptureGroup": 1 },
                    { "id": "go-struct", "regex": "^type\\s+([\\w]+)\\s+struct", "labelCaptureGroup": 1 }
                ]
            },
            "functions": {
                "displayName": "Functions & Methods",
                "rules": [
                    { "id": "js-function-keyword", "regex": "^\\s*(?:export\\s+)?(?:default\\s+)?(async\\s+)?function\\s*\\*?\\s+([a-zA-Z_$][a-zA-Z0-9_$]*)\\s*\\(", "labelCaptureGroup": 2 },
                    { "id": "js-arrow-function-const", "regex": "^\\s*(?:export\\s+)?(?:const|let|var)\\s+([a-zA-Z_$][a-zA-Z0-9_$]+)\\s*=\\s*(?:async)?\\s*\\(.*\\)\\s*=>", "labelCaptureGroup": 1 },
                    { "id": "js-class-method", "regex": "^\\s*(?:public\\s+|private\\s+|protected\\s+)?(?:static\\s+|get\\s+|set\\s+)?(async\\s+)?\\*?\\s*([a-zA-Z_$][a-zA-Z0-9_$]+)\\s*\\(.*\\)\\s*\\{?", "labelCaptureGroup": 2 },
                    { "id": "python-def", "regex": "^\\s*(async\\s+)?def\\s+([a-zA-Z_][a-zA-Z0-9_]+)\\s*\\(", "labelCaptureGroup": 2 },
                    { "id": "go-func", "regex": "^func(?:\\s+\\([^)]+\\))?\\s+([a-zA-Z_][a-zA-Z0-9_]*)\\s*\\(", "labelCaptureGroup": 1 },
                    { "id": "cpp-function", "regex": "^[\\w:<>\\s*&,]+\\s+([a-zA-Z_][\\w:~]*)\\s*\\([^)]*\\)\\s*(?:const)?\\s*\\{?", "labelCaptureGroup": 1 },
                    { "id": "java-method", "regex": "(?:public|private|protected)?\\s*(?:static|final|abstract|synchronized)?\\s*[\\w<>\\[\\].,?]+\\s+([a-zA-Z_][a-zA-Z0-9_]*)\\s*\\(", "labelCaptureGroup": 1 },
                    { "id": "rust-fn", "regex": "^\\s*(?:pub\\s+)?(?:async\\s+)?fn\\s+([a-zA-Z_][a-zA-Z0-9_]*)\\s*\\(?", "labelCaptureGroup": 1 }
                ]
            },
            "variables": {
                "displayName": "Variables",
                "rules": [
                    { "id": "js-assignment", "regex": "(const|let|var)\\s+([\\w${}, \\[\\]]+)\\s*=", "labelCaptureGroup": 2 }
                ]
            },
            "comments": {
                "displayName": "Comments",
                "rules": [
                    { "id": "slash-comment", "regex": "//\\s*(.*)", "labelCaptureGroup": 1 },
                    { "id": "hash-comment", "regex": "#\\s*(.*)", "labelCaptureGroup": 1 },
                    { "id": "block-comment-start", "regex": "/\\*\\*?\\s*(.*)", "labelCaptureGroup": 1 }
                ]
            },
            "logs": {
                "displayName": "Console Logs & Prints",
                "rules": [
                    { "id": "console-log", "regex": "console\\.(?:log|error|warn|info|debug|table)\\(([^)]*)\\)", "labelCaptureGroup": 1 },
                    { "id": "python-print", "regex": "print\\(([^)]*)\\)", "labelCaptureGroup": 1 }
                ]
            },
            "jsonProperties": {
                "displayName": "JSON Properties",
                "rules": [
                    { "id": "json-key-value", "regex": "^\\s*\"([^\"]+)\"\\s*:\\s*(?:(\".*?\")|(true|false|null|-?\\d+(?:\\.\\d+)?)),?", "labelCaptureGroup": 1 }
                ]
            },
            "markdown_headers": {
                "displayName": "Markdown Headers",
                "rules": [
                    { "id": "h1", "regex": "^#\\s+(.*)", "labelCaptureGroup": 1 },
                    { "id": "h2", "regex": "^##\\s+(.*)", "labelCaptureGroup": 1 },
                    { "id": "h3", "regex": "^###\\s+(.*)", "labelCaptureGroup": 1 }
                ]
            }
        };

        this.config = defaultConfig;
        try {
            fs.mkdirSync(path.dirname(this.configPath), { recursive: true });
            fs.writeFileSync(this.configPath, JSON.stringify(defaultConfig, null, 4));
        } catch (error) {
            console.error('[Chronex] CRITICAL: Could not write default chronex.parsers.json.', error);
            vscode.window.showErrorMessage('Chronicle failed to create the default parser configuration file.');
        }
    }

    public getEntities(
        content: string,
        filePath: string = '',
        startLineNumber: number = 1,
        precomputedCustom?: Map<string, Map<number, Array<string | undefined>>>,
        deadlineMs?: number
    ): ICodeEntity[] {
        const EXCLUDED_FUNCTION_NAMES = new Set([
            'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'try', 'catch',
            'finally', 'throw', 'return', 'break', 'continue', 'import', 'from',
            'export', 'default', 'class', 'interface', 'extends', 'implements',
            'function', 'var', 'let', 'const', 'new', 'delete', 'typeof', 'instanceof',
            'void', 'this', 'super', 'null', 'undefined', 'true', 'false', 'in',
            'debugger', 'with', 'yield', 'await', 'async', 'static', 'public', 'private',
            'protected', 'package', 'abstract', 'final', 'native', 'synchronized',
            'transient', 'volatile', 'strictfp', 'goto', 'enum', 'assert', 'def',
            'lambda', 'print', 'len', 'range', 'list', 'dict', 'tuple', 'set', 'str',
            'int', 'float', 'bool', 'complex', 'type', 'is', 'not', 'and', 'or', 'pass',
            'raise', 'except', 'global', 'nonlocal', 'assert', 'del', 'exec', 'eval'
        ]);

        const rootEntities: ICodeEntity[] = [];
        const lines = content.split('\n');
        const filePrefix = filePath ? `${filePath.replace(/[^a-zA-Z0-9]/g, '_')}_` : '';
        const isIndentBased = filePath.endsWith('.py');

        if (filePath.toLowerCase().endsWith('.md')) {
            return [{
                id: `${filePrefix}plaintext_content_1`,
                label: path.basename(filePath) || 'Markdown Content',
                type: 'plaintext',
                signature: `Full content of ${path.basename(filePath) || 'the file'}`,
                content: content,
                startLine: 1,
                endLine: lines.length,
                children: []
            }];
        }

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
                // Улучшенная логика для Python (Indent based)
                let firstBodyLineIndex = -1;
                
                // Ищем первую непустую строку тела
                for (let j = startIndex + 1; j < lines.length; j++) {
                    if (lines[j].trim() !== '') {
                        firstBodyLineIndex = j;
                        break;
                    }
                }

                // Если тело не найдено (функция-пустышка или конец файла)
                if (firstBodyLineIndex === -1) {
                    return startIndex;
                }

                const bodyIndent = getIndent(lines[firstBodyLineIndex]);
                
                // Если отступ тела не больше отступа заголовка -> это не тело
                if (bodyIndent <= baseIndent) {
                    return startIndex;
                }

                // Ищем строку, где отступ станет меньше или равен базовому (конец блока)
                for (let j = firstBodyLineIndex + 1; j < lines.length; j++) {
                    const line = lines[j];
                    
                    // Пропускаем пустые строки при сканировании, чтобы не "рвать" блок раньше времени
                    if (line.trim() === '') {
                        continue;
                    }

                    if (getIndent(line) < bodyIndent) {
                        // Нашли следующую инструкцию или функцию.
                        // Нужно вернуть индекс последней строки *текущей* функции.
                        // Отступаем назад, пропуская пустые строки-разделители.
                        let endLine = j - 1;
                        while (endLine > startIndex && lines[endLine].trim() === '') {
                            endLine--;
                        }
                        return endLine;
                    }
                }
                
                // Если дошли до конца файла
                let endLine = lines.length - 1;
                while (endLine > startIndex && lines[endLine].trim() === '') {
                    endLine--;
                }
                return endLine;
            }
        };

        const effectiveDeadline = deadlineMs ?? (Date.now() + 500);
        const entityTypes = Object.keys(this.config);
        const commentInfo = analyzeSourceComments(lines, filePath);
        const codeLines = commentInfo.map(ci => ci.codeOnlyLine);
        let customMatches = precomputedCustom;
        if (!customMatches) {
            const allPatterns: string[] = [];
            for (const et of entityTypes) {
                if (et === 'comments') { continue; }
                const group = this.config[et];
                if (!group || !Array.isArray(group.rules)) { continue; }
                for (const rule of group.rules) {
                    if (rule && typeof rule.regex === 'string') {
                        allPatterns.push(rule.regex);
                    }
                }
            }
            customMatches = precomputeCustomRuleMatches(allPatterns, codeLines);
        }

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
            const cInfo = commentInfo[i];

            // Pure comment lines (//, #, /* ... */, /** ... */, Python docstrings) MUST NEVER
            // be matched as functions, classes, imports, or variables, and MUST NEVER swallow following code.
            if (cInfo && cInfo.isPureComment) {
                const endIdx = Math.max(i, Math.min(lines.length - 1, cInfo.commentBlockEnd));
                if (this.config['comments'] && rawLine.trim().length > 0) {
                    const commentText = lines.slice(i, endIdx + 1).join('\n');
                    rootEntities.push({
                        id: `${filePrefix}comments_${currentLineNumber}`,
                        label: cInfo.commentLabel.slice(0, 120),
                        type: 'comment',
                        signature: rawLine.trim(),
                        content: commentText,
                        startLine: currentLineNumber,
                        endLine: startLineNumber + endIdx,
                        children: []
                    });
                }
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
                const group = this.config[currentEntityType];
                if (!group) { continue; }

                for (const rule of group.rules) {
                    const match = isBuiltinParserRegex(rule.regex)
                        ? matchBuiltinParserRegex(rule.regex, line)
                        : (customMatches.get(rule.regex)?.get(globalLineIdx) ?? null);
                    if (match) {
                        let label = match[rule.labelCaptureGroup] || match[0] || '';
                        let trimmedLabel = label.trim();

                        if (currentEntityType === 'functions' && EXCLUDED_FUNCTION_NAMES.has(trimmedLabel)) {
                            continue;
                        }

                        let closingIndex = i;
                        let signatureEndIndex = i;
                        let openingBraceIndex = -1;

                        if (['classes', 'functions'].includes(currentEntityType)) {
                            if (!isIndentBased) {
                                const scanLimit = Math.min(lines.length, i + 8);
                                for (let k = i; k < scanLimit; k++) {
                                    const scanCode = commentInfo[k] ? commentInfo[k].codeOnlyLine : lines[k];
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
                        } else {
                            closingIndex = i;
                        }

                        const entityContent = lines.slice(i, closingIndex + 1).join('\n');

                        const newEntity: ICodeEntity = {
                            id: `${filePrefix}${currentEntityType}_${trimmedLabel}_${currentLineNumber}`,
                            label: trimmedLabel,
                            type: currentEntityType === 'classes' ? 'class' : currentEntityType.slice(0, -1),
                            signature: lines.slice(i, signatureEndIndex + 1).join('\n').trim(),
                            content: entityContent,
                            startLine: currentLineNumber,
                            endLine: startLineNumber + closingIndex,
                            children: []
                        };

                        if (currentEntityType === 'classes' && openingBraceIndex !== -1 && closingIndex > openingBraceIndex) {
                            const bodyEndExclusive = isIndentBased ? closingIndex + 1 : closingIndex;
                            const bodyContent = lines.slice(openingBraceIndex + 1, bodyEndExclusive).join('\n');
                            const bodyStartLine = startLineNumber + (openingBraceIndex + 1);
                            newEntity.children = this.getEntities(bodyContent, filePath, bodyStartLine, customMatches, effectiveDeadline);
                        }

                        rootEntities.push(newEntity);
                        i = closingIndex + 1;
                        entityFound = true;
                        break;
                    }
                }
                if (entityFound) { break; }
            }

            if (!entityFound) { i++; }
        }

        if (rootEntities.length === 0 && content.trim().length > 0) {
            rootEntities.push({
                id: `${filePrefix}plaintext_content_1`,
                label: path.basename(filePath) || 'Text Content',
                type: 'plaintext',
                signature: `Full content of ${path.basename(filePath) || 'the file'}`,
                content: content,
                startLine: 1,
                endLine: lines.length,
                children: []
            });
        }
        return rootEntities;
    }
}