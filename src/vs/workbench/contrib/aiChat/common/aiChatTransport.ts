/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';

export interface IAIChatTransportOptions {
	readonly transport?: 'auto' | 'direct' | 'proxy';
	readonly proxyUrl?: string;
}

export const IAIChatTransportService = createDecorator<IAIChatTransportService>('aiChatTransportService');

export interface IAIChatTransportService {
	readonly _serviceBrand: undefined;
	request(url: string, init: RequestInit, options: IAIChatTransportOptions): Promise<Response>;
}
