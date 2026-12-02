/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CancellationToken } from '../../../base/common/cancellation.js';
import { CancellationError } from '../../../base/common/errors.js';
import { Event } from '../../../base/common/event.js';
import { DisposableStore } from '../../../base/common/lifecycle.js';
import { generateUuid } from '../../../base/common/uuid.js';
import { IServerChannel } from '../../../base/parts/ipc/common/ipc.js';
import { localize } from '../../../nls.js';
import { IAIApplicationModel, IAIApplicationUsage, IOpenCodeGeneration, IOpenCodeGenerationResult } from '../common/aiApplications.js';

interface IOpenCodeEndpoint {
	readonly url: string;
	readonly headers: Record<string, string>;
}

interface IOpenCodeModel {
	readonly id: string;
	readonly providerID: string;
	readonly name: string;
	readonly enabled: boolean;
	readonly variants: readonly { readonly id: string }[];
	readonly limit?: { readonly context?: number };
}

/** Connects to the existing OpenCode V2 service without starting, replacing, or reconfiguring it. */
export class OpenCodeService {
	constructor(
		private readonly discover: () => Promise<IOpenCodeEndpoint | undefined> = async () => {
			const { Service } = await import('@opencode/client/service');
			const endpoint = await Service.discover({ version: version => version.startsWith('2.') });
			return endpoint ? { url: endpoint.url, headers: Service.headers(endpoint) || {} } : undefined;
		},
		private readonly fetcher: typeof fetch = fetch,
	) { }

	async models(directory: string | undefined, token: CancellationToken): Promise<readonly IAIApplicationModel[]> {
		const endpoint = await this.endpoint(token);
		const query = new URLSearchParams();
		if (directory) { query.set('location[directory]', directory); }
		const result = await this.request<{ data: readonly IOpenCodeModel[] }>(endpoint, `/api/model?${query}`, 'GET', undefined, token);
		if (!Array.isArray(result.data)) { throw this.invalidResponse(); }
		return result.data.filter(model => model?.enabled && typeof model.id === 'string' && typeof model.providerID === 'string' && typeof model.name === 'string').map(model => ({
			id: model.id, providerID: model.providerID, name: model.name,
			variants: Array.isArray(model.variants) ? model.variants.filter((variant: { id: string }) => typeof variant?.id === 'string' && /^[\w.-]{1,80}$/.test(variant.id)).map((variant: { id: string }) => variant.id) : [],
			...(typeof model.limit?.context === 'number' && Number.isFinite(model.limit.context) && model.limit.context > 0 ? { contextLimit: model.limit.context } : {}),
		}));
	}

	async generate(input: IOpenCodeGeneration, token: CancellationToken): Promise<string> {
		return (await this.generateDetailed(input, token)).text;
	}

