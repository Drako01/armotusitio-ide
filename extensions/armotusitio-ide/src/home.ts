/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
'use strict';
import type { VsCode } from './host-types.ts';
import { randomBytes } from 'node:crypto';
import { createWorkspace as defaultCreateWorkspace } from './workspace.ts';
import { inicioLabels } from './home-labels.ts';

/**
 * Inicio: the Harness control center. The top answers what is running, what needs you and how to ask for something;
 * it reads the shared activity feed and acts through the chat's own methods. Earlier tools live under "Mas".
 */
export function registerHome(vscode: VsCode, context: any, controller: any, projects: any, options: any, createWorkspace: typeof defaultCreateWorkspace = defaultCreateWorkspace) {
	let panel: any;
	let updateRevision = 0;
	let draft: any;
	let reveal: any;
	const t = (message: any, ...args: any[]) => vscode.l10n.t(message, ...args);
	const { feed, chat } = options || {};
	const workspace = createWorkspace(vscode, context, controller, projects);
	const folders = () => (vscode.workspace.workspaceFolders || []).map((folder: any) => ({ name: folder.name, id: folder.uri.toString() }));
	/** Feed changes arrive at most four times per second and carry only the items, not the whole page state. */
	const postFeed = () => { void panel?.webview.postMessage({ type: 'feed', items: feed?.snapshot() || [] }); };
	if (feed) { context.subscriptions.push(feed.onDidChange(postFeed)); }
	controller.restoreHarnessDraft = (root: any, text: any) => panel?.webview.postMessage({ type: 'restoreDraft', root, text });
	controller.openTask = (prompt: any) => vscode.commands.executeCommand('atsIde.home', { prompt });
	async function update() {
		const revision = ++updateRevision;
		if (!panel) { return; }
		const all = await projects();
		const providers = await Promise.all(all.map(({ profile }: any) => controller.getProvider(profile)));
		const nativeProjects = await controller.nativeProjects?.() || [];
		if (!panel || revision !== updateRevision) { return; }
		void panel.webview.postMessage({
			type: 'state', preferences: controller.getHarnessPreferences?.(), draftPersistence: controller.canPersistHarnessDrafts === true, trusted: vscode.workspace.isTrusted,
			inicio: inicioLabels(t), folders: folders(), activity: feed?.snapshot() || [],
			labels: {
				toolReady: t('Resultado disponible'), toolSearch: t('Buscar por tarea o \u00e1rea'), toolShowing: t('Tareas mostradas'), toolOpenTask: t('Ver progreso'), toolRegisteredActive: t('Activa en el registro \u00b7 consult\u00e1 el progreso para comprobar su ejecuci\u00f3n'),
				toolGroups: { tasks: t('Tareas'), quality: t('Calidad y diagn\u00f3stico'), context: t('Contexto y agentes'), performance: t('Rendimiento'), maintenance: t('Mantenimiento') },
				toolRaw: t('Ver salida t\u00e9cnica'),
				workflow: Object.fromEntries(Object.entries({ originIde: 'Iniciada desde este IDE', originExternal: 'Ejecuci\u00f3n externa observada \u00b7 se inici\u00f3 fuera de este IDE', originPrepared: 'Objetivo preparado \u00b7 todav\u00eda no se ejecut\u00f3', busyProject: 'Hay una tarea de este proyecto en curso o con una creaci\u00f3n sin confirmar.', connectionPending: 'Esperando validar el contrato del Harness de este proyecto.', requirements: 'Requisitos que bloquean la ejecuci\u00f3n', advisories: 'Avisos que no bloquean', manualFix: 'Correcci\u00f3n manual', noAutomaticFix: 'El Harness no ofrece correcciones autom\u00e1ticas para estos requisitos. Corregilos y volv\u00e9 a preparar la tarea, o abr\u00ed Diagn\u00f3stico.', legend: 'Qu\u00e9 significa cada estado', preparingHelp: 'El Harness revisa requisitos y arma el plan. Todav\u00eda no modifica archivos.', questionsHelp: 'El Harness necesita tus respuestas para completar el plan.', reviewHelp: 'El plan est\u00e1 listo. No se ejecuta nada hasta que lo confirmes.', creatingHelp: 'El Harness est\u00e1 creando la tarea nativa.', runningHelp: 'Hay un proceso activo trabajando en la tarea.', stoppingHelp: 'Se pidi\u00f3 detener la tarea y se espera la confirmaci\u00f3n del Harness.', pendingHelp: 'La tarea existe, pero todav\u00eda no empez\u00f3 a ejecutarse.', completedHelp: 'El Harness registr\u00f3 la tarea como terminada correctamente.', failedHelp: 'Un paso o una verificaci\u00f3n termin\u00f3 con error. Revis\u00e1 su evidencia.', cancelledHelp: 'La ejecuci\u00f3n se detuvo y el Harness confirm\u00f3 la cancelaci\u00f3n.', interruptedHelp: 'Hay un registro sin proceso activo. Pod\u00e9s reanudarlo de forma expl\u00edcita.', blockedHelp: 'Falta un requisito o una intervenci\u00f3n antes de continuar.', unknownHelp: 'No se pudo comprobar el estado del ejecutor.', percentHelp: 'El porcentaje y la duraci\u00f3n provienen del Harness. Si no entrega una medida, el progreso se muestra indeterminado.', checkedHelp: '\u00daltima actualizaci\u00f3n indica la \u00faltima lectura correcta. Un aviso identifica los datos desactualizados.', completedNext: 'Siguiente paso: revis\u00e1 la evidencia y los cambios antes de compartir el resultado.', failedNext: 'Siguiente paso: abr\u00ed la evidencia de la verificaci\u00f3n fallida y reintent\u00e1 cuando est\u00e9 corregida.', cancelledNext: 'Siguiente paso: reanud\u00e1 o reintent\u00e1 la tarea si quer\u00e9s completar el trabajo pendiente.', logsLimit: 'Se muestran los \u00faltimos 64\u00a0000 caracteres capturados por este IDE.', timelineLimit: 'Se muestran los \u00faltimos 50 eventos.', historyLimit: 'Se conservan hasta 40 tareas terminadas por workspace; las activas no se descartan.', unknown: 'Estado no disponible', HARNESS_ATTEMPT_CHANGED: 'El intento cambi\u00f3 o no pudo verificarse. Actualiz\u00e1 la tarea y revis\u00e1 la acci\u00f3n antes de continuar.', HARNESS_RECONCILE: 'Hay una creaci\u00f3n sin confirmar. Revis\u00e1 el listado nativo antes de preparar otra tarea.', reconcile: 'Revisar creaci\u00f3n', result: 'Resultado registrado', observedTimeline: 'observaciones del IDE', previousAttempt: 'Intento anterior', noAttribution: 'El Harness no entreg\u00f3 un manifiesto de cambios atribuibles a esta tarea. Revis\u00e1 la evidencia antes de compartir el resultado.', evidence: 'Abrir evidencia', diagnose: 'Diagn\u00f3stico', filters: 'Filtrar actividad', projectFilter: 'Todos los proyectos', stateFilter: 'Todos los estados', hostFilter: 'Todos los proveedores', since: 'Desde la fecha', newLines: 'l\u00edneas nuevas', draftPrivate: 'El borrador usa el almacenamiento seguro del IDE para este workspace.', draftSession: 'El borrador se conserva en esta vista.', gates: 'verificaciones', moreActions: 'M\u00e1s acciones', dependencies: 'Dependencias del plan', noDependencies: 'sin dependencias', slowGate: 'Esta verificaci\u00f3n tarda m\u00e1s de lo habitual', typicalGate: 'Duraci\u00f3n t\u00edpica', gateBasis: 'Mediana nativa de ejecuciones previas de esta tarea para el mismo gate; la duraci\u00f3n puede variar.', estimate: 'Tiempo restante estimado', estimateBasis: 'Estimaci\u00f3n del Harness basada en nodos completados y pesos del plan. Puede variar.', focus: 'Modo foco', saveTemplate: 'Guardar como plantilla', useTemplate: 'Usar plantilla', card: 'Vincular tarjeta', inspectCard: 'Abrir tarjeta', logSearch: 'Buscar en los detalles', follow: 'Seguir el final', noLogs: 'Todav\u00eda no hay salida capturada por este IDE para esta tarea. Consult\u00e1 las verificaciones nativas para ver su evidencia.', compact: 'Vista compacta', attention: 'Necesita atenci\u00f3n', search: 'Buscar por tarea, proyecto o estado', activeCount: 'en ejecuci\u00f3n', attentionCount: 'requieren atenci\u00f3n', pin: 'Fijar tarea', unpin: 'Dejar de fijar', pinned: 'Inspecci\u00f3n fijada \u00b7 la actividad actual sigue visible', configurationChanged: 'Cambi\u00f3 la configuraci\u00f3n o el contrato de ejecuci\u00f3n. Revis\u00e1 los requisitos antes de aprobar de nuevo.', planChanged: 'El plan cambi\u00f3. Revis\u00e1 las diferencias antes de confirmar otra vez.', planComparison: 'Cambios del plan', executionEngine: 'Ejecuci\u00f3n', projectEngine: 'Verificaciones del proyecto', agentEngine: 'IA para esta tarea', projectConfig: 'Configuraci\u00f3n del proyecto', projectGates: 'Esta tarea ejecuta verificaciones del proyecto. No inicia agentes de IA.', verifications: 'Verificaciones por dominio', attempt: 'Intento', attempts: 'Comparar intentos', timeline: 'L\u00ednea de tiempo', export: 'Exportar resumen', reuse: 'Preparar otra tarea', connectionError: 'No se pudo validar el contrato del Harness. Actualiz\u00e1 el estado para volver a intentar.', unknownHint: 'No se pudo comprobar si el ejecutor est\u00e1 activo. Revis\u00e1 el host y el entorno antes de recuperar esta tarea.', pending: 'Pendiente de ejecuci\u00f3n', HARNESS_CREATE_UNKNOWN: 'No se pudo confirmar si la tarea lleg\u00f3 a crearse. Actualiz\u00e1 el listado nativo antes de preparar otra.', HARNESS_PROVIDER: 'Cambi\u00f3 la configuraci\u00f3n de IA del proyecto. Revisala y volv\u00e9 a preparar la tarea.', HARNESS_PREFLIGHT: 'Hay requisitos pendientes. Revis\u00e1 los avisos antes de continuar.', HARNESS_CREATE: 'El Harness no pudo crear la tarea. Consult\u00e1 los detalles para ver el motivo.', HARNESS_PROGRESS: 'No se pudo leer el estado actual del Harness. Actualiz\u00e1 el estado antes de continuar.', HARNESS_TIMEOUT: 'La operaci\u00f3n super\u00f3 su tiempo m\u00e1ximo. Revis\u00e1 el estado y los detalles antes de reintentar.', HARNESS_STOP_PENDING: 'No se pudo confirmar que la ejecuci\u00f3n se detuvo. No inicies otra tarea hasta actualizar su estado.', edit: 'Editar tarea', environmentNotes: 'Revisiones del entorno', technical: 'Detalle t\u00e9cnico', 'orphan-worktrees': 'Hay espacios de trabajo de tareas anteriores que conviene revisar.', 'dead-locks': 'Quedaron registros de tareas interrumpidas. No hay que reiniciarlas para preparar esta tarea.', previousFailures: 'Hay ejecuciones anteriores que necesitan revisi\u00f3n.', 'dirty-tree': 'El proyecto tiene cambios locales anteriores a esta tarea. Revisalos para distinguirlos de los cambios nuevos.', 'context-manager': 'Preparar el contexto', architect: 'Dise\u00f1ar e implementar el cambio', logger: 'Registrar el resultado', backend: 'Implementaci\u00f3n de API', backoffice: 'Interfaz de administraci\u00f3n', infra: 'Infraestructura', documentation: 'Documentaci\u00f3n', tester: 'Pruebas', 'security-auditor': 'Revisi\u00f3n de seguridad', repo: 'Proyecto', docs: 'Documentaci\u00f3n', empty: 'Prepar\u00e1 una tarea para ver ac\u00e1 el plan, el avance y el resultado.', preparing: 'Revisando requisitos', questions: 'Falta tu respuesta', review: 'Plan listo para revisar', creating: 'Creando tarea', running: 'En ejecuci\u00f3n', stopping: 'Deteniendo tarea', completed: 'Completada', failed: 'Fall\u00f3', interrupted: 'Interrumpida \u00b7 sin proceso activo', blocked: 'Necesita atenci\u00f3n', cancelled: 'Cancelada', start: 'Ejecutar con Harness', answer: 'Continuar con estas respuestas', resume: 'Reanudar tarea', retry: 'Reintentar tarea', stop: 'Detener tarea', logs: 'Ver detalles', changes: 'Revisar cambios', stale: 'No se pudo actualizar el progreso. La \u00faltima lectura puede estar desactualizada.', checked: '\u00daltima actualizaci\u00f3n', noProjects: 'Eleg\u00ed un Harness de proyecto compatible o configur\u00e1 el incluido en el IDE.', preparingHint: 'Revisando la tarea. Pod\u00e9s seguir trabajando mientras el Harness prepara el plan.', direct: 'El Harness considera que esta tarea puede resolverse directamente. Si confirm\u00e1s este plan, se ejecutar\u00e1 con el circuito completo de agentes y verificaciones.', blockedHint: 'Revis\u00e1 las preguntas, los avisos y los detalles antes de volver a preparar la tarea.', reviewHint: 'Revis\u00e1 los pasos. Al confirmar, el Harness puede modificar archivos y ejecutar verificaciones del proyecto.', observed: 'Revisar tarea detectada', passed: 'Completado', skipped: 'Omitido', developer: 'Implementaci\u00f3n', reviewer: 'Revisi\u00f3n de c\u00f3digo', verifier: 'Verificaci\u00f3n', planner: 'Planificaci\u00f3n', security: 'Revisi\u00f3n de seguridad' }).map(([key, value]) => [key, t(value)])),
				trusted: t('Workspace confiable \u00b7 Se solicita confirmaci\u00f3n antes de ejecutar tareas.'),
				restricted: t('Modo restringido \u00b7 Marc\u00e1 el workspace como confiable para ejecutar tareas.'),
				emptyProjects: t('Abr\u00ed una carpeta para detectar su Harness o configurar el incluido en el IDE.'),
				emptyJobs: t('Todav\u00eda no hay tareas del IDE guardadas en este workspace.'),
				emptyProgress: t('Sin progreso externo disponible. Abr\u00ed un proyecto compatible y marc\u00e1 el workspace como confiable.'),
				progressError: t('No se pudo consultar el progreso. Verific\u00e1 que Node y el harness est\u00e9n disponibles y volv\u00e9 a actualizar.'),
				duration: t('Duraci\u00f3n'),
				repeat: t('Repetir tarea'),
				states: { interrupted: t('Interrumpida'), running: t('En ejecuci\u00f3n'), passed: t('Completada'), failed: t('Fall\u00f3'), cancelled: t('Cancelada'), ended: t('Finaliz\u00f3 sin c\u00f3digo de salida'), unknown: t('Resultado desconocido tras reiniciar el IDE'), completed: t('Completada'), stalled: t('Sin proceso activo'), active: t('Activa'), pending: t('Pendiente'), blocked: t('Bloqueada'), aborted: t('Abortada') }
			},
			projects: all.map(({ profile }: any, index: any) => ({ id: profile.id, name: profile.name, root: profile.root, authorityReason: profile.authority?.reason, connection: controller.getHarnessConnection?.(profile.root), actions: profile.actions, workflow: profile.workflow === true, tools: (profile.tools || []).filter((tool: any) => profile.id !== 'armotusitio' || controller.getHarnessConnection?.(profile.root)?.value?.operations.includes(tool.id)).map((tool: any) => ({ ...tool, title: t(tool.title), description: t(tool.description) })), provider: providers[index].label, customProvider: profile.id === 'armotusitio' || providers[index].custom === true, providerSupported: providers[index].supported === true && !providers[index].error })),
			nativeProjects, nativeLabels: { open: t('Abrir un proyecto'), compatibility: t('Ver compatibilidad'), diagnostics: t('Diagn\u00f3stico'), gates: t('Ver verificaciones'), dependencies: t('Depende de'), newTask: t('Nueva tarea'), projectEngine: t('Harness del proyecto'), projectHint: t('Este proyecto usa su propio Harness. Revis\u00e1s el plan antes de autorizar la ejecuci\u00f3n.'), unsupported: t('El Harness del proyecto tiene prioridad, pero su entrada no es compatible con el IDE. No se iniciar\u00e1 otro motor.'), setup: t('Configurar este proyecto'), setupHint: t('Revis\u00e1 los comandos que usar\u00e1 el Harness. Todav\u00eda no se ejecuta nada.'), readyHint: t('Cre\u00e1 una verificaci\u00f3n local, revis\u00e1 sus comandos y eleg\u00ed cu\u00e1ndo ejecutarla.'), more: t('Historial y opciones'), attempts: t('Intentos'), empty: t('Todav\u00eda no hay tareas en este proyecto.'), inspect: t('Detalle t\u00e9cnico'), approve: t('Revisar y ejecutar'), running: t('Ver tarea en curso'), recover: t('Revisar interrupci\u00f3n'), engine: t('Harness incluido en el IDE'), configure: t('Configurar'), remove: t('Retirar configuraci\u00f3n generada'), create: t('Nueva tarea local'), run: t('Ejecutar'), history: t('Planes, intentos y evidencias'), cancel: t('Cancelar'), reconcile: t('Reconciliar'), error: t('No se pudo leer el estado. Abr\u00ed el diagn\u00f3stico.'), restricted: t('Marc\u00e1 el workspace como confiable para consultar sus tareas.'), capabilities: t('Verificaciones locales sin IA. Los proveedores y agentes requieren una integraci\u00f3n adicional.'), interrupted: t('Resultado incierto; requiere reconciliaci\u00f3n expl\u00edcita.') },
			workflows: workspace.views(), toolResult: workspace.toolResult(),
			jobs: controller.getHistory().map((job: any) => ({ id: job.id, action: job.action, host: job.host, state: job.state, project: job.project, startedAt: job.startedAt, endedAt: job.endedAt, repeatable: controller.canRepeat(job), repeatBlocked: controller.isBusy(job.project, job.action) || !all.some(({ profile }: any) => profile.root === job.project && profile.actions.includes(job.action)) })),
			progress: controller.readHarnessProgress?.() || controller.progress
		});
	}
	context.subscriptions.push(vscode.commands.registerCommand('atsIde.home', (options: any = undefined) => {
		if (typeof options?.task === 'string' && typeof options?.root === 'string') { reveal = { type: 'reveal', id: options.task, project: options.root }; }
		if (typeof options?.prompt === 'string' && options.prompt.length <= 10000) { draft = options.prompt; }
		if (panel) { panel.reveal(); if (reveal) { void panel.webview.postMessage(reveal); reveal = undefined; } if (draft) { void panel.webview.postMessage({ type: 'draft', text: draft }); draft = undefined; } update(); return; }
		const resources = vscode.Uri.joinPath(context.extensionUri, 'resources');
		panel = vscode.window.createWebviewPanel('atsIde.home', t('Inicio \u00b7 ArmotuSitio IDE'), vscode.ViewColumn.One, {
			enableScripts: true, localResourceRoots: [resources, vscode.Uri.joinPath(context.extensionUri, 'dist')]
		});
		const current = panel;
		const nonce = randomBytes(24).toString('base64');
		const uri = (name: any) => current.webview.asWebviewUri(vscode.Uri.joinPath(resources, name)).toString();
		current.webview.html = `<!doctype html><html lang="es-AR"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${current.webview.cspSource}; style-src ${current.webview.cspSource}; script-src 'nonce-${nonce}';">
<link rel="stylesheet" href="${uri('home.css')}"><title>ArmotuSitio IDE</title></head>
<body><main>
<header class="hero">
<div class="hero-main">
<div class="hero-brand"><img src="${uri('logo.png')}" alt="" width="44" height="44"><div><p class="eyebrow">ArmotuSitio IDE</p><h1>${t('\u00bfQu\u00e9 construimos hoy?')}</h1></div></div>
<p class="hero-lead">${t('Contale a Lola qu\u00e9 necesit\u00e1s. Te propone un plan, vos lo aprob\u00e1s y las pruebas del proyecto confirman el resultado.')}</p>
<form id="ask" class="launcher" aria-label="${t('Pedido para Lola')}">
<div id="ask-project" class="launcher-project" data-label="${t('Proyecto del pedido')}" hidden></div>
<div class="launcher-box"><svg class="launcher-mark" aria-hidden="true" width="20" height="20" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.75 13.75 8 2.25l5.25 11.5"/><path d="M4.9 9.25h1.75M9.35 9.25h1.75"/><circle cx="8" cy="9.25" r="1.35"/></svg>
<textarea id="ask-text" rows="2" aria-label="${t('\u00bfQu\u00e9 quer\u00e9s que haga Lola?')}" aria-describedby="ask-keys" placeholder="${t('Por ejemplo: agreg\u00e1 validaci\u00f3n al formulario de contacto')}"></textarea>
<button id="ask-send" class="launcher-send" type="submit" title="${t('Enviar a Lola')}" aria-label="${t('Enviar a Lola')}"><svg aria-hidden="true" width="18" height="18" viewBox="0 0 16 16"><path fill="currentColor" d="M1.7 2.1a.6.6 0 0 1 .7-.1l11.5 5.5a.6.6 0 0 1 0 1.1L2.4 14a.6.6 0 0 1-.8-.7L3 8.6h5.3a.6.6 0 0 0 0-1.2H3L1.6 2.7a.6.6 0 0 1 .1-.6Z"/></svg></button></div>
<div class="suggestions" role="group" aria-label="${t('Ideas para empezar')}">
<button type="button" class="suggestion" data-prompt="${t('Encontr\u00e1 y correg\u00ed el error que ')}">${t('Corregir un error')}</button>
<button type="button" class="suggestion" data-prompt="${t('Agreg\u00e1 una funci\u00f3n para ')}">${t('Agregar una funci\u00f3n')}</button>
<button type="button" class="suggestion" data-prompt="${t('Escrib\u00ed pruebas para ')}">${t('Escribir pruebas')}</button>
<button type="button" class="suggestion" data-prompt="${t('Explicame c\u00f3mo est\u00e1 organizado este proyecto.')}">${t('Entender el proyecto')}</button>
</div>
<p id="ask-keys" class="launcher-keys"><kbd>Enter</kbd> ${t('env\u00eda')} \u00b7 <kbd>Shift</kbd>+<kbd>Enter</kbd> ${t('nueva l\u00ednea')} \u00b7 ${t('Lola se abre al costado, junto a tu c\u00f3digo.')}</p>
<p id="ask-empty" class="launcher-empty" hidden>${t('Abr\u00ed un proyecto para pedirle algo a Lola.')} <button type="button" class="ghost" data-action="open">${t('Abrir un proyecto')}</button></p>
<p id="ask-status" class="launcher-status" role="status" data-sent="${t('Listo: Lola recibi\u00f3 tu pedido.')}"></p>
</form>
<button type="button" class="link-button" data-action="alice">${t('Abrir Lola sin un pedido')}</button>
</div>
<aside class="hero-flow" aria-labelledby="flow-title">
<h2 id="flow-title">${t('C\u00f3mo trabaja Lola')}</h2>
<ol>
<li><span class="flow-step" aria-hidden="true">1</span><div><strong>${t('Ped\u00eds')}</strong><span>${t('Con tus palabras, como a una colega.')}</span></div></li>
<li><span class="flow-step" aria-hidden="true">2</span><div><strong>${t('Planifica')}</strong><span>${t('Propone los pasos y c\u00f3mo se va a verificar.')}</span></div></li>
<li><span class="flow-step" aria-hidden="true">3</span><div><strong>${t('Aprob\u00e1s')}</strong><span>${t('Nada cambia sin tu confirmaci\u00f3n.')}</span></div></li>
<li><span class="flow-step done" aria-hidden="true">\u2713</span><div><strong>${t('Verifica')}</strong><span>${t('Las pruebas del proyecto deciden si qued\u00f3 bien.')}</span></div></li>
</ol>
</aside>
</header>
<p id="trust" class="notice" role="status" hidden></p>
<section class="stats" aria-label="${t('Resumen de actividad')}">
<a class="stat" href="#feed-now"><span class="stat-value" id="stat-now">0</span><span class="stat-label">${t('En curso')}</span></a>
<a class="stat warn" href="#feed-attention"><span class="stat-value" id="stat-attention">0</span><span class="stat-label">${t('Necesitan tu atenci\u00f3n')}</span></a>
<a class="stat ok" href="#feed-recent"><span class="stat-value" id="stat-recent">0</span><span class="stat-label">${t('Terminadas')}</span></a>
<a class="stat danger" href="#feed-failed"><span class="stat-value" id="stat-failed">0</span><span class="stat-label">${t('Fallaron o se detuvieron')}</span></a>
</section>
<section id="feed-attention" class="feed-section attention" aria-labelledby="feed-attention-title" hidden><h2 id="feed-attention-title"></h2><ul class="feed-list"></ul></section>
<section id="feed-now" class="feed-section" aria-labelledby="feed-now-title"><h2 id="feed-now-title"></h2><ul class="feed-list" aria-live="polite"></ul></section>
<input id="feed-filter" class="feed-filter" type="search" hidden>
<section id="feed-recent" class="feed-section" aria-labelledby="feed-recent-title"><h2 id="feed-recent-title"></h2><ul class="feed-list"></ul></section>
<section id="feed-failed" class="feed-section failed" aria-labelledby="feed-failed-title"><h2 id="feed-failed-title"></h2><ul class="feed-list"></ul></section>
<section class="quick" aria-labelledby="quick-title"><h2 id="quick-title" class="section-title">${t('Accesos r\u00e1pidos')}</h2><div class="quick-grid">
<button type="button" class="quick-card" data-action="prepare"><span class="quick-icon" aria-hidden="true">\u2726</span><strong>${t('Preparar una tarea')}</strong><span>${t('Plan con verificaciones; se ejecuta solo si lo aprob\u00e1s')}</span></button>
<button type="button" class="quick-card" data-action="changes"><span class="quick-icon" aria-hidden="true">\u21c4</span><strong>${t('Revisar cambios')}</strong><span>${t('Ver qu\u00e9 archivos cambiaron antes de compartir')}</span></button>
<button type="button" class="quick-card" data-action="github"><span class="quick-icon" aria-hidden="true">\u25ce</span><strong>GitHub</strong><span>${t('Pull requests y ejecuciones de Actions')}</span></button>
<button type="button" class="quick-card" data-action="mcp"><span class="quick-icon" aria-hidden="true">\u2318</span><strong>MCP ArmotuSitio</strong><span>${t('Conectar Work Management')}</span></button>
<button type="button" class="quick-card" data-action="theme"><span class="quick-icon" aria-hidden="true">\u25d0</span><strong>${t('Cambiar tema')}</strong><span>${t('Claro, oscuro o alto contraste')}</span></button>
</div></section>
<nav id="project-strip" class="project-strip" aria-label="${t('Proyectos')}"></nav>
<details id="more" class="more"><summary>${t('M\u00e1s')}</summary>
<section aria-labelledby="projects-title"><div class="section-heading"><h2 id="projects-title">${t('Tus proyectos')}</h2><span class="muted">${t('Harness local')}</span></div><div id="projects"></div></section>

<details id="task-composer"><summary>${t('Preparar una tarea')}</summary><section aria-labelledby="task-title"><h2 id="task-title">${t('Describ\u00ed lo que necesit\u00e1s')}</h2><p class="muted">${t('Primero se prepara un plan. La ejecuci\u00f3n requiere tu aprobaci\u00f3n.')}</p>
<form id="task-form"><div class="task-selectors"><label for="task-project">${t('Proyecto')}<select id="task-project" required></select></label><label for="task-host"><span id="task-host-title">${t('IA para esta tarea')}</span><select id="task-host"><option value="project">${t('Configuraci\u00f3n del proyecto')}</option><option value="codex">Codex</option><option value="claude">Claude Code</option></select></label></div>
<label for="task-text">${t('\u00bfQu\u00e9 quer\u00e9s hacer?')}</label><textarea id="task-text" rows="5" maxlength="32000" required placeholder="${t('Describ\u00ed el cambio y c\u00f3mo sabremos que est\u00e1 terminado.')}"></textarea>
<p class="muted" id="task-hint">${t('Primero se revisan los requisitos y las verificaciones del proyecto. La ejecuci\u00f3n empieza cuando confirm\u00e1s el plan.')}</p>
<button id="prepare-task" type="submit">${t('Preparar tarea')}</button><p id="task-feedback" role="status" aria-live="polite"></p></form></section>
</details>
<section aria-labelledby="activity-title"><div class="section-heading"><h2 id="activity-title">${t('Tus tareas')}</h2><button type="button" class="secondary icon-button" data-action="refresh" title="${t('Actualizar estado')}" aria-label="${t('Actualizar estado')}"><svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16"><path fill="currentColor" d="M13 2v4H9l1.5-1.5A4.5 4.5 0 1 0 12.4 9h1A5.5 5.5 0 1 1 11.2 3.8L13 2Z"/></svg></button></div><div id="workflow-runs" aria-live="polite"></div></section>
<details class="advanced"><summary>${t('Herramientas avanzadas e integraciones')}</summary><p class="muted">${t('Tambi\u00e9n est\u00e1n en la paleta de comandos (ArmoTuSitio: \u2026).')}</p>
<section aria-labelledby="native-tools-title"><h2 id="native-tools-title">${t('Herramientas del Harness')}</h2><form id="native-tools"><label for="tool-project">${t('Proyecto')}<select id="tool-project"></select></label><label for="tool-choice">${t('\u00bfQu\u00e9 necesit\u00e1s hacer?')}<select id="tool-choice"></select></label><p id="tool-description" class="muted"></p><label id="tool-task-label" for="tool-task" hidden>${t('Identificador de la tarea')}<input id="tool-task" maxlength="100" placeholder="20261024-\u2026"></label><label id="tool-host-label" for="tool-host" hidden>${t('IA que quer\u00e9s probar')}<select id="tool-host"><option value="codex">Codex</option><option value="claude">Claude Code</option></select></label><button id="tool-run" type="submit">${t('Abrir herramienta')}</button></form><div id="tool-result" aria-live="polite"></div></section>
<div class="toolbar"><button data-action="open">${t('Abrir un proyecto')}</button><button class="secondary" data-action="theme">${t('Cambiar tema')}</button><button class="secondary" data-action="refresh">${t('Actualizar')}</button></div>


<section aria-labelledby="tools-title"><h2 id="tools-title">${t('Herramientas')}</h2><div class="tools">
<button class="tool" data-action="chat"><strong>Chat @harness</strong><span>${t('Consultar el Harness y gestionar proyectos y tareas')}</span></button>
<button class="tool" data-action="mcp"><strong>MCP ArmotuSitio</strong><span>${t('Configurar la clave de Work Management')}</span></button>
<button class="tool" data-action="agent"><strong>Claude / Codex</strong><span>${t('Enviar una tarea a tu CLI instalada')}</span></button>
<button class="tool" data-action="context"><strong>${t('Contexto')}</strong><span>${t('Explorar el inventario del proyecto')}</span></button>
<button class="tool" data-action="worktrees"><strong>Git worktrees</strong><span>${t('Consultar espacios de trabajo aislados')}</span></button>
<button class="tool" data-action="github"><strong>GitHub</strong><span>${t('Consultar PRs y ejecuciones de Actions')}</span></button>
<button class="tool" data-action="n8n"><strong>n8n</strong><span>${t('Abrir tu dashboard configurado')}</span></button>
<button class="tool" data-action="plan"><strong>${t('Planes de agentes')}</strong><span>${t('Validar dependencias y presupuesto de un JSON')}</span></button>
</div></section>
<section aria-labelledby="progress-title"><h2 id="progress-title">${t('Progreso del Harness')}</h2><div id="progress" aria-live="polite"></div></section>
<section aria-labelledby="runs-title"><div class="section-heading"><h2 id="runs-title">${t('Historial de tareas del IDE')}</h2><div class="actions"><button class="secondary" data-action="clear">${t('Borrar historial')}</button><button class="secondary" data-action="cancel">${t('Cancelar una tarea')}</button></div></div><p class="muted">${t('Hasta 20 tareas por proyecto. Se guardan en este workspace, sin logs ni comandos privados.')}</p><div id="runs" role="log" aria-live="polite"></div></section>
</details></details>
<footer>${t('Desarrollado por')} Alejandro Daniel Di Stefano &middot; <a href="https://armotusitio.com.ar" target="_blank" rel="noopener noreferrer">ArmoTuSitio.com.ar</a></footer>
</main><script nonce="${nonce}" src="${current.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'dist', 'home.js'))}"></script></body></html>`;
		const disposables: any[] = [];
		disposables.push(current.webview.onDidReceiveMessage(async (message: any) => {
			if (!message || typeof message.action !== 'string') { return; }
			// Requests and feed actions go through Lola: one circuit, one validation, idempotent actions. Inicio has no conversation of its own.
			if (message.action === 'ask' && typeof message.text === 'string' && typeof message.folder === 'string') { await chat?.ask(message.folder, message.text); return; }
			if (message.action === 'act' && typeof message.id === 'string' && typeof message.command === 'string') {
				if (await chat?.act(message.id, message.command)) { return; }
				if (await controller.goalAct?.(message.id, message.command)) { return; }
				// Task and external items open their detail, which lives under "Mas".
				const item = feed?.snapshot().find((entry: any) => entry.id === message.id);
				if (item?.kind === 'task' && item.parentId) { void panel?.webview.postMessage({ type: 'reveal', id: item.parentId, project: item.project }); }
				void panel?.webview.postMessage({ type: 'openMore' });
				return;
			}
			if (message.action === 'projectInfo') {
				const project = (await projects()).find((project: any) => project.profile.root === message.root);
				if (project?.profile.id === 'project-native') { await vscode.window.showInformationMessage(t('El Harness del proyecto conserva la prioridad. Para usarlo desde el IDE debe ofrecer una entrada y un contrato compatibles. No se modificaron sus archivos.')); }
				return;
			}
			if (message.action === 'native') {
				const commands = ['nativeConfigure', 'nativeRemoveConfiguration', 'nativeNewTask', 'nativeRunTask', 'nativeStatus', 'nativeSupport', 'nativeCancel', 'nativeReconcile', 'nativeAgentExecute', 'nativeAgentWorkflow', 'nativeAgentMetrics', 'nativeWorkflowHistory', 'nativeWorkflowReconcile', 'nativeWorktreeCleanup', 'nativeProviderDiagnostics'];
				if (commands.includes(message.command) && typeof message.root === 'string' && (vscode.workspace.workspaceFolders || []).some((folder: any) => folder.uri.fsPath === message.root)) { await vscode.commands.executeCommand('atsHarness.' + message.command, message.root, typeof message.id === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(message.id) ? message.id : undefined); }
				await update(); return;
			}
			if (await workspace.receive(message)) { await update(); return; }
			if (message.action === 'refresh' || message.action === 'ready') { if (message.action === 'refresh') { await controller.refreshActivity(true); } await update(); if (reveal && panel) { void panel.webview.postMessage(reveal); reveal = undefined; } if (draft && panel) { void panel.webview.postMessage({ type: 'draft', text: draft }); draft = undefined; } return; }
			if (message.action === 'open') {
				const folders = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, canSelectMany: false, openLabel: t('Agregar proyecto') });
				if (folders?.length) { vscode.workspace.updateWorkspaceFolders(vscode.workspace.workspaceFolders?.length || 0, 0, { uri: folders[0] }); }
				return;
			}
			if (message.action === 'execute') {
				const project = (await projects()).find((p: any) => p.profile.root === message.root);
				if (project && project.profile.actions.includes(message.command)) {
					await controller.execute(project.folder.uri.toString(), message.command);
				}
				return;
			}
			if (message.action === 'provider') {
				const project = (await projects()).find((p: any) => p.profile.root === message.root);
				if (project) { await vscode.commands.executeCommand('atsHarness.selectProvider', project.folder.uri.toString()); }
				return;
			}
			if (message.action === 'repeat') { if (typeof message.id === 'string') { await controller.repeat(message.id); } return; }
			const commands: Record<string, string> = { changes: 'workbench.view.scm', theme: 'workbench.action.selectTheme', chat: 'atsIde.chat', alice: 'atsIde.alice', mcp: 'atsIde.mcpConfigure', agent: 'atsIde.agent', context: 'atsIde.context', worktrees: 'atsIde.worktrees', github: 'atsIde.github', n8n: 'atsIde.n8n', plan: 'atsHarness.reviewPlan', cancel: 'atsHarness.cancelTask', clear: 'atsHarness.clearHistory' };
			if (Object.hasOwn(commands, message.action)) { await vscode.commands.executeCommand(commands[message.action]); }
		}));
		disposables.push(current.onDidDispose(() => { panel = undefined; for (const disposable of disposables) { disposable.dispose(); } }));
	}));
	context.subscriptions.push(controller.onDidChangeTreeData(update), vscode.workspace.onDidGrantWorkspaceTrust(update), { dispose: () => panel?.dispose() });
}

