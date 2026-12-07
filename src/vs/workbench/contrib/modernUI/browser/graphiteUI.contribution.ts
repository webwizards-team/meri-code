/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/graphite.css';
import './graphiteHome.js';
import './graphiteNavigation.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { localize, localize2 } from '../../../../nls.js';
import { Action2, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { ConfigurationTarget, IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { Extensions, IConfigurationRegistry } from '../../../../platform/configuration/common/configurationRegistry.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { ColorScheme } from '../../../../platform/theme/common/theme.js';
import { IWorkbenchLayoutService, Parts } from '../../../services/layout/browser/layoutService.js';
import { IWorkbenchThemeService } from '../../../services/themes/common/workbenchThemeService.js';
import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';

const registry = Registry.as<IConfigurationRegistry>(Extensions.Configuration);
registry.registerConfiguration({
	id: 'graphite',
	title: localize('graphite.title', "Meri Code"),
	properties: {
		'graphite.enabled': { type: 'boolean', default: true, description: localize('graphite.enabled', "Use the coordinated Meri Code workspace styling and bundled interface fonts.") },
		'graphite.translucentMenus': { type: 'boolean', default: false, description: localize('graphite.translucentMenus', "Use subtle translucency on floating menus. Opaque menus remain the default and are always used in high contrast.") },
		'graphite.adaptiveLayout': { type: 'boolean', default: true, description: localize('graphite.adaptiveLayout', "Temporarily collapse the file sidebar in narrow windows when the assistant sidebar is open. Restore it when space is available; manual visibility changes take precedence.") },
		'graphite.workspaceNavigation': { type: 'boolean', default: true, description: localize('graphite.workspaceNavigation', "Show Meri Code project navigation in the custom title bar.") },
		'graphite.homeOnStartup': { type: 'boolean', default: true, description: localize('graphite.homeOnStartup', "Open Meri Code Home when starting with no restored editors. Explicit startup editor preferences take precedence.") },
	}
});
registry.registerDefaultConfigurations([{ overrides: {
	'workbench.colorTheme': 'Meri Code Light',
	'workbench.preferredDarkColorTheme': 'Meri Code Dark',
	'workbench.preferredLightColorTheme': 'Meri Code Light',
	'workbench.iconTheme': 'graphite',
	'workbench.productIconTheme': 'graphite',
	'workbench.activityBar.location': 'top',
	'workbench.startupEditor': 'none',
	'workbench.welcomePage.experimentalOnboarding': false,
	'chat.disableAIFeatures': true,
	'chat.titleBar.signIn.enabled': false,
	'chat.titleBar.openInAgentsWindow.enabled': false,
	'chat.agentsControl.enabled': 'hidden',
	'telemetry.telemetryLevel': 'off',
	'window.menuBarVisibility': 'compact',
	'editor.fontFamily': '\'Meri Code Mono\', Consolas, \'Courier New\', monospace',
	'workbench.experimental.modernUI': true,
	'workbench.experimental.modernUIEditorTabStyle': 'connected',
	'workbench.experimental.modernUIUppercaseViewHeaders': false,
} }]);

/** Owns the product skin without changing Grid, SplitView, or editor geometry. */
class GraphiteUIContribution extends Disposable {
	constructor(
		@IConfigurationService configurationService: IConfigurationService,
		@IWorkbenchLayoutService layoutService: IWorkbenchLayoutService,
	) {
		super();
		const update = () => {
			for (const container of layoutService.containers) {
				container.classList.toggle('graphite-ui', configurationService.getValue<boolean>('graphite.enabled'));
				container.classList.toggle('graphite-translucent-menus', configurationService.getValue<boolean>('graphite.translucentMenus'));
			}
		};
		this._register(configurationService.onDidChangeConfiguration(event => {
			if (event.affectsConfiguration('graphite')) { update(); }
		}));
		this._register(layoutService.onDidAddContainer(update));
		update();

		let autoCollapsed = false;
		let adjusting = false;
		let lastWidth = 0;
		let lastAuxiliaryVisible = false;
		const fit = () => {
			if (adjusting) { return; }
			const width = layoutService.mainContainer.clientWidth;
			const auxiliaryVisible = layoutService.isVisible(Parts.AUXILIARYBAR_PART);
			const changed = width !== lastWidth || auxiliaryVisible !== lastAuxiliaryVisible;
			lastWidth = width;
			lastAuxiliaryVisible = auxiliaryVisible;
			const adaptive = configurationService.getValue<boolean>('graphite.enabled') && configurationService.getValue<boolean>('graphite.adaptiveLayout');
			adjusting = true;
			try {
				if (autoCollapsed && (!adaptive || width >= 1180 || !auxiliaryVisible)) {
					autoCollapsed = false;
					layoutService.setPartHidden(false, Parts.SIDEBAR_PART);
				} else if (adaptive && changed && width > 0 && width < 1100 && auxiliaryVisible && layoutService.isVisible(Parts.SIDEBAR_PART)) {
					autoCollapsed = true;
					layoutService.setPartHidden(true, Parts.SIDEBAR_PART);
				}
			} finally { adjusting = false; }
		};
		this._register(layoutService.onDidLayoutMainContainer(fit));
		this._register(layoutService.onDidChangePartVisibility(event => {
			if (!adjusting && event.partId === Parts.SIDEBAR_PART) { autoCollapsed = false; }
			fit();
		}));
		this._register(configurationService.onDidChangeConfiguration(event => { if (event.affectsConfiguration('graphite')) { fit(); } }));
		fit();
	}
}
registerWorkbenchContribution2('workbench.contrib.graphiteUI', GraphiteUIContribution, WorkbenchPhase.BlockRestore);

registerAction2(class extends Action2 {
	constructor() {
		super({ id: 'workbench.action.graphite.toggleDensity', title: localize2('graphite.density', "Meri Code: Toggle Compact Layout"), f1: true });
	}
	async run(accessor: ServicesAccessor): Promise<void> {
		const configuration = accessor.get(IConfigurationService);
		await configuration.updateValue('window.density.layout', configuration.getValue('window.density.layout') === 'compact' ? 'default' : 'compact', ConfigurationTarget.USER);
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({ id: 'workbench.action.graphite.toggleTheme', title: localize2('graphite.toggleTheme', "Meri Code: Switch Light / Dark Theme"), f1: true });
	}
	async run(accessor: ServicesAccessor): Promise<void> {
		const themeService = accessor.get(IWorkbenchThemeService);
		const themes = await themeService.getColorThemes();
		const isLight = themeService.getColorTheme().type === ColorScheme.LIGHT;
		const targetSettingsId = isLight ? 'Meri Code Dark' : 'Meri Code Light';
		const next = themes.find(theme => theme.settingsId === targetSettingsId)
			?? themes.find(theme => isLight ? theme.type === ColorScheme.DARK : theme.type === ColorScheme.LIGHT);
		if (next) {
			await themeService.setColorTheme(next, 'auto');
		}
	}
});
