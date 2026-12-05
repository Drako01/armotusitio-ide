/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/* Lola is the visible name of the native assistant; internal ids, settings and storage keep their names. */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

/** Source lines that are not comments: what the user can see comes from them. */
function visibleLines(folder) {
	return fs.readdirSync(path.join(root, folder), { recursive: true }).filter(file => /\.ts$/.test(file)).flatMap(file =>
		fs.readFileSync(path.join(root, folder, file), 'utf8').split('\n').filter(line => !/^\s*(\/\/|\/?\*)/.test(line)).map(line => folder + '/' + file + ': ' + line.trim()));
}

test('Lola replaces Chat Harness and Alice in every visible text while internal ids stay compatible', () => {
	const contributes = manifest.contributes;
	assert.deepEqual({
		manifest: /Chat Harness|\bAlice\b/.test(JSON.stringify(manifest)),
		sources: [...visibleLines('src'), ...visibleLines('resources')].filter(line => /Chat Harness|\bAlice\b/.test(line)),
		views: [...contributes.views.atsHarness, ...contributes.views.atsHarnessSecondary].filter(view => view.type === 'webview').map(view => [view.id, view.name]),
		container: contributes.viewsContainers.secondarySidebar.map(container => [container.id, container.title]),
		commands: ['atsIde.chat', 'atsIde.chatSidebar', 'atsIde.chatSecondarySidebar'].filter(id => !contributes.commands.some(command => command.command === id)),
		settings: ['atsHarness.chatMode', 'atsHarness.enabled'].filter(key => !(key in contributes.configuration.properties))
	}, {
		manifest: false, sources: [],
		views: [['atsHarness.chat', 'Lola'], ['atsHarness.chatSecondary', 'Lola']],
		container: [['atsHarnessSecondary', 'Lola']],
		commands: [], settings: []
	});
});

test('the Lola button lives in the window title bar and the editor tab bar through native menus, with its own icon for light and dark themes', () => {
	const command = manifest.contributes.commands.find(item => item.command === 'atsIde.alice');
	const icons = Object.values(command.icon).map(file => fs.readFileSync(path.join(root, file), 'utf8'));
	assert.deepEqual({
		title: command.title,
		menus: [manifest.contributes.menus.titleBar, manifest.contributes.menus['editor/title']],
		proposal: manifest.enabledApiProposals.includes('contribTitleBar'),
		icons: icons.map(svg => /^<svg [^>]*viewBox="0 0 16 16"/.test(svg) && !/<(image|script|foreignObject)/.test(svg)),
		container: manifest.contributes.viewsContainers.secondarySidebar[0].icon
	}, {
		title: 'Abrir Lola',
		menus: [0, 1].map(() => [{ command: 'atsIde.alice', group: 'navigation', when: 'config.atsHarness.enabled' }]),
		proposal: true, icons: [true, true], container: 'resources/alice.svg'
	});
});