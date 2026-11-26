/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { mainWindow } from '../../../../base/browser/window.js';
import { localize } from '../../../../nls.js';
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
				body: JSON.stringify({ url, headers: Object.fromEntries(new Headers(init.headers).entries()), body: init.body }),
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
}
