/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import * as os from 'os';
import * as path from '../../../../base/common/path.js';
import { CancellationToken, CancellationTokenSource } from '../../../../base/common/cancellation.js';
import { isCancellationError } from '../../../../base/common/errors.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { WorkspaceCommandService } from '../../node/workspaceCommandService.js';

suite('Workspace command service', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();
	const nodeBin = `"${process.execPath}"`;

	test('runs a local command in an existing directory and returns exit code and output', async () => {
		const service = new WorkspaceCommandService();
		const cwd = os.tmpdir();
		const ok = await service.runCommand({
			command: `${nodeBin} -e "process.stdout.write('hello-meri'); process.stderr.write(' warn');"`,
			cwd,
		}, CancellationToken.None);
		assert.deepStrictEqual({ exitCode: ok.exitCode, timedOut: ok.timedOut, hasOut: ok.output.includes('hello-meri'), hasErr: ok.output.includes('warn') }, {
			exitCode: 0,
			timedOut: false,
			hasOut: true,
			hasErr: true,
		});

		const fail = await service.runCommand({
			command: `${nodeBin} -e "console.error('boom'); process.exit(3);"`,
			cwd,
		}, CancellationToken.None);
		assert.strictEqual(fail.exitCode, 3);
		assert.strictEqual(fail.timedOut, false);
		assert.ok(fail.output.includes('boom'));
	});

	test('rejects empty commands and invalid or non-absolute working directories', async () => {
		const service = new WorkspaceCommandService();
		await assert.rejects(service.runCommand({ command: '   ', cwd: os.tmpdir() }, CancellationToken.None), /non-empty command/);
		await assert.rejects(service.runCommand({ command: 'echo ok', cwd: 'relative/path' }, CancellationToken.None), /absolute folder/);
		await assert.rejects(service.runCommand({ command: 'echo ok', cwd: path.join(os.tmpdir(), 'definitely-missing-dir-meri-99999') }, CancellationToken.None), /does not exist/);
	});

	test('bounds excessive output and truncates cleanly', async () => {
		const service = new WorkspaceCommandService();
		const res = await service.runCommand({
			command: `${nodeBin} -e "process.stdout.write('x'.repeat(70000))"`,
			cwd: os.tmpdir(),
		}, CancellationToken.None);
		assert.strictEqual(res.exitCode, 0);
		assert.ok(res.output.length <= 49_000);
		assert.ok(res.output.includes('[Output truncated]'));
	});

	test('kills active child process cleanly when cancelled via CancellationToken', async () => {
		const service = new WorkspaceCommandService();
		const cts = store.add(new CancellationTokenSource());
		const timer = setTimeout(() => cts.cancel(), 80);
		try {
			await assert.rejects(
				service.runCommand({ command: `${nodeBin} -e "setTimeout(() => {}, 10000)"`, cwd: os.tmpdir() }, cts.token),
				isCancellationError,
			);
		} finally {
			clearTimeout(timer);
		}
	});

	test('terminates timed out commands and marks timedOut true', async () => {
		const service = new WorkspaceCommandService();
		const res = await service.runCommand({
			command: `${nodeBin} -e "setTimeout(() => {}, 8000)"`,
			cwd: os.tmpdir(),
			timeoutMs: 1000,
		}, CancellationToken.None);
		assert.strictEqual(res.timedOut, true);
	});
});
