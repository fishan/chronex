import { defineConfig } from '@vscode/test-cli';

export default defineConfig({
	files: 'out/test/**/*.test.js',
	version: '1.107.0',
	workspaceFolder: './src/test/fixture',
	mocha: {
		ui: 'tdd',
		timeout: 60000,
	}
});

