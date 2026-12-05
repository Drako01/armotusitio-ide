/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/** Copy of Inicio's activity sections: short sentences that say what is happening and what to do. */
function inicioLabels(t: any) {
	return {
		attention: t('Necesita tu atenci\u00f3n'), now: t('En curso'), recent: t('Terminadas'), failed: t('Fallaron o se detuvieron'), projects: t('Proyectos'), more: t('M\u00e1s'),
		idle: t('Nada en curso.'), noRecent: t('Todav\u00eda no termin\u00f3 ninguna ejecuci\u00f3n.'), noFailed: t('Ninguna ejecuci\u00f3n fall\u00f3.'), stale: t('Desactualizado'), filter: t('Filtrar'),
		states: { queued: t('En espera'), running: t('En curso'), paused: t('Esperando'), completed: t('Completada'), partial: t('Parcial'), blocked: t('Bloqueada'), unchanged: t('Sin cambios'), failed: t('Fallida'), cancelled: t('Cancelada'), interrupted: t('Interrumpida') },
		needs: { approval: t('Plan listo para aprobar'), answer: t('Esperando tu respuesta'), review: t('Entrega lista para revisar'), service: t('Falta un servicio'), credential: t('Falta una credencial'), policy: t('Necesita un permiso'), decision: t('Necesita tu decisi\u00f3n'), toolchain: t('Falta una herramienta'), disk: t('Falta espacio en disco') },
		actions: { open: t('Ver'), stop: t('Detener'), approve: t('Aprobar y ejecutar'), continue: t('Continuar'), retry: t('Reintentar'), answer: t('Responder') },
		stages: { preparing: t('Preparando'), agent: t('Agente trabajando'), verifying: t('Verificando') },
		step: t('Paso {0} de {1}', '{0}', '{1}'), elapsed: t('hace {0}', '{0}'),
		kinds: { 'chat-run': t('Chat'), task: t('Tarea'), external: t('Harness del proyecto') }
	};
}

export { inicioLabels };
