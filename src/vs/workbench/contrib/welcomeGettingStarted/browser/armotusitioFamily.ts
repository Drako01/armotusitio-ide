/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, addDisposableListener, append, reset } from '../../../../base/browser/dom.js';
import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import { FileAccess } from '../../../../base/common/network.js';
import { joinPath } from '../../../../base/common/resources.js';
import { localize } from '../../../../nls.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { ExtensionIdentifier, IExtensionDescription } from '../../../../platform/extensions/common/extensions.js';
import { IProductService } from '../../../../platform/product/common/productService.js';
import { IExtensionService } from '../../../services/extensions/common/extensions.js';

/** One official ArmoTuSitio extension as the Welcome page shows it. */
export interface IArmotusitioFamilyMember {
	readonly id: string;
	readonly name: string;
	readonly description: string;
	readonly icon: string | undefined;
}

/**
 * The official family, in the product's order. The product's auto-updated builtin list is the single source of truth
 * (kept in step with build/armotusitio/official-extensions.json), so a new official extension appears here with no change
 * to this page. Names, descriptions and icons come from each installed extension's own manifest; an extension that is
 * not installed is left out instead of shown broken.
 */
export function resolveArmotusitioFamily(officialIds: readonly string[], extensions: readonly IExtensionDescription[], iconUri: (extension: IExtensionDescription, icon: string) => string): IArmotusitioFamilyMember[] {
	return officialIds.flatMap(id => {
		const extension = extensions.find(candidate => ExtensionIdentifier.equals(candidate.identifier, id));
		if (!extension) {
			return [];
		}
		return [{ id: extension.identifier.value, name: extension.displayName || extension.name, description: extension.description ?? '', icon: extension.icon ? iconUri(extension, extension.icon) : undefined }];
	});
}

/**
 * The IDE in the middle and its official extensions in orbit around it. Hovering or focusing an extension says what it
 * does; activating it opens its details. Below a narrow width the orbit becomes a grid.
 */
export class ArmotusitioFamily extends Disposable {

	readonly element: HTMLElement;
	private readonly orbit: HTMLElement;
	private readonly detail: HTMLElement;
	private readonly lead: HTMLElement;
	private readonly renderDisposables = this._register(new DisposableStore());

	constructor(
		private readonly logo: string,
		@IExtensionService private readonly extensionService: IExtensionService,
		@IProductService private readonly productService: IProductService,
		@ICommandService private readonly commandService: ICommandService,
	) {
		super();
		this.lead = $('p.armotusitio-family-lead');
		this.detail = $('p.armotusitio-family-detail', { 'aria-live': 'polite' });
		this.orbit = $('.armotusitio-family-orbit', { role: 'list' });
		this.element = $('section.armotusitio-family', { 'aria-labelledby': 'armotusitio-family-title' },
			$('.armotusitio-family-text', {},
				$('p.armotusitio-family-eyebrow', {}, this.productService.nameShort),
				$('h2#armotusitio-family-title', {}, localize('armotusitioFamily.title', "Todo el desarrollo, en una sola familia")),
				this.lead,
				this.detail,
			),
			this.orbit,
		);
		this._register(this.extensionService.onDidChangeExtensions(() => this.render()));
		void this.extensionService.whenInstalledExtensionsRegistered().then(() => this.render());
		this.render();
	}

	private render(): void {
		this.renderDisposables.clear();
		const members = resolveArmotusitioFamily(this.productService.autoUpdateBuiltinExtensionsByDefault ?? [], this.extensionService.extensions, (extension, icon) => FileAccess.uriToBrowserUri(joinPath(extension.extensionLocation, icon)).toString(true));
		this.element.hidden = members.length === 0;
		this.element.style.setProperty('--armotusitio-family-count', String(members.length));
		const idle = localize('armotusitioFamily.idle', "Pas\u00e1 el mouse o el foco por una extensi\u00f3n para ver qu\u00e9 hace. Cada una se actualiza sola.");
		this.lead.textContent = localize('armotusitioFamily.lead', "El IDE en el centro y {0} extensiones oficiales a su alrededor: planificar, programar, probar, medir y desplegar sin salir de {1}.", members.length, this.productService.nameShort);
		this.detail.textContent = idle;
		const core = $('.armotusitio-family-core', {}, $('img', { src: this.logo, alt: '' }), $('span', {}, this.productService.nameShort));
		const nodes = members.map((member, index) => {
			const button = $('button.armotusitio-family-node', { type: 'button', 'aria-label': localize('armotusitioFamily.member', "{0}: {1}", member.name, member.description) });
			append(button, member.icon ? $('img', { src: member.icon, alt: '' }) : $('span.armotusitio-family-initial', {}, member.name.charAt(0)));
			append(button, $('span.armotusitio-family-name', {}, member.name));
			const show = () => { this.detail.textContent = member.description ? localize('armotusitioFamily.detail', "{0}: {1}", member.name, member.description) : member.name; };
			this.renderDisposables.add(addDisposableListener(button, 'mouseenter', show));
			this.renderDisposables.add(addDisposableListener(button, 'focus', show));
			this.renderDisposables.add(addDisposableListener(button, 'mouseleave', () => { this.detail.textContent = idle; }));
			this.renderDisposables.add(addDisposableListener(button, 'click', () => this.commandService.executeCommand('extension.open', member.id)));
			const slot = $('.armotusitio-family-slot', { role: 'listitem' }, button);
			slot.style.setProperty('--armotusitio-family-index', String(index));
			return slot;
		});
		reset(this.orbit, core, ...nodes);
	}
}
