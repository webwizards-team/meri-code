/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { net } from 'electron';
import { RequestStreamChannel, requestStreamFromFetch } from '../common/requestStreamIpc.js';

/** Uses Chromium's native network stack with abort support through the end of generation. */
export class NativeRequestStreamChannel extends RequestStreamChannel {
	constructor() {
		super({ request: (options, token) => requestStreamFromFetch(options, token, (url, init) => net.fetch(String(url), init)) });
	}
}
