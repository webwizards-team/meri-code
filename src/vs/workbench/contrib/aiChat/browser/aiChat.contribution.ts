/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Codicon } from '../../../../base/common/codicons.js';
import { onUnexpectedError } from '../../../../base/common/errors.js';
import { IJSONSchema } from '../../../../base/common/jsonSchema.js';
import { KeyCode, KeyMod } from '../../../../base/common/keyCodes.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { localize, localize2 } from '../../../../nls.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { ConfigurationScope, Extensions as ConfigurationExtensions, IConfigurationRegistry } from '../../../../platform/configuration/common/configurationRegistry.js';
import { ContextKeyExpr } from '../../../../platform/contextkey/common/contextkey.js';
import { SyncDescriptor } from '../../../../platform/instantiation/common/descriptors.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { registerIcon } from '../../../../platform/theme/common/iconRegistry.js';
import { ViewPaneContainer } from '../../../browser/parts/views/viewPaneContainer.js';
import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { Extensions as ViewExtensions, IViewContainersRegistry, IViewDescriptorService, IViewsRegistry, ViewContainerLocation } from '../../../common/views.js';
import { IViewsService } from '../../../services/views/common/viewsService.js';
import { IWorkbenchLayoutService, Parts } from '../../../services/layout/browser/layoutService.js';
import { AIChatService, IAIChatService } from './aiChatService.js';
import { AIChatView } from './aiChatView.js';
import { IAIChatTransportService } from '../common/aiChatTransport.js';
import { BrowserAIChatTransportService } from './aiChatTransportService.js';
import './aiChatBrowserEditor.js';

registerSingleton(IAIChatService, AIChatService, InstantiationType.Delayed);
registerSingleton(IAIChatTransportService, BrowserAIChatTransportService, InstantiationType.Delayed);

const icon = registerIcon('ai-chat-view-icon', Codicon.chatSparkle, localize('aiChat.icon', "View icon of the AI Chat view."));
const container = Registry.as<IViewContainersRegistry>(ViewExtensions.ViewContainersRegistry).registerViewContainer({
	id: 'workbench.view.aiChat',
	title: localize2('aiChat.title', "AI Chat"),
	icon,
	ctorDescriptor: new SyncDescriptor(ViewPaneContainer, ['workbench.view.aiChat', { mergeViewWithContainerWhenSingleView: true }]),
	storageId: 'workbench.view.aiChat',
	hideIfEmpty: true,
	order: 0,
}, ViewContainerLocation.AuxiliaryBar);

Registry.as<IViewsRegistry>(ViewExtensions.ViewsRegistry).registerViews([{
	id: AIChatView.ID,
	name: localize2('aiChat.title', "AI Chat"),
	containerIcon: icon,
	singleViewPaneContainerTitle: localize('aiChat.title', "AI Chat"),
	ctorDescriptor: new SyncDescriptor(AIChatView),
	canToggleVisibility: true,
	canMoveView: true,
	when: ContextKeyExpr.equals('config.aiChat.enabled', true),
	openCommandActionDescriptor: {
		id: 'workbench.action.aiChat.open', title: localize2('aiChat.open', "Open AI Chat"),
		keybindings: { primary: KeyMod.CtrlCmd | KeyMod.Alt | KeyCode.KeyI, when: ContextKeyExpr.and(ContextKeyExpr.equals('config.aiChat.enabled', true), ContextKeyExpr.equals('config.aiChat.primaryAssistant', true)) },
	},
}], container);

const connectionSchema: IJSONSchema = {
	type: 'object',
	required: ['endpoint', 'model'],
	additionalProperties: false,
	properties: {
		endpoint: { type: 'string' }, model: { type: 'string' }, label: { type: 'string' },
		application: { type: 'string', enum: ['opencode', 'ollama', 'lmstudio'] }, providerID: { type: 'string' },
		reasoningLevels: { type: 'array', items: { type: 'string', pattern: '^[\\w.-]{1,80}$' }, uniqueItems: true },
		contextLimit: { type: 'integer', minimum: 1 },
		apiFormat: { type: 'string', enum: ['auto', 'openai', 'responses', 'anthropic', 'gemini', 'ollama', 'azure'] },
		authentication: { type: 'string', enum: ['auto', 'bearer', 'api-key', 'x-api-key', 'x-goog-api-key', 'none'] },
		stream: { type: 'boolean' }, apiVersion: { type: 'string' }, maxTokens: { type: 'integer', minimum: 1 },
		transport: { type: 'string', enum: ['auto', 'direct', 'proxy'] }, proxyUrl: { type: 'string' },
	},
};

