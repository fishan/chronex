// src/test/suite/index.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */
import * as path from 'path';
import Mocha from 'mocha';
import { glob } from 'glob';

export function run(): Promise<void> {
    const reportsPath = path.resolve(__dirname, '../../../test-reports');
    const mocha = new Mocha({
        ui: 'tdd',
        color: true,
        timeout: 20000,
        reporter: 'mochawesome', 
        reporterOptions: {
            reportDir: reportsPath,
            reportFilename: 'test-report',
            quiet: true,
            inlineAssets: true 
        }
    });

    const testsRoot = path.resolve(__dirname, '..');
    console.log(`Mocha: Searching for tests in: ${testsRoot}`);

    return new Promise((c, e) => {
        glob('**/**.test.js', { cwd: testsRoot })
            .then(files => {
                if (files.length === 0) {
                    console.error('Mocha: No test files found!');
                    return e(new Error('No test files found matching **/**.test.js'));
                }
                
                console.log('Mocha: Found test files:', files);
                files.forEach(f => mocha.addFile(path.resolve(testsRoot, f)));

                try {
                    console.log('Mocha: Starting test run...');
                    mocha.run((failures: number) => {
                        if (failures > 0) {
                            console.error(`Mocha: ${failures} tests failed.`);
                            e(new Error(`${failures} tests failed.`));
                        } else {
                            console.log('Mocha: All tests passed!');
                            c();
                        }
                    });
                } catch (err) {
                    console.error('Mocha: Error during test run.', err);
                    e(err);
                }
            })
            .catch(err => {
                console.error('Mocha: Error globbing for test files.', err);
                return e(err);
            });
    });
}