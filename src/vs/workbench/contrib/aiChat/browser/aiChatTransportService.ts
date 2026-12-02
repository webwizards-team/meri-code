/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { mainWindow } from '../../../../base/browser/window.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { CancellationError } from '../../../../base/common/errors.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { localize } from '../../../../nls.js';
import { IAIApplicationModel, IOpenCodeGeneration, IOpenCodeGenerationResult } from '../../../../platform/ai/common/aiApplications.js';
import { IAIChatTransportOptions, IAIChatTransportService } from '../common/aiChatTransport.js';

/** Uses a host-configured trusted proxy when available, otherwise the browser connection. */
export class BrowserAIChatTransportService implements IAIChatTransportService {
	declare readonly _serviceBrand: undefined;

	async request(url: string, init: RequestInit, options: IAIChatTransportOptions): Promise<Response> {
		const proxy = options.transport === 'proxy' || options.transport !== 'direct' && !!options.proxyUrl?.trim();
		if (proxy && !options.proxyUrl?.trim()) {
			throw new Error(localize('aiChat.proxyRequired', "Enter the URL of a trusted model proxy, or choose Automatic or Direct connection."));
		}
		try {
			if (!proxy) { return await this.directRequest(url, init); }
			const proxyUrl = new URL(options.proxyUrl!, mainWindow.location.href);
			const local = ['localhost', '127.0.0.1', '[::1]'].includes(proxyUrl.hostname) || proxyUrl.hostname.endsWith('.localhost');
			if ((proxyUrl.protocol !== 'https:' && !(proxyUrl.protocol === 'http:' && local)) || proxyUrl.username || proxyUrl.password || proxyUrl.search || proxyUrl.hash) {
				throw new Error(localize('aiChat.invalidProxy', "Use an HTTPS proxy URL or HTTP localhost, without credentials, a query, or a fragment."));
			}
			return await fetch(proxyUrl.toString(), {
				method: 'POST', credentials: 'omit', redirect: 'error', signal: init.signal,
				headers: { 'Content-Type': 'application/json', 'Accept': new Headers(init.headers).get('Accept') || 'application/json' },
				body: JSON.stringify({ url, method: init.method || 'POST', headers: Object.fromEntries(new Headers(init.headers).entries()), body: init.body }),
			});
		} catch (error) {
			if (init.signal?.aborted) { throw init.signal.reason; }
			if (error instanceof TypeError) {
				throw new Error(proxy
					? localize('aiChat.proxyNetworkError', "Could not reach the model proxy. Check that the proxy server is running and its URL is correct.")
					: localize('aiChat.directNetworkError', "Could not reach the model directly. Check the API URL, network, and TLS certificate. In the web app, a provider that blocks browser requests needs a trusted model proxy; select Proxy in connection settings."));
			}
			throw error;
		}
	}

	protected directRequest(url: string, init: RequestInit): Promise<Response> {
		return fetch(url, init);
	}

	getOpenCodeModels(directory: string | undefined, token: CancellationToken): Promise<readonly IAIApplicationModel[]> {
		return this.applicationRequest('models', { directory }, token);
	}

	generateOpenCode(input: IOpenCodeGeneration, token: CancellationToken): Promise<string> {
		return this.applicationRequest('generate', input, token);
	}

	async generateOpenCodeDetailed(input: IOpenCodeGeneration, token: CancellationToken): Promise<IOpenCodeGenerationResult> {
		const result = await this.applicationRequest<string | IOpenCodeGenerationResult>('generate', { ...input, detailed: true }, token);
		return typeof result === 'string' ? { text: result } : result;
	}

	private async applicationRequest<T>(operation: string, input: object, token: CancellationToken): Promise<T> {
		if (token.isCancellationRequested) { throw new CancellationError(); }
		const lifetime = new DisposableStore();
		try {
			const response = await fetch(new URL(`/ai-chat/apps/opencode/${operation}`, mainWindow.location.href), {
				method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
				credentials: 'omit', redirect: 'error', signal: AbortSignal.any([CancellationToken.toAbortSignal(token, lifetime), AbortSignal.timeout(315_000)]),
			});
			if (!response.headers.get('content-type')?.includes('application/json')) {
				await response.body?.cancel();
				throw new Error(localize('aiChat.appBridgeUnavailable', "This web host does not support connected apps. Use the desktop app or the local Meri Code preview."));
			}
			const result = await response.json() as { data: T; error?: { message: string } };
			if (!response.ok || result.error) { throw new Error(result.error?.message || localize('aiChat.appConnectionFailed', "Could not connect to OpenCode. Open OpenCode on this computer and try again.")); }
			return result.data;
		} catch (error) {
			if (token.isCancellationRequested) { throw new CancellationError(); }
			throw error;
		} finally { lifetime.dispose(); }
	}
}
