// src/utils.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import * as path from 'path';
import { ITrack } from '../models/chronicle.models';

const themeColorToHexMap = new Map<string, string>([
    ['charts.blue', '#3FB8EF'],
    ['charts.green', '#A6E22E'],
    ['charts.yellow', '#f1c40f'],
    ['charts.purple', '#A176F1'],
    ['charts.orange', '#FC9621'],
    ['charts.red', '#F8265B'],
    ['charts.gray', '#7f8c8d']
]);

export function resolveThemeColor(themeColorId?: string): string {
    const fallbackColor = '#7f8c8d';
    if (!themeColorId) {
        return fallbackColor;
    }
    return themeColorToHexMap.get(themeColorId) || fallbackColor;
}

export function convertTrackTreeColors(track: ITrack): ITrack {
    const newTrack = JSON.parse(JSON.stringify(track));
    
    const convert = (t: ITrack): void => {
        t.color = resolveThemeColor(t.color);
        if (t.tracks) {
            t.tracks.forEach(convert);
        }
    };
    
    convert(newTrack);
    return newTrack;
}

export function getNonce(): string {
    let text = '';
    const possible = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    for (let i = 0; i < 32; i++) {
        text += possible.charAt(Math.floor(Math.random() * possible.length));
    }
    return text;
}

export function getLanguageFromFile(filePath: string): string {
    const extension = path.extname(filePath).toLowerCase();
    switch (extension) {
        // Web Development
        case '.ts': case '.tsx': return 'typescript';
        case '.js': case '.jsx': case '.mjs': case '.cjs': return 'javascript';
        case '.html': case '.htm': case '.xhtml': return 'html';
        case '.css': return 'css';
        case '.scss': case '.sass': return 'scss';
        case '.less': return 'less';
        case '.json': case '.bowerrc': case '.jshintrc': case '.jscsrc': case '.eslintrc': case '.babelrc': case '.webmanifest': return 'json';
        case '.xml': case '.xsd': case '.xsl': case '.svg': return 'xml';
        case '.php': return 'php';
        case '.pug': case '.jade': return 'pug';
        case '.hbs': case '.handlebars': return 'handlebars';
        case '.gql': case '.graphql': return 'graphql';
    
        // C-Family & System
        case '.c': case '.h': return 'c';
        case '.cpp': case '.cc': case '.cxx': case '.hpp': case '.hh': case '.hxx': return 'cpp';
        case '.cs': case '.csx': return 'csharp';
        case '.go': return 'go';
        case '.java': case '.class': return 'java';
        case '.swift': return 'swift';
        case '.kt': case '.kts': return 'kotlin';
        case '.rs': return 'rust';
        case '.objective-c': case '.m': return 'objective-c';
        case '.objective-cpp': case '.mm': return 'objective-cpp';
        
        // Scripting & Shell
        case '.py': case '.pyw': case '.rpy': return 'python';
        case '.rb': case '.rbx': case '.rjs': case '.gemspec': return 'ruby';
        case '.pl': case '.pm': return 'perl';
        case '.sh': case '.bash': return 'shell';
        case '.ps1': case '.psd1': case '.psm1': return 'powershell';
        case '.bat': case '.cmd': return 'bat';
        case '.lua': return 'lua';
    
        // .NET Platform
        case '.vb': return 'vb';
        case '.fs': case '.fsi': case '.fsx': return 'fsharp';
    
        // Data & Markup
        case '.sql': return 'sql';
        case '.md': case '.markdown': case '.mdown': case '.mkd': return 'markdown';
        case '.yaml': case '.yml': return 'yaml';
        case '.ini': return 'ini';
        case '.properties': case '.gitconfig': return 'ini';
        case '.toml': return 'toml';
        case '.dockerfile': case '.containerfile': return 'dockerfile';
        case '.r': return 'r';
        
        // Other
        case '.dart': return 'dart';
        case '.pas': case '.p': case '.pp': return 'pascal';
        case '.ex': case '.exs': return 'elixir';
        case '.erl': case '.hrl': return 'erlang';
        case '.clj': case '.cljs': case '.cljc': case '.edn': return 'clojure';
        case '.groovy': case '.gvy': case '.gy': case '.gsh': return 'groovy';
        case '.scala': case '.sc': case '.sbt': return 'scala';
        case '.redis': return 'redis';
        case '.sol': return 'sol'; // Solidity
    
        default:
            return 'plaintext';
    }
}