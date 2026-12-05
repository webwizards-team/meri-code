/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { spawn } from 'child_process';
import { stat } from 'fs/promises';
import * as path from '../../../base/common/path.js';
import { CancellationToken } from '../../../base/common/cancellation.js';
import { CancellationError } from '../../../base/common/errors.js';
import { Event } from '../../../base/common/event.js';
import { DisposableStore } from '../../../base/common/lifecycle.js';
import { IServerChannel } from '../../../base/parts/ipc/common/ipc.js';
import { localize } from '../../../nls.js';
import { IAIChatCommandRequest, IAIChatCommandResult } from '../common/aiApplications.js';

const MAX_COMMAND_LENGTH = 4_000;
const MAX_OUTPUT_BYTES = 48_000;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 60_000;

/** Runs user-approved commands inside a validated local directory with bounded output and cancellation. */
export class WorkspaceCommandService {
	async runCommand(request: IAIChatCommandRequest, token: CancellationToken = CancellationToken.None): Promise<IAIChatCommandResult> {
		if (token.isCancellationRequested) {
			throw new CancellationError();
		}
		const command = typeof request?.command === 'string' ? request.command.trim() : '';
		if (!command || command.length > MAX_COMMAND_LENGTH) {
			throw new Error(localize('aiChat.invalidShellCommand', "Enter a valid non-empty command up to {0} characters.", MAX_COMMAND_LENGTH));
		}
		const rawCwd = typeof request?.cwd === 'string' ? request.cwd.trim() : '';
		if (!rawCwd || !path.isAbsolute(rawCwd)) {
			throw new Error(localize('aiChat.invalidCommandCwd', "Workspace command requires an existing absolute folder path."));
		}
		const cwd = path.resolve(rawCwd);
		const cwdStat = await stat(cwd).catch(() => undefined);
		if (!cwdStat?.isDirectory()) {
			throw new Error(localize('aiChat.missingCommandCwd', "The target working directory does not exist."));
		}
		if (token.isCancellationRequested) {
			throw new CancellationError();
		}

		const timeoutMs = typeof request.timeoutMs === 'number' && Number.isFinite(request.timeoutMs)
			? Math.min(Math.max(Math.round(request.timeoutMs), 1_000), MAX_TIMEOUT_MS)
			: DEFAULT_TIMEOUT_MS;

		const isWin = process.platform === 'win32';
		return await new Promise<IAIChatCommandResult>((resolve, reject) => {
			const child = spawn(command, [], {
				cwd,
				shell: true,
				windowsHide: true,
				detached: !isWin,
				stdio: ['ignore', 'pipe', 'pipe'],
			});

			const chunks: Buffer[] = [];
			let bytes = 0;
			let truncated = false;
			let timedOut = false;
			let settled = false;
			let timeoutGrace: ReturnType<typeof setTimeout> | undefined;
			const disposables = new DisposableStore();

			const killTree = () => {
				if (child.exitCode !== null || child.signalCode !== null) {
					return;
				}
				try {
					if (isWin && child.pid) {
						const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
						killer.on('error', () => { try { child.kill(); } catch { /* Process already exited. */ } });
						killer.on('close', exitCode => {
							if (exitCode !== 0) {
								try { child.kill(); } catch { /* Process already exited. */ }
							}
						});
					} else if (child.pid) {
						process.kill(-child.pid, 'SIGKILL');
					} else {
						child.kill('SIGKILL');
					}
				} catch {
					try { child.kill(); } catch { /* Process already exited. */ }
				}
			};

			const finish = (err?: unknown, code?: number) => {
				if (settled) {
					return;
				}
				settled = true;
				clearTimeout(timer);
				clearTimeout(timeoutGrace);
				disposables.dispose();
				if (err) {
					reject(err);
					return;
				}
				const rawOutput = Buffer.concat(chunks).toString('utf8');
				const output = truncated ? `${rawOutput}\n[Output truncated]` : rawOutput;
				resolve({
					exitCode: typeof code === 'number' ? code : 1,
					output,
					timedOut: Boolean(timedOut),
					...(truncated ? { truncated: true } : {}),
				});
			};

			const appendChunk = (chunk: Buffer) => {
				if (bytes >= MAX_OUTPUT_BYTES) {
					truncated = true;
					return;
				}
				const remaining = MAX_OUTPUT_BYTES - bytes;
				if (chunk.byteLength > remaining) {
					chunks.push(chunk.subarray(0, remaining));
					bytes = MAX_OUTPUT_BYTES;
					truncated = true;
				} else {
					chunks.push(chunk);
					bytes += chunk.byteLength;
				}
			};

			child.stdout.on('data', appendChunk);
			child.stderr.on('data', appendChunk);
			child.on('error', error => finish(error));
			child.on('close', code => {
				if (token.isCancellationRequested) {
					finish(new CancellationError());
					return;
				}
				finish(undefined, code ?? 0);
			});

			const timer = setTimeout(() => {
				timedOut = true;
				killTree();
				timeoutGrace = setTimeout(() => finish(undefined, 1), 250);
			}, timeoutMs);

			disposables.add(token.onCancellationRequested(() => {
				killTree();
				finish(new CancellationError());
			}));
		});
	}
}

/** IPC channel exposing bounded workspace command execution to trusted desktop clients. */
export class AIWorkspaceCommandChannel implements IServerChannel {
	constructor(private readonly service = new WorkspaceCommandService()) { }

	listen<T>(): Event<T> { throw new Error('Invalid listen'); }

	async call<T>(_context: string, command: string, args: IAIChatCommandRequest, token: CancellationToken = CancellationToken.None): Promise<T> {
		if (command === 'workspace.runCommand') {
			return await this.service.runCommand(args, token) as T;
		}
		throw new Error('Invalid call');
	}
}
