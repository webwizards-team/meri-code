/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CancellationToken, CancellationTokenSource } from '../../../../base/common/cancellation.js';
import { DisposableStore, toDisposable } from '../../../../base/common/lifecycle.js';
import { listenStream } from '../../../../base/common/stream.js';
import { aiApplicationsChannelName, aiWorkspaceCommandChannelName, IAIApplicationModel, IAIChatCommandRequest, IAIChatCommandResult, IOpenCodeGeneration, IOpenCodeGenerationResult } from '../../../../platform/ai/common/aiApplications.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { ISharedProcessService } from '../../../../platform/ipc/electron-browser/services.js';
import { requestStream, requestStreamChannelName } from '../../../../platform/request/common/requestStreamIpc.js';
import { BrowserAIChatTransportService } from '../browser/aiChatTransportService.js';
import { IAIChatTransportService } from '../common/aiChatTransport.js';

/** Sends desktop model traffic through the native process, outside browser CORS restrictions. */
export class NativeAIChatTransportService extends BrowserAIChatTransportService {
	constructor(@ISharedProcessService private readonly sharedProcessService: ISharedProcessService) { super(); }

	override getOpenCodeModels(directory: string | undefined, token: CancellationToken): Promise<readonly IAIApplicationModel[]> {
		return this.sharedProcessService.getChannel(aiApplicationsChannelName).call('opencode.models', { directory }, token);
	}

	override generateOpenCode(input: IOpenCodeGeneration, token: CancellationToken): Promise<string> {
		return this.sharedProcessService.getChannel(aiApplicationsChannelName).call('opencode.generate', input, token);
	}

	override generateOpenCodeDetailed(input: IOpenCodeGeneration, token: CancellationToken): Promise<IOpenCodeGenerationResult> {
		return this.sharedProcessService.getChannel(aiApplicationsChannelName).call('opencode.generateDetailed', input, token);
	}

	runCommand(request: IAIChatCommandRequest, token: CancellationToken): Promise<IAIChatCommandResult> {
		return this.sharedProcessService.getChannel(aiWorkspaceCommandChannelName).call('workspace.runCommand', request, token);
	}

	protected override async directRequest(url: string, init: RequestInit): Promise<Response> {
		const lifetime = new DisposableStore();
		try {
			const token = init.signal ? CancellationToken.fromAbortSignal(init.signal, lifetime) : CancellationToken.None;
			const source = new CancellationTokenSource(token);
			lifetime.add(toDisposable(() => source.dispose(true)));
			const context = await requestStream(this.sharedProcessService.getChannel(requestStreamChannelName), {
				url, type: init.method || 'POST', data: init.body === undefined ? undefined : String(init.body), headers: Object.fromEntries(new Headers(init.headers).entries()), timeout: 120_000,
				followRedirects: 0, logUrl: false, callSite: 'NO_FETCH_TELEMETRY',
			}, source.token);
			lifetime.add(toDisposable(() => context.stream.destroy()));
			let closed = false;
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					listenStream(context.stream, {
						onData: chunk => { if (!closed) { controller.enqueue(chunk.buffer); } },
						onError: error => { if (!closed) { closed = true; controller.error(error); lifetime.dispose(); } },
						onEnd: () => { if (!closed) { closed = true; controller.close(); lifetime.dispose(); } },
					});
				},
				cancel: () => { closed = true; lifetime.dispose(); },
			});
			const headers = new Headers();
			for (const [name, value] of Object.entries(context.res.headers)) {
				if (value !== undefined) { headers.set(name, Array.isArray(value) ? value.join(', ') : value); }
			}
			const status = context.res.statusCode || 502;
			if ([204, 205, 304].includes(status)) { await body.cancel(); return new Response(null, { status, headers }); }
			return new Response(body, { status, headers });
		} catch (error) { lifetime.dispose(); throw error; }
	}
}

registerSingleton(IAIChatTransportService, NativeAIChatTransportService, InstantiationType.Delayed);
