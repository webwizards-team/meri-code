/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const allowedHeaders = new Set(['authorization', 'api-key', 'x-api-key', 'x-goog-api-key', 'anthropic-version', 'content-type', 'accept']);

/** A loopback preview proxy, usable only by its own workbench origin. Never logs credentials. */
export function createModelProxy(origin, fetcher = fetch) {
	return async (request, response) => {
		const reply = (status, message) => {
			response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
			response.end(JSON.stringify({ error: { message } }));
		};
		if (request.method !== 'POST' || request.headers.origin !== origin || request.headers.host !== new URL(origin).host) {
			reply(403, 'The model proxy only accepts requests from its own workbench.');
			return;
		}
		if (!request.headers['content-type']?.toLowerCase().startsWith('application/json')) { reply(415, 'Use application/json.'); return; }
		const controller = new AbortController();
		const abort = () => controller.abort();
		request.on('aborted', abort);
		response.on('close', abort);
		try {
			const chunks = [];
			let size = 0;
			for await (const chunk of request) {
				size += chunk.length;
				if (size > 2_000_000) { reply(413, 'The model request is too large.'); return; }
				chunks.push(chunk);
			}
			let payload;
			let target;
			let method;
			try {
				payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
				target = new URL(payload.url);
				method = payload.method || 'POST';
				if (!['GET', 'POST'].includes(method) || !payload.headers || typeof payload.headers !== 'object' || Array.isArray(payload.headers)) { throw new Error(); }
				if (method === 'POST') { if (typeof payload.body !== 'string') { throw new Error(); } JSON.parse(payload.body); }
				else if (payload.body !== undefined) { throw new Error(); }
				const local = ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname) || target.hostname.endsWith('.localhost');
				if ((target.protocol !== 'https:' && !(local && target.protocol === 'http:')) || target.username || target.password || target.hash) { throw new Error(); }
				if (![...target.searchParams.keys()].every(key => key === 'api-version' || key === 'alt')) { throw new Error(); }
				if (method === 'GET' ? !local || !/(\/v1\/models|\/api\/tags)$/.test(target.pathname) : !/(\/chat\/completions|\/responses|\/messages|\/api\/chat|:generateContent|:streamGenerateContent)$/.test(target.pathname)) { throw new Error(); }
			} catch { reply(400, 'Invalid model endpoint or request. Use HTTPS, or HTTP localhost, with credentials in headers.'); return; }
			const headers = { 'content-type': 'application/json' };
			for (const [name, value] of Object.entries(payload.headers)) {
				if (!allowedHeaders.has(name.toLowerCase()) || typeof value !== 'string' || /[\r\n]/.test(value)) { reply(400, 'Unsupported model request header.'); return; }
				headers[name.toLowerCase()] = value;
			}
			const upstream = await fetcher(target, { method, headers, body: payload.body, redirect: 'error', credentials: 'omit', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]) });
			response.writeHead(upstream.status, {
				'Content-Type': upstream.headers.get('content-type') || 'application/octet-stream',
				'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no',
			});
			response.flushHeaders();
			if (upstream.body) { await pipeline(Readable.fromWeb(upstream.body), response); } else { response.end(); }
		} catch {
			if (response.headersSent) { response.destroy(); }
			else if (!response.destroyed) { reply(502, 'The proxy could not reach the model provider. Check the API URL, network, and TLS certificate.'); }
		} finally {
			request.off('aborted', abort);
			response.off('close', abort);
			controller.abort();
		}
	};
}
