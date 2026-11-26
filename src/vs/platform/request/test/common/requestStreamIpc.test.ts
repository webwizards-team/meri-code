/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { newWriteableBufferStream, streamToBuffer, VSBuffer } from '../../../../base/common/buffer.js';
import { CancellationToken, CancellationTokenSource } from '../../../../base/common/cancellation.js';
import { isCancellationError } from '../../../../base/common/errors.js';
import { IChannel } from '../../../../base/parts/ipc/common/ipc.js';
import { IRequestOptions } from '../../../../base/parts/request/common/request.js';
import { mock } from '../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { IRequestService, NO_FETCH_TELEMETRY } from '../../common/request.js';
import { requestStream, RequestStreamChannel, requestStreamFromFetch } from '../../common/requestStreamIpc.js';

suite('Streaming request IPC', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();
	const options: IRequestOptions = { url: 'https://example.com/v1/chat/completions', type: 'POST', callSite: 'test' };
	function client(service: IRequestService): IChannel {
		const server = new RequestStreamChannel(service);
		return { call: command => server.call('test', command), listen: (event, args) => server.listen('test', event, args) };
	}

	test('delivers headers before completion and streams chunks with logging and redirects disabled', async () => {
		const stream = newWriteableBufferStream();
		let received: IRequestOptions | undefined;
		const context = await requestStream(client(new class extends mock<IRequestService>() {
			override async request(request: IRequestOptions) {
				received = request;
				return { res: { statusCode: 200, headers: { 'content-type': 'text/event-stream' } }, stream };
			}
		}()), options, CancellationToken.None);
		stream.write(VSBuffer.fromString('first'));
		stream.end(VSBuffer.fromString('second'));
		assert.deepStrictEqual({ status: context.res.statusCode, content: (await streamToBuffer(context.stream)).toString(), redirects: received?.followRedirects, logUrl: received?.logUrl, telemetry: received?.callSite }, { status: 200, content: 'firstsecond', redirects: 0, logUrl: false, telemetry: NO_FETCH_TELEMETRY });
	});

	test('cancellation aborts the provider after headers and rejects the body reader', async () => {
		const source = store.add(new CancellationTokenSource());
		const stream = newWriteableBufferStream();
		let upstreamToken = CancellationToken.None;
		const context = await requestStream(client(new class extends mock<IRequestService>() {
			override async request(_options: IRequestOptions, token: CancellationToken) { upstreamToken = token; return { res: { statusCode: 200, headers: {} }, stream }; }
		}()), options, source.token);
		const content = streamToBuffer(context.stream);
		source.cancel();
		await assert.rejects(content, isCancellationError);
		assert.strictEqual(upstreamToken.isCancellationRequested, true);
	});

	test('propagates failures before headers and after partial text', async () => {
		const failed = client(new class extends mock<IRequestService>() { override async request(): Promise<never> { throw new Error('Connection refused'); } }());
		await assert.rejects(requestStream(failed, options, CancellationToken.None), /Connection refused/);
		const stream = newWriteableBufferStream();
		const context = await requestStream(client(new class extends mock<IRequestService>() {
			override async request() { return { res: { statusCode: 200, headers: {} }, stream }; }
		}()), options, CancellationToken.None);
		const content = streamToBuffer(context.stream);
		stream.write(VSBuffer.fromString('partial'));
		stream.error(new Error('Disconnected'));
		await assert.rejects(content, /Disconnected/);
	});

	test('aborts the actual fetch body when cancelled after headers arrive', async () => {
		const source = store.add(new CancellationTokenSource());
		let signal: AbortSignal | undefined;
		const fetcher: typeof fetch = async (_url, init) => {
			signal = init?.signal || undefined;
			return new Response(new ReadableStream({ start(controller) {
				signal?.addEventListener('abort', () => controller.error(signal?.reason), { once: true });
				controller.enqueue(Uint8Array.of(65));
			} }));
		};
		const context = await requestStreamFromFetch(options, source.token, fetcher);
		const body = streamToBuffer(context.stream);
		source.cancel();
		await assert.rejects(body, isCancellationError);
		assert.strictEqual(signal?.aborted, true);
	});
});
