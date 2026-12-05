/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

export const aiApplicationsChannelName = 'aiApplications';
export const aiWorkspaceCommandChannelName = 'aiWorkspaceCommand';

export interface IAIChatCommandRequest {
	readonly command: string;
	readonly cwd: string;
	readonly timeoutMs?: number;
}

export interface IAIChatCommandResult {
	readonly exitCode: number;
	readonly output: string;
	readonly timedOut?: boolean;
	readonly truncated?: boolean;
}

/** Public model metadata only. Provider settings, headers, and credentials stay in OpenCode. */
export interface IAIApplicationModel {
	readonly id: string;
	readonly providerID: string;
	readonly name: string;
	readonly variants: readonly string[];
	readonly contextLimit?: number;
}

export interface IOpenCodeGeneration {
	readonly directory?: string;
	readonly model: { readonly id: string; readonly providerID: string; readonly variant?: string };
	readonly prompt: string;
}

export interface IAIApplicationUsage {
	readonly input?: number;
	readonly output?: number;
	readonly reasoning?: number;
	readonly cacheRead?: number;
	readonly cacheWrite?: number;
	readonly total?: number;
	readonly cost?: number;
}

export interface IOpenCodeGenerationResult {
	readonly text: string;
	readonly thinking?: string;
	readonly tokens?: IAIApplicationUsage;
	readonly cost?: number;
}