	async generateDetailed(input: IOpenCodeGeneration, token: CancellationToken): Promise<IOpenCodeGenerationResult> {
		if (!input || typeof input.prompt !== 'string' || !input.prompt.trim() || input.prompt.length > 2_000_000 || !input.model || typeof input.model.id !== 'string' || !input.model.id || typeof input.model.providerID !== 'string' || !input.model.providerID) {
			throw new Error(localize('aiApps.invalidRequest', "Choose an OpenCode model and enter a message."));
		}
		const endpoint = await this.endpoint(token);
		// Transient generation has no OpenCode tools. Meri Code retains its own workspace permissions.
		const id = `ses_${generateUuid().replaceAll('-', '')}`;
		try {
			const created = await this.request<{ data: { id: string } }>(endpoint, '/api/session', 'POST', {
				id, title: 'Meri Code', model: input.model,
				...(input.directory ? { location: { directory: input.directory } } : {}),
				permissions: [{ action: '*', resource: '*', effect: 'deny' }],
			}, token);
			if (created.data?.id !== id) { throw this.invalidResponse(); }
			const result = await this.request<{
				data: {
					text: string;
					reasoning?: string;
					thinking?: string;
					tokens?: { input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number } };
					cost?: number;
				};
			}>(endpoint, `/api/session/${encodeURIComponent(id)}/generate`, 'POST', { prompt: input.prompt }, token, 300_000);
			if (typeof result.data?.text !== 'string' || !result.data.text.trim()) { throw this.invalidResponse(); }
			const tokens = parseOpenCodeTokens(result.data.tokens, result.data.cost);
			const thinking = typeof result.data.reasoning === 'string' ? result.data.reasoning : typeof result.data.thinking === 'string' ? result.data.thinking : undefined;
			return { text: result.data.text, ...(thinking ? { thinking } : {}), ...(tokens ? { tokens } : {}), ...(typeof result.data.cost === 'number' ? { cost: result.data.cost } : {}) };
		} finally {
			// Only the temporary session created above is removed, including after cancellation.
			await this.request(endpoint, `/api/session/${encodeURIComponent(id)}`, 'DELETE', undefined, CancellationToken.None).catch(() => { /* The service may have closed. */ });
		}
	}

	private async endpoint(token: CancellationToken): Promise<IOpenCodeEndpoint> {
		if (token.isCancellationRequested) { throw new CancellationError(); }
		const endpoint = await this.discover();
		if (token.isCancellationRequested) { throw new CancellationError(); }
		if (!endpoint) { throw new Error(localize('aiApps.openCodeUnavailable', "Open OpenCode V2 on this computer, connect your provider there, then try Detect OpenCode again.")); }
		return endpoint;
	}

	private async request<T>(endpoint: IOpenCodeEndpoint, route: string, method: string, body: object | undefined, token: CancellationToken, timeout = 10_000): Promise<T> {
		if (token.isCancellationRequested) { throw new CancellationError(); }
		const lifetime = new DisposableStore();
		try {
			const signal = AbortSignal.any([CancellationToken.toAbortSignal(token, lifetime), AbortSignal.timeout(timeout)]);
			const response = await this.fetcher(new URL(route, endpoint.url), {
				method, headers: { ...endpoint.headers, 'Content-Type': 'application/json', 'Accept': 'application/json' },
				body: body ? JSON.stringify(body) : undefined, signal, credentials: 'omit', redirect: 'error',
			});
			if (!response.ok) {
				await response.body?.cancel();
				throw new Error(localize('aiApps.openCodeHttpError', "OpenCode returned HTTP {0}. Check the provider connection and model in OpenCode.", response.status));
			}
			const reader = response.body?.getReader();
			if (!reader) { throw this.invalidResponse(); }
			try {
				const decoder = new TextDecoder();
				let text = '';
				let bytes = 0;
				while (true) {
					const chunk = await reader.read();
					if (token.isCancellationRequested) { throw new CancellationError(); }
					if (chunk.done) { return JSON.parse(text + decoder.decode()) as T; }
					bytes += chunk.value.byteLength;
					if (bytes > 16_000_000) { throw this.invalidResponse(); }
					text += decoder.decode(chunk.value, { stream: true });
				}
			} finally {
				await reader.cancel().catch(() => { /* Already aborted. */ });
				reader.releaseLock();
			}
		} catch (error) {
			if (token.isCancellationRequested) { throw new CancellationError(); }
			if (error instanceof SyntaxError) { throw this.invalidResponse(); }
			if (error instanceof Error && error.name === 'TimeoutError') {
				throw new Error(localize('aiApps.openCodeTimeout', "The OpenCode model timed out before finishing. Try again or use a lower reasoning level."));
			}
			if (error instanceof TypeError) {
				throw new Error(localize('aiApps.openCodeNetworkError', "The OpenCode service did not respond. Make sure OpenCode is running and try again."));
			}
			throw error;
		} finally { lifetime.dispose(); }
	}

	private invalidResponse(): Error { return new Error(localize('aiApps.openCodeResponse', "OpenCode returned an unsupported response. Update OpenCode V2 and try again.")); }
}

/** Exposes model discovery and text generation only, with no arbitrary shell or HTTP access. */
export class AIApplicationsChannel implements IServerChannel {
	constructor(private readonly service = new OpenCodeService()) { }

	listen<T>(): Event<T> { throw new Error('Invalid listen'); }

	async call<T>(_context: string, command: string, args: { directory?: string } | IOpenCodeGeneration, token: CancellationToken = CancellationToken.None): Promise<T> {
		if (args?.directory !== undefined && typeof args.directory !== 'string') { throw new Error('Invalid directory'); }
		if (command === 'opencode.models') { return await this.service.models(args?.directory, token) as T; }
		if (command === 'opencode.generate') { return await this.service.generate(args as IOpenCodeGeneration, token) as T; }
		if (command === 'opencode.generateDetailed') { return await this.service.generateDetailed(args as IOpenCodeGeneration, token) as T; }
		throw new Error('Invalid call');
	}
}

function parseOpenCodeTokens(tokens: { input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number } } | undefined, cost: number | undefined): IAIApplicationUsage | undefined {
	if (!tokens && typeof cost !== 'number') { return undefined; }
	const input = typeof tokens?.input === 'number' && Number.isFinite(tokens.input) ? tokens.input : undefined;
	const output = typeof tokens?.output === 'number' && Number.isFinite(tokens.output) ? tokens.output : undefined;
	const reasoning = typeof tokens?.reasoning === 'number' && Number.isFinite(tokens.reasoning) ? tokens.reasoning : undefined;
	const cacheRead = typeof tokens?.cache?.read === 'number' && Number.isFinite(tokens.cache.read) ? tokens.cache.read : undefined;
	const cacheWrite = typeof tokens?.cache?.write === 'number' && Number.isFinite(tokens.cache.write) ? tokens.cache.write : undefined;
	const total = (input || 0) + (output || 0) + (reasoning || 0) + (cacheRead || 0) + (cacheWrite || 0);
	return {
		...(input !== undefined ? { input } : {}),
		...(output !== undefined ? { output } : {}),
		...(reasoning !== undefined ? { reasoning } : {}),
		...(cacheRead !== undefined ? { cacheRead } : {}),
		...(cacheWrite !== undefined ? { cacheWrite } : {}),
		...(total > 0 ? { total } : {}),
		...(typeof cost === 'number' && Number.isFinite(cost) ? { cost } : {}),
	};
}
