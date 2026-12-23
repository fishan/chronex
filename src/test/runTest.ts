// src/test/runTest.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */
import * as path from 'path';
import * as fs from 'fs';
import { runTests } from '@vscode/test-electron';

async function main() {
    try {
        const extensionDevelopmentPath = 'e:\\git\\chronex';
        console.log('Extension development path:', extensionDevelopmentPath);
        console.log('Does path exist?', fs.existsSync(extensionDevelopmentPath));
        if (!fs.existsSync(extensionDevelopmentPath)) {
            throw new Error(`Project directory does not exist: ${extensionDevelopmentPath}`);
        }

        const extensionTestsPath = path.resolve(__dirname, './suite/index');

        console.log('Extension tests path:', extensionTestsPath);
        console.log('Does tests path exist?', fs.existsSync(extensionTestsPath + '.js'));

        const testWorkspace = 'e:\\git\\chronex\\src\\test\\fixture';

        console.log('Test workspace path:', testWorkspace);
        console.log('Does workspace exist?', fs.existsSync(testWorkspace));
        
        if (!fs.existsSync(testWorkspace)) {
            throw new Error(`Test workspace does not exist: ${testWorkspace}`);
        }

        console.log('Starting VS Code test run...');
        await runTests({
            extensionDevelopmentPath,
            extensionTestsPath,
            launchArgs: [
                '--folder-uri=file:///e:/git/chronex/src/test/fixture', 
                '--disable-extensions',
                '--no-sandbox', 
                '--verbose'
            ],            
            version: '1.93.0' 
        });
        console.log('VS Code test run completed.');
    } catch (err) {
        console.error('Failed to run tests:', err);
        process.exit(1);
    }
}

main();