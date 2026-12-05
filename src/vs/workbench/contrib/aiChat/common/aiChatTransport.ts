/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { IAIApplicationModel, IAIChatCommandRequest, IAIChatCommandResult, IOpenCodeGeneration, IOpenCodeGenerationResult } from '../../../../platform/ai/common/aiApplications.js';

export interface IAIChatTransportOptions {
	readonly transport?: 'auto' | 'direct' | 'proxy';
	readonly proxyUrl?: string;
}

export const IAIChatTransportService = createDecorator<IAIChatTransportService>('aiChatTransportService');

export interface IAIChatTransportService {
	readonly _serviceBrand: undefined;
	request(url: string, init: RequestInit, options: IAIChatTransportOptions): Promise<Response>;
	getOpenCodeModels(directory: string | undefined, token: CancellationToken): Promise<readonly IAIApplicationModel[]>;
	generateOpenCode(input: IOpenCodeGeneration, token: CancellationToken): Promise<string>;
	generateOpenCodeDetailed?(input: IOpenCodeGeneration, token: CancellationToken): Promise<IOpenCodeGenerationResult>;
	runCommand?(request: IAIChatCommandRequest, token: CancellationToken): Promise<IAIChatCommandResult>;
}
