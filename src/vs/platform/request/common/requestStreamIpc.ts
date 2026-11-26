/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { newWriteableBufferStream, VSBuffer } from '../../../base/common/buffer.js';
import { CancellationToken, cancelOnDispose } from '../../../base/common/cancellation.js';
import { CancellationError } from '../../../base/common/errors.js';
import { Emitter, Event } from '../../../base/common/event.js';
import { DisposableStore, toDisposable } from '../../../base/common/lifecycle.js';
import { listenStream } from '../../../base/common/stream.js';
import { IChannel, IServerChannel } from '../../../base/parts/ipc/common/ipc.js';
import { IRequestContext, IRequestOptions } from '../../../base/parts/request/common/request.js';
import { IRequestService, NO_FETCH_TELEMETRY } from './request.js';

export const requestStreamChannelName = 'aiChatRequest';
type RequestStreamEvent = { readonly type: 'response'; readonly response: IRequestContext['res'] } | VSBuffer | { readonly type: 'error'; readonly error: string } | 'end';

/** Streams native HTTP responses over IPC; removing the listener cancels the network request. */
export class RequestStreamChannel implements IServerChannel {
	constructor(private readonly service: Pick<IRequestService, 'request'>) { }

	call<T>(_context: string, _command: string): Promise<T> { throw new Error('Invalid call'); }

	listen<T>(_context: string, event: string, options: IRequestOptions): Event<T> {
		if (event !== 'request') { throw new Error('Invalid listen'); }
		const lifetime = new DisposableStore();
		const token = cancelOnDispose(lifetime);
		const emitter = lifetime.add(new Emitter<RequestStreamEvent>({
			onDidAddFirstListener: () => { void run(); },
			onDidRemoveLastListener: () => lifetime.dispose(),
		}));
		const run = async () => {
			try {
				const context = await this.service.request({ ...options, followRedirects: 0, logUrl: false, callSite: NO_FETCH_TELEMETRY }, token);
				lifetime.add(toDisposable(() => context.stream.destroy()));
				if (token.isCancellationRequested) { return; }
				emitter.fire({ type: 'response', response: context.res });
				if (token.isCancellationRequested) { return; }
				listenStream(context.stream, {
					onData: data => emitter.fire(data),
					onError: error => { emitter.fire({ type: 'error', error: error.message }); lifetime.dispose(); },
					onEnd: () => { emitter.fire('end'); lifetime.dispose(); },
				}, token);
			} catch (error) {
				emitter.fire({ type: 'error', error: error instanceof Error ? error.message : 'Network request failed' });
				lifetime.dispose();
			}
		};
		return emitter.event as Event<T>;
	}
}

/** Reconstructs a response stream without buffering the whole generation in the native process. */
export function requestStream(channel: IChannel, options: IRequestOptions, token: CancellationToken): Promise<IRequestContext> {
	if (token.isCancellationRequested) { return Promise.reject(new CancellationError()); }
	return new Promise((resolve, reject) => {
		const lifetime = new DisposableStore();
		const stream = newWriteableBufferStream();
		let receivedHeaders = false;
		const fail = (error: Error) => {
			if (receivedHeaders) { stream.error(error); stream.end(); } else { stream.destroy(); reject(error); }
			lifetime.dispose();
		};
		lifetime.add(token.onCancellationRequested(() => fail(new CancellationError())));
		lifetime.add(channel.listen<RequestStreamEvent>('request', options)(event => {
			if (event instanceof VSBuffer) { stream.write(event); }
			else if (event === 'end') { stream.end(); lifetime.dispose(); }
			else if (event.type === 'error') { fail(new Error(event.error)); }
			else { receivedHeaders = true; resolve({ res: event.response, stream }); }
		}));
	});
}

/** Keeps native fetch cancellation subscribed for the entire streamed response body. */
export async function requestStreamFromFetch(options: IRequestOptions, token: CancellationToken, fetcher: typeof fetch): Promise<IRequestContext> {
	if (token.isCancellationRequested) { throw new CancellationError(); }
	const lifetime = new DisposableStore();
	try {
		const cancellation = CancellationToken.toAbortSignal(token, lifetime);
		const signal = options.timeout ? AbortSignal.any([cancellation, AbortSignal.timeout(options.timeout)]) : cancellation;
		const headers = new Headers();
		for (const [name, value] of Object.entries(options.headers || {})) {
			if (typeof value === 'string') { headers.set(name, value); }
			else if (Array.isArray(value)) { for (const item of value) { headers.append(name, item); } }
		}
		const response = await fetcher(options.url || '', { method: options.type || 'POST', headers, body: options.data, signal, credentials: 'omit', redirect: 'error' });
		const stream = newWriteableBufferStream();
		const reader = response.body?.getReader();
		if (!reader) { stream.end(); lifetime.dispose(); }
		else {
			lifetime.add(toDisposable(() => { void reader.cancel().catch(() => { /* Already aborted. */ }); }));
			const pump = async () => {
				try {
					while (true) {
						const chunk = await reader.read();
						if (chunk.done) { stream.end(); return; }
						stream.write(VSBuffer.wrap(chunk.value));
					}
				} catch (error) {
					stream.error(token.isCancellationRequested ? new CancellationError() : signal.aborted ? signal.reason : error instanceof Error ? error : new Error('Network request failed'));
					stream.end();
				} finally { lifetime.dispose(); reader.releaseLock(); }
			};
			void pump();
		}
		return { res: { statusCode: response.status, headers: Object.fromEntries(response.headers.entries()) }, stream };
	} catch (error) { lifetime.dispose(); throw error; }
}
