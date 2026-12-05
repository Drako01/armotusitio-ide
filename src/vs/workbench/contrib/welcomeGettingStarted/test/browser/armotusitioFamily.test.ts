/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { URI } from '../../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { ExtensionIdentifier, IExtensionDescription, TargetPlatform } from '../../../../../platform/extensions/common/extensions.js';
import { resolveArmotusitioFamily } from '../../browser/armotusitioFamily.js';

function extension(id: string, displayName: string | undefined, icon?: string): IExtensionDescription {
	const [publisher, name] = id.split('.');
	return {
		identifier: new ExtensionIdentifier(id), publisher, name, displayName, description: displayName ? displayName + ' does one thing' : undefined, icon,
		version: '1.0.0', engines: { vscode: '*' }, extensionLocation: URI.file('/ext/' + id), isBuiltin: true, isUserBuiltin: false, isUnderDevelopment: false, targetPlatform: TargetPlatform.UNIVERSAL,
		preRelease: false, extensionDependencies: undefined
	};
}

suite('ArmotusitioFamily', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	test('follows the product list, skips extensions that are not installed and reads each manifest', () => {
		const installed = [extension('armotusitio.saturivo', 'Saturivo', 'icon.png'), extension('other.tool', 'Other'), extension('ArmoTuSitio.Orquestivo', undefined)];
		const family = resolveArmotusitioFamily(['armotusitio.orquestivo', 'armotusitio.missing', 'armotusitio.saturivo'], installed, (ext, icon) => ext.identifier.value + '/' + icon);
		assert.deepStrictEqual(family, [
			{ id: 'ArmoTuSitio.Orquestivo', name: 'Orquestivo', description: '', icon: undefined },
			{ id: 'armotusitio.saturivo', name: 'Saturivo', description: 'Saturivo does one thing', icon: 'armotusitio.saturivo/icon.png' },
		]);
	});
});
