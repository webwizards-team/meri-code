/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CancellationTokenSource } from '../../out/vs/base/common/cancellation.js';
import { OpenCodeService } from '../../out/vs/platform/ai/node/openCodeService.js';

/** Connects the local web workbench to OpenCode without exposing service credentials to the browser. */
export function createAIApplicationBridge(origin, service = new OpenCodeService(), directory = process.cwd()) {
	return async (request, response) => {
		const reply = (status, value) => {
			if (response.destroyed) { return; }
			response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
			response.end(JSON.stringify(value));
		};
		if (request.method !== 'POST' || request.headers.origin !== origin || request.headers.host !== new URL(origin).host) {
			reply(403, { error: { message: 'Connected apps only accept requests from their own workbench.' } });
			return;
		}
		if (!request.headers['content-type']?.toLowerCase().startsWith('application/json')) { reply(415, { error: { message: 'Use application/json.' } }); return; }
		const source = new CancellationTokenSource();
		const abort = () => source.cancel();
		request.on('aborted', abort);
		response.on('close', abort);
		try {
			const chunks = [];
			let size = 0;
			for await (const chunk of request) {
				size += chunk.length;
				if (size > 2_100_000) { reply(413, { error: { message: 'The app request is too large.' } }); return; }
				chunks.push(chunk);
			}
			let input;
			try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
			catch { reply(400, { error: { message: 'Invalid app request.' } }); return; }
			if (!input || typeof input !== 'object' || Array.isArray(input) || input.directory !== undefined && typeof input.directory !== 'string') { reply(400, { error: { message: 'Invalid app request.' } }); return; }
			const pathname = new URL(request.url, origin).pathname;
			if (pathname === '/ai-chat/apps/opencode/models') { reply(200, { data: await service.models(input.directory || directory, source.token) }); }
			else if (pathname === '/ai-chat/apps/opencode/generate') {
				const payload = { ...input, directory: input.directory || directory };
				if (input.detailed === true && typeof service.generateDetailed === 'function') {
					reply(200, { data: await service.generateDetailed(payload, source.token) });
				} else {
					reply(200, { data: await service.generate(payload, source.token) });
				}
			}
			else { reply(404, { error: { message: 'Unknown app operation.' } }); }
		} catch (error) {
			if (!source.token.isCancellationRequested) { reply(502, { error: { message: error instanceof Error ? error.message : 'Could not connect to OpenCode.' } }); }
		} finally {
			request.off('aborted', abort);
			response.off('close', abort);
			source.dispose(true);
		}
	};
}