Registry.as<IConfigurationRegistry>(ConfigurationExtensions.Configuration).registerConfiguration({
	id: 'aiChat',
	title: localize('aiChat.title', "AI Chat"),
	type: 'object',
	properties: {
		'aiChat.enabled': {
			type: 'boolean', default: true,
			description: localize('aiChat.enabled', "Show the AI Chat view."),
		},
		'aiChat.openOnStartup': {
			type: 'boolean', default: true,
			description: localize('aiChat.openOnStartup', "Open AI Chat on first use. After that, remember the side bar layout."),
		},
		'aiChat.endpoint': {
			type: 'string', default: 'https://api.openai.com/v1', scope: ConfigurationScope.APPLICATION,
			description: localize('aiChat.endpoint', "Provider base URL or complete API endpoint. Local models can use HTTP localhost."),
		},
		'aiChat.model': {
			type: 'string', default: '', scope: ConfigurationScope.APPLICATION,
			description: localize('aiChat.model', "Model name supplied by your AI provider or local model server."),
		},
		'aiChat.apiFormat': {
			type: 'string', default: 'auto', enum: ['auto', 'openai', 'responses', 'anthropic', 'gemini', 'ollama', 'azure'], scope: ConfigurationScope.APPLICATION,
			description: localize('aiChat.apiFormatSetting', "Provider API format. Automatic detects known URLs and uses OpenAI Chat Completions for custom gateways."),
		},
		'aiChat.authentication': {
			type: 'string', default: 'auto', enum: ['auto', 'bearer', 'api-key', 'x-api-key', 'x-goog-api-key', 'none'], scope: ConfigurationScope.APPLICATION,
			description: localize('aiChat.authenticationSetting', "Authentication header. Automatic uses the selected provider's default. Keys are stored separately."),
		},
		'aiChat.stream': {
			type: 'boolean', default: true, scope: ConfigurationScope.APPLICATION,
			description: localize('aiChat.streamSetting', "Stream model responses. Disable for providers that only support regular JSON responses."),
		},
		'aiChat.apiVersion': {
			type: 'string', default: '', scope: ConfigurationScope.APPLICATION,
			description: localize('aiChat.apiVersionSetting', "API version for Azure OpenAI or Anthropic. Azure requires an explicit version; Anthropic defaults to 2023-06-01."),
		},
		'aiChat.maxTokens': {
			type: 'integer', minimum: 1, scope: ConfigurationScope.APPLICATION,
			description: localize('aiChat.maxTokensSetting', "Maximum generated tokens. Omit to use the provider default, or 4096 for Anthropic."),
		},
		'aiChat.transport': {
			type: 'string', default: 'auto', enum: ['auto', 'direct', 'proxy'], scope: ConfigurationScope.APPLICATION,
			description: localize('aiChat.transportSetting', "Connection method. Automatic uses a configured trusted proxy, otherwise native desktop networking or direct browser requests."),
		},
		'aiChat.application': {
			type: 'string', default: '', enum: ['', 'opencode', 'ollama', 'lmstudio'], scope: ConfigurationScope.APPLICATION,
			description: localize('aiChat.applicationSetting', "Connected app that supplies the selected model. OpenCode keeps its own provider settings and credentials."),
		},
		'aiChat.providerID': {
			type: 'string', default: '', scope: ConfigurationScope.APPLICATION,
			description: localize('aiChat.providerIDSetting', "Provider ID from the connected app's model catalog."),
		},
		'aiChat.reasoningLevels': {
			type: 'array', default: [], items: { type: 'string', pattern: '^[\\w.-]{1,80}$' }, uniqueItems: true, scope: ConfigurationScope.APPLICATION,
			description: localize('aiChat.reasoningLevelsSetting', "Reasoning levels supported by this model. OpenCode supplies them automatically. For a direct API connection, enter only levels documented by your provider."),
		},
		'aiChat.proxyUrl': {
			type: 'string', default: '', scope: ConfigurationScope.APPLICATION,
			description: localize('aiChat.proxyUrlSetting', "Trusted model proxy endpoint. It receives POST JSON {url, headers, body} and returns the provider's response and content type, preserving streaming and HTTP status. The proxy receives your API key and messages."),
		},
		'aiChat.connections': {
			type: 'array', default: [], scope: ConfigurationScope.APPLICATION,
			description: localize('aiChat.connections', "Saved model connections. API keys are stored separately in secret storage."),
			items: connectionSchema,
		},
		'aiChat.dualModelEnabled': {
			type: 'boolean', default: false, scope: ConfigurationScope.APPLICATION,
			description: localize('aiChat.dualModelEnabled', "Use separate Planner (orchestrator) and Worker (executor) models in Agent mode."),
		},
		'aiChat.teamEnabled': {
			type: 'boolean', default: false, scope: ConfigurationScope.APPLICATION,
			description: localize('aiChat.teamEnabled', "Allow Meri (lead agent) to split complex multi-part tasks and delegate subtasks to specialized sub-agents in Agent mode. Off by default to reduce token usage."),
		},
		'aiChat.plannerConnection': {
			...connectionSchema,
			required: [],
			scope: ConfigurationScope.APPLICATION,
			description: localize('aiChat.plannerConnection', "Model connection used by the Planner to analyze tasks and design steps in dual-model Agent mode."),
		},
		'aiChat.workerConnection': {
			...connectionSchema,
			required: [],
			scope: ConfigurationScope.APPLICATION,
			description: localize('aiChat.workerConnection', "Model connection used by the Worker to execute workspace tools and edits in dual-model Agent mode."),
		},
		'aiChat.primaryAssistant': {
			type: 'boolean', default: true,
			description: localize('aiChat.primaryAssistant', "Use AI Chat as the primary assistant. The built-in Chat view remains available when this is disabled."),
		},
	},
});

