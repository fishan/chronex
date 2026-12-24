/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { defineConfig } from '@vscode/test-cli';

const tempWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'chronex-vscode-fixture-'));

export default defineConfig({
	files: 'out/test/**/*.test.js',
	version: '1.107.0',
	workspaceFolder: tempWorkspace,
	mocha: {
		ui: 'tdd',
		timeout: 60000,
	}
});