/** Shows the assistant once, then lets the workbench restore the user's chosen layout. */
class AIChatStartup extends Disposable {
	constructor(
		@IConfigurationService configurationService: IConfigurationService,
		@IStorageService storageService: IStorageService,
		@IViewsService viewsService: IViewsService,
		@IWorkbenchLayoutService layoutService: IWorkbenchLayoutService,
		@IViewDescriptorService viewDescriptorService: IViewDescriptorService,
	) {
		super();
		const firstUse = !storageService.getBoolean('aiChat.initialViewShown', StorageScope.PROFILE, false);
		const wasVisible = storageService.getBoolean('aiChat.viewVisible', StorageScope.WORKSPACE, false);
		const savedWidth = storageService.getNumber('aiChat.viewWidth', StorageScope.WORKSPACE);
		this._register(viewsService.onDidChangeViewVisibility(event => {
			if (event.id === AIChatView.ID) { storageService.store('aiChat.viewVisible', event.visible, StorageScope.WORKSPACE, StorageTarget.MACHINE); }
		}));
		this._register(storageService.onWillSaveState(() => {
			storageService.store('aiChat.viewVisible', viewsService.isViewVisible(AIChatView.ID), StorageScope.WORKSPACE, StorageTarget.MACHINE);
			if (viewsService.isViewVisible(AIChatView.ID) && viewDescriptorService.getViewLocationById(AIChatView.ID) === ViewContainerLocation.AuxiliaryBar) {
				storageService.store('aiChat.viewWidth', layoutService.getSize(Parts.AUXILIARYBAR_PART).width, StorageScope.WORKSPACE, StorageTarget.MACHINE);
			}
		}));
		if (configurationService.getValue<boolean>('aiChat.enabled') && ((configurationService.getValue<boolean>('aiChat.openOnStartup') && firstUse) || wasVisible)) {
			viewsService.openView(AIChatView.ID, false).then(view => {
				if (view) {
					if (firstUse && storageService.isNew(StorageScope.WORKSPACE)) {
						layoutService.setSize(Parts.SIDEBAR_PART, { ...layoutService.getSize(Parts.SIDEBAR_PART), width: 240 });
					}
					if (viewDescriptorService.getViewLocationById(AIChatView.ID) === ViewContainerLocation.AuxiliaryBar) {
						const size = layoutService.getSize(Parts.AUXILIARYBAR_PART);
						layoutService.setSize(Parts.AUXILIARYBAR_PART, { ...size, width: savedWidth || Math.min(390, Math.max(280, layoutService.mainContainer.clientWidth * 0.28)) });
					}
					storageService.store('aiChat.initialViewShown', true, StorageScope.PROFILE, StorageTarget.MACHINE);
				}
			}, onUnexpectedError);
		}
	}
}

registerWorkbenchContribution2('workbench.contrib.aiChatStartup', AIChatStartup, WorkbenchPhase.AfterRestored);
