/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * The error dictionary: the safe code shown for any failure and what the user can do about it (block J).
 * Exact entries first, then one entry per code family. Operating-system errors get their own codes; anything else
 * becomes `HARNESS_OPERATION_FAILED`, and its real cause goes to the local error log so it can be diagnosed.
 */
import { redactSecrets } from './native-redact.ts';

type Translate = (message: string, ...args: string[]) => string;
type Hint = (t: Translate) => string;

const DIAGNOSE = '\u00abArmoTuSitio: Diagn\u00f3stico del Harness nativo\u00bb';
/** Output channel that keeps the real cause of each failure; created in `native-integration.ts`. */
export const ERROR_LOG_CHANNEL = 'ArmotuSitio Harness: errores';
const ERROR_LOG = '\u00abSalida \u203a ' + ERROR_LOG_CHANNEL + '\u00bb';
const RECONCILE_FENCE = '\u00abArmoTuSitio: Reconciliar lock compartido obsoleto\u00bb';

/** Operating-system error numbers (Node `error.code`) worth their own explanation, and the safe code each maps to. */
const SYSTEM_ERRORS: Record<string, string> = {
	EPERM: 'HARNESS_SYSTEM_PERMISSION_DENIED', EACCES: 'HARNESS_SYSTEM_PERMISSION_DENIED',
	ENOENT: 'HARNESS_SYSTEM_NOT_FOUND',
	ENOSPC: 'HARNESS_SYSTEM_DISK_FULL', EDQUOT: 'HARNESS_SYSTEM_DISK_FULL',
	EBUSY: 'HARNESS_SYSTEM_FILE_BUSY', ETXTBSY: 'HARNESS_SYSTEM_FILE_BUSY',
	EMFILE: 'HARNESS_SYSTEM_TOO_MANY_OPEN_FILES', ENFILE: 'HARNESS_SYSTEM_TOO_MANY_OPEN_FILES',
	ENAMETOOLONG: 'HARNESS_SYSTEM_PATH_TOO_LONG',
	EROFS: 'HARNESS_SYSTEM_READ_ONLY',
	ENOMEM: 'HARNESS_SYSTEM_OUT_OF_MEMORY',
	ECONNREFUSED: 'HARNESS_SYSTEM_NETWORK', ECONNRESET: 'HARNESS_SYSTEM_NETWORK', ENOTFOUND: 'HARNESS_SYSTEM_NETWORK', EAI_AGAIN: 'HARNESS_SYSTEM_NETWORK',
	ETIMEDOUT: 'HARNESS_SYSTEM_NETWORK', ENETUNREACH: 'HARNESS_SYSTEM_NETWORK', EHOSTUNREACH: 'HARNESS_SYSTEM_NETWORK'
};

/** Where the real cause of a failure is written; installed once by the extension host. */
let errorLog: ((line: string) => void) | undefined;
/** Errors already written, so one failure read by several callers is logged once. */
const logged = new WeakSet<object>();

/** Sends the real cause of every failure that is not a `HARNESS_*` code to `log` (the IDE's local error log). */
export function setErrorLog(log: ((line: string) => void) | undefined): void { errorLog = log; }

/** Real cause of a failure, redacted and bounded: type, system code and call, message and the first stack frames. */
function errorCause(error: unknown): string {
	if (!(error instanceof Error)) { return redactSecrets(String(error)).slice(0, 500); }
	const { code, syscall } = error as NodeJS.ErrnoException;
	const frames = (error.stack ?? '').split('\n').map(line => line.trim()).filter(line => line.startsWith('at ')).slice(0, 4);
	return redactSecrets([error.name + (code ? ' ' + code : '') + (syscall ? ' (' + syscall + ')' : '') + ': ' + error.message.slice(0, 500), ...frames].join('\n  '));
}

/**
 * Stable code safe to show for any failure: `HARNESS_*` codes pass through, known system errors get their own code,
 * anything else is `HARNESS_OPERATION_FAILED`. Messages are never shown (they may carry paths or private detail), but
 * whatever is not a `HARNESS_*` code is written to the local error log with its real cause.
 */
export function harnessErrorCode(error: unknown): string {
	if (error instanceof Error && /^HARNESS_[A-Z_]+$/.test(error.message)) { return error.message; }
	const errno = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
	const code = errno && Object.hasOwn(SYSTEM_ERRORS, errno) ? SYSTEM_ERRORS[errno] : 'HARNESS_OPERATION_FAILED';
	const key = typeof error === 'object' && error !== null ? error : undefined;
	if (errorLog && !(key && logged.has(key))) {
		if (key) { logged.add(key); }
		// Best effort: a failing log must not hide the failure being reported.
		try { errorLog(code + ' \u2190 ' + errorCause(error)); } catch { /* reported below anyway */ }
	}
	return code;
}

const EXACT: Record<string, Hint> = {
	HARNESS_EXTENSION_CHECK_TRANSPORT: t => t('Una extensi\u00f3n declar\u00f3 su servidor de herramientas de una forma que Lola no puede usar para sus controles. Actualiz\u00e1 la extensi\u00f3n; mientras tanto el control figura como no corrido.'),
	HARNESS_EXTENSION_CHECK_TIMEOUT: t => t('Una extensi\u00f3n tard\u00f3 m\u00e1s de dos minutos en responder un control de Lola. El control figura como no corrido; reintent\u00e1 cuando la m\u00e1quina est\u00e9 menos cargada.'),
	HARNESS_LEDGER_BAD_ID: t => t('La conversaci\u00f3n tiene un identificador que Lola no puede usar para guardar sus tareas. Empez\u00e1 una conversaci\u00f3n nueva; la anterior queda guardada.'),
	HARNESS_GOAL_RESUME_BRANCH_GONE: t => t('No pude seguir el objetivo frenado porque su rama de trabajo ya no est\u00e1. Pedilo de nuevo y lo empiezo desde el estado actual del proyecto.'),
	HARNESS_SYSTEM_PERMISSION_DENIED: t => t('El sistema no dej\u00f3 leer o escribir un archivo o carpeta del proyecto. Suele pasar con carpetas creadas por otro programa o como administrador: revis\u00e1 sus permisos (Propiedades \u203a Seguridad). La ruta exacta qued\u00f3 en {0}.', ERROR_LOG),
	HARNESS_SYSTEM_NOT_FOUND: t => t('Un archivo o carpeta que se necesitaba ya no existe: quiz\u00e1s se borr\u00f3 o se movi\u00f3 mientras se trabajaba. Reintent\u00e1; la ruta exacta qued\u00f3 en {0}.', ERROR_LOG),
	HARNESS_SYSTEM_DISK_FULL: t => t('El disco est\u00e1 lleno. Liber\u00e1 espacio y reintent\u00e1.'),
	HARNESS_SYSTEM_FILE_BUSY: t => t('Otro programa tiene abierto o bloqueado un archivo (por ejemplo el antivirus, un servidor en marcha u otra ventana). Cerralo y reintent\u00e1; cu\u00e1l es qued\u00f3 en {0}.', ERROR_LOG),
	HARNESS_SYSTEM_TOO_MANY_OPEN_FILES: t => t('El sistema lleg\u00f3 al l\u00edmite de archivos abiertos. Cerr\u00e1 programas que no uses y reintent\u00e1.'),
	HARNESS_SYSTEM_PATH_TOO_LONG: t => t('Una ruta del proyecto es demasiado larga para el sistema. Mov\u00e9 el proyecto a una carpeta con una ruta m\u00e1s corta y reintent\u00e1.'),
	HARNESS_SYSTEM_READ_ONLY: t => t('El disco o la carpeta es de solo lectura. Abr\u00ed el proyecto desde una ubicaci\u00f3n donde puedas escribir.'),
	HARNESS_SYSTEM_OUT_OF_MEMORY: t => t('La computadora se qued\u00f3 sin memoria. Cerr\u00e1 programas que no uses y reintent\u00e1.'),
	HARNESS_SYSTEM_NETWORK: t => t('No hubo conexi\u00f3n con un servicio externo (internet, un servidor o un proveedor de IA). Revis\u00e1 tu conexi\u00f3n y reintent\u00e1.'),
	HARNESS_CHAT_BUSY: t => t('Esper\u00e1 a que termine la respuesta en curso antes de cambiar la memoria del proyecto.'),
	HARNESS_DECISIONS_INVALID: t => t('El registro de memoria est\u00e1 vac\u00edo o es demasiado largo. Us\u00e1 un texto de hasta 2000 caracteres.'),
	HARNESS_DECISIONS_MISSING: t => t('Ese ID no est\u00e1 en la memoria activa del proyecto. Revis\u00e1 la lista con /memoria.'),
	HARNESS_DECISIONS_UNAVAILABLE: t => t('La memoria del proyecto no est\u00e1 disponible en esta conversaci\u00f3n. Abr\u00ed el chat desde una carpeta confiable.'),
	HARNESS_DELEGATION_PROFILE_UNAVAILABLE: t => t('Ese perfil no existe, est\u00e1 deshabilitado o tiene otro rol. Revis\u00e1 .armotusitio/agents.json.'),
	HARNESS_CLAUDE_HOOK_CHANGED: t => t('El hook cambi\u00f3 y qued\u00f3 deshabilitado. Revisalo con /integraciones antes de habilitarlo de nuevo.'),
	HARNESS_CLAUDE_HOOK_DECLINED: t => t('Cancelaste el hook: no se envi\u00f3 el mensaje. Pod\u00e9s deshabilitarlo con /integraciones.'),
	HARNESS_CLAUDE_HOOK_FAILED: t => t('El hook fall\u00f3 o la pol\u00edtica del IDE lo rechaz\u00f3. Revis\u00e1 la terminal; el mensaje no se envi\u00f3.'),
	HARNESS_CLAUDE_HOOK_BUSY: t => t('Esper\u00e1 a que termine el hook antes de enviar otro mensaje.'),
	HARNESS_CLAUDE_INTEGRATION_CONTEXT_CHANGED: t => t('Cambi\u00f3 el proyecto, la confianza o la actividad. Volv\u00e9 al proyecto y reintent\u00e1 cuando est\u00e9 libre.'),
	HARNESS_CLAUDE_INTEGRATION_UNSAFE: t => t('La integraci\u00f3n contiene rutas enlazadas o inseguras. Us\u00e1 archivos regulares dentro del proyecto.'),
	HARNESS_CLAUDE_INTEGRATION_LIMIT: t => t('Hay demasiadas integraciones: el l\u00edmite es 64. Reduc\u00ed la configuraci\u00f3n del proyecto.'),
	HARNESS_CHAT_SESSION_INVALID: t => t('Eleg\u00ed una conversaci\u00f3n v\u00e1lida con /sesiones y retom\u00e1 su ID con /sesion.'),
	HARNESS_CHAT_SESSION_MISSING: t => t('La conversaci\u00f3n ya no est\u00e1 disponible en este proyecto. Actualiz\u00e1 /sesiones.'),
	HARNESS_CHAT_SESSION_LIMIT: t => t('Se alcanzaron las 32 conversaciones archivadas. Respald\u00e1 el historial antes de liberar espacio.'),
	HARNESS_CONTEXT_GIT_UNAVAILABLE: t => t('No se pudo consultar Git para adjuntar contexto. Revis\u00e1 git status en el proyecto y reintent\u00e1.'),
	HARNESS_DEBUG_EVIDENCE_INVALID: t => t('Us\u00e1 /debug COMANDO | ERROR con un comando breve y su salida de error acotada.'),
	HARNESS_DELEGATION_BUDGET_UNVERIFIED: t => t('La delegaci\u00f3n de Codex con hijos necesita medici\u00f3n agregada de cuota. Desactiv\u00e1 los subagentes o complet\u00e1 primero la instrumentaci\u00f3n; el l\u00edmite estricto no puede eludirse.'),
	HARNESS_TOOL_CHECKPOINT_INVALID: t => t('El checkpoint granular no es v\u00e1lido o no pertenece a este workspace. Eleg\u00ed otro registro existente desde el selector del Harness.'),
	HARNESS_TOOL_CHECKPOINT_USED: t => t('El checkpoint ya se restaur\u00f3. No se repetir\u00e1 para evitar sobrescribir modificaciones posteriores.'),
	HARNESS_TOOL_CHECKPOINT_RECOVERY_REQUIRED: t => t('El registro de una restauraci\u00f3n interrumpida no es confiable. Revis\u00e1 el workspace con git status y us\u00e1 el descarte por corrida; no se restaurar\u00e1 ese checkpoint.'),
	HARNESS_TOOL_CHECKPOINT_CHANGED: t => t('El contenido del archivo cambi\u00f3 mientras se verificaba el checkpoint. No se contin\u00faa la restauraci\u00f3n; revis\u00e1 el diff.'),
	HARNESS_DELEGATION_CHILD_UNEXPECTED: t => t('Codex intent\u00f3 iniciar subagentes sin la opci\u00f3n habilitada y la corrida se detuvo. Activ\u00e1 atsHarness.codexReadOnlySubagents solo si quer\u00e9s delegaci\u00f3n de solo lectura.'),
	HARNESS_DELEGATION_CHILD_DEPTH: t => t('Un subagente de Codex intent\u00f3 delegar a otro nivel. La profundidad m\u00e1xima es uno y la corrida se detuvo completa.'),
	HARNESS_DELEGATION_CHILD_LIMIT: t => t('Codex super\u00f3 el m\u00e1ximo de cuatro subagentes por turno y la corrida se detuvo. Divid\u00ed la tarea o continu\u00e1 sin delegar.'),
	HARNESS_DELEGATION_DENIED: t => t('La delegaci\u00f3n no fue autorizada y no inici\u00f3 otra llamada al modelo.'),
	RUNTIME_CONTEXT_EXCEEDED: t => t('La conversaci\u00f3n super\u00f3 la ventana de contexto del modelo. Us\u00e1 /bifurcar para seguir en una conversaci\u00f3n nueva con el resumen, o acot\u00e1 el pedido.'),
	RUNTIME_UNAUTHENTICATED: t => t('El proveedor rechaz\u00f3 la sesi\u00f3n. Inici\u00e1 sesi\u00f3n de nuevo desde \u00abArmoTuSitio: Cuentas de IA\u00bb y reintent\u00e1.'),
	RUNTIME_PROVIDER_UNAVAILABLE: t => t('El servicio del proveedor no respondi\u00f3 o se cort\u00f3 la conexi\u00f3n. La conversaci\u00f3n se conserva; reintent\u00e1 en unos minutos o eleg\u00ed el otro proveedor.'),
	RUNTIME_MODEL_UNAVAILABLE: t => t('El modelo configurado no existe para esta cuenta. Eleg\u00ed otro modelo en la configuraci\u00f3n del proveedor.'),
	RUNTIME_POLICY_BLOCKED: t => t('El proveedor bloque\u00f3 la consulta por su pol\u00edtica de uso o por demasiadas denegaciones. Revis\u00e1 el pedido y las aprobaciones antes de reintentar.'),
	RUNTIME_CONNECTION_LOST: t => t('El proceso del proveedor termin\u00f3 de forma inesperada. La conversaci\u00f3n se conserva y se reanuda en el pr\u00f3ximo mensaje.'),
	RUNTIME_REQUEST_UNSUPPORTED: t => t('El proveedor pidi\u00f3 algo que este IDE no ofrece (por ejemplo una herramienta din\u00e1mica) y se rechaz\u00f3 de forma segura.'),
	HARNESS_DELEGATION_FAILED: t => t('La tarea delegada fall\u00f3. Revis\u00e1 su resultado antes de lanzar otra.'),
	HARNESS_DELEGATION_INPUT_INVALID: t => t('La delegaci\u00f3n requiere un rol permitido y una instrucci\u00f3n breve, sin campos adicionales.'),
	HARNESS_DELEGATION_ISOLATION_UNSUPPORTED: t => t('Este proveedor no demuestra el aislamiento requerido para delegar. Continu\u00e1 en el agente principal.'),
	HARNESS_DELEGATION_LIMIT_OR_DENIED: t => t('La delegaci\u00f3n fue rechazada o agot\u00f3 el l\u00edmite de dos llamadas por sesi\u00f3n. Continu\u00e1 sin otro agente.'),
	HARNESS_DELEGATION_OBSERVER_FAILED: t => t('Fall\u00f3 el indicador de actividad delegada. Consult\u00e1 el resultado final antes de reintentar.'),
	HARNESS_DELEGATION_PARENT_UNAVAILABLE: t => t('La sesi\u00f3n principal ya no tiene autoridad vigente. Retomala antes de delegar.'),
	HARNESS_ATTACHMENT_BUSY: t => t('Ya hay un adjunto en preparaci\u00f3n. Termin\u00e1 o cancel\u00e1 esa operaci\u00f3n antes de elegir otro archivo.'),
	HARNESS_ATTACHMENT_FORMAT: t => t('Eleg\u00ed un PDF o notebook Jupyter (.ipynb) v\u00e1lido dentro del proyecto; no se ejecuta c\u00f3digo adjunto.'),
	HARNESS_ATTACHMENT_INVALID: t => t('No se pudo verificar el adjunto. Revis\u00e1 que sea un archivo regular del proyecto, no un enlace ni un archivo sensible.'),
	HARNESS_ATTACHMENT_LIMIT: t => t('El adjunto supera el l\u00edmite de tama\u00f1o o cantidad. Eleg\u00ed uno m\u00e1s peque\u00f1o.'),
	HARNESS_BROWSER_CLOSED: t => t('El navegador del agente se cerr\u00f3. Pedile a Lola que vuelva a abrir el sitio.'),
	HARNESS_BROWSER_ELEMENT_GONE: t => t('Ese elemento ya no est\u00e1 en la p\u00e1gina. Lola tiene que volver a leer la p\u00e1gina y elegir de nuevo.'),
	HARNESS_BROWSER_FAILED: t => t('El navegador del agente no pudo completar la acci\u00f3n. Volv\u00e9 a intentarlo; si sigue fallando, cerralo y abrilo de nuevo.'),
	HARNESS_BROWSER_PASSWORD_FIELD: t => t('El agente nunca escribe contrase\u00f1as. Si el sitio pide iniciar sesi\u00f3n, hacelo vos.'),
	HARNESS_BROWSER_PROTOCOL: t => t('El navegador respondi\u00f3 algo inesperado. Cerralo y abrilo de nuevo; si sigue pasando, actualiz\u00e1 Edge o Chrome.'),
	HARNESS_BROWSER_SCRIPT: t => t('La p\u00e1gina no dej\u00f3 leer o usar su contenido. Prob\u00e1 con otra p\u00e1gina o recargala.'),
	HARNESS_BROWSER_TIMEOUT: t => t('El navegador tard\u00f3 demasiado en responder. Revis\u00e1 tu conexi\u00f3n o que el sitio est\u00e9 funcionando, y volv\u00e9 a intentar.'),
	HARNESS_BROWSER_UNAVAILABLE: t => t('No se encontr\u00f3 Microsoft Edge ni Google Chrome instalados. Instal\u00e1 uno de los dos para que Lola pueda navegar.'),
	HARNESS_DOCUMENT_CANCELLED: t => t('La lectura del documento fue cancelada y su texto no se agreg\u00f3 al chat. Seleccionalo nuevamente si quer\u00e9s reintentar.'),
	HARNESS_DOCUMENT_INVALID: t => t('El documento no pudo validarse. Verific\u00e1 su formato y eleg\u00ed otro PDF o notebook del proyecto.'),
	HARNESS_DOCUMENT_PARSER_NOT_PACKAGED: t => t('El paquete del IDE no contiene el parser PDF local. Reinstal\u00e1 la extensi\u00f3n desde una versi\u00f3n verificada.'),
	HARNESS_DOCUMENT_NO_TEXT: t => t('No se encontr\u00f3 texto utilizable en el documento. Eleg\u00ed un archivo con texto seleccionable.'),
	HARNESS_DOCUMENT_TEXT_LIMIT: t => t('El texto extra\u00eddo excede el l\u00edmite permitido. Acot\u00e1 el documento antes de adjuntarlo.'),
	HARNESS_DOCUMENT_TIMEOUT: t => t('La extracci\u00f3n excedi\u00f3 el tiempo permitido. Prob\u00e1 con un documento m\u00e1s peque\u00f1o.'),
	HARNESS_DOCUMENT_WORKER_EXIT: t => t('El proceso aislado de lectura termin\u00f3 antes de responder. Revis\u00e1 el estado del IDE antes de reintentar.'),
	HARNESS_DOCUMENT_WORKER_FAILED: t => t('Fall\u00f3 el proceso aislado de lectura. Repar\u00e1 la extensi\u00f3n si faltan archivos del paquete y volv\u00e9 a elegir el adjunto.'),
	HARNESS_NOTEBOOK_INVALID: t => t('El notebook no tiene un formato Jupyter v4 v\u00e1lido o supera el l\u00edmite de celdas. Revis\u00e1 su estructura.'),
	HARNESS_PDF_INVALID: t => t('El archivo no es un PDF v\u00e1lido o no pudo leerse. Eleg\u00ed un PDF local sin errores.'),
	HARNESS_PDF_PAGE_LIMIT: t => t('El PDF supera el l\u00edmite de 20 p\u00e1ginas. Dividilo o seleccion\u00e1 las p\u00e1ginas necesarias.'),
	HARNESS_IMAGE_DIMENSIONS: t => t('Eleg\u00ed una imagen de hasta 8192 p\u00edxeles por lado y 20 megap\u00edxeles.'),
	HARNESS_IMAGE_INVALID: t => t('Eleg\u00ed un PNG o JPEG v\u00e1lido y confirm\u00e1 nuevamente su env\u00edo.'),
	HARNESS_IMAGE_LIMIT: t => t('Adjunt\u00e1 una imagen de hasta 4 MiB por turno.'),
	HARNESS_IMAGE_PATH_DENIED: t => t('Eleg\u00ed una imagen regular dentro del proyecto y fuera de carpetas sensibles.'),
	HARNESS_UPLOAD_LIMIT: t => t('Adjunt\u00e1 hasta 5 archivos por mensaje, de hasta 10 MB cada uno y 20 MB en total. Para algo m\u00e1s grande, copialo al proyecto y mencion\u00e1 su ruta con @.'),
	HARNESS_UPLOAD_INVALID: t => t('No se pudo leer el archivo adjunto. Volv\u00e9 a pegarlo o arrastrarlo; si es un acceso directo o una carpeta, eleg\u00ed el archivo en s\u00ed.'),
	HARNESS_UPLOAD_UNTRUSTED: t => t('Para adjuntar archivos, confi\u00e1 en esta carpeta (Administrar confianza del \u00e1rea de trabajo): se guardan dentro del proyecto.'),
	HARNESS_MCP_TIMEOUT: t => t('El servidor MCP no respondi\u00f3 antes del plazo. Revis\u00e1 la conexi\u00f3n y verific\u00e1 cualquier cambio remoto antes de reintentar.'),
	HARNESS_MCP_CANCELLED: t => t('La conexi\u00f3n MCP fue cancelada. Revis\u00e1 su estado antes de repetir una acci\u00f3n.'),
	HARNESS_MCP_CATALOG_INVALID: t => t('El servidor MCP anunci\u00f3 herramientas inv\u00e1lidas. Correg\u00ed el servidor o deshabilitalo con /mcp disable.'),
	HARNESS_EXTENSION_MCP_PROTOCOL: t => t('Una extensi\u00f3n de ArmotuSitio usa una versi\u00f3n de herramientas que este IDE no conoce. Actualiz\u00e1 el IDE o la extensi\u00f3n.'),
	HARNESS_EXTENSION_MCP_COMMAND: t => t('Una extensi\u00f3n de ArmotuSitio declara sus herramientas con un programa no permitido. Solo se aceptan scripts de Node dentro de la extensi\u00f3n; actualiz\u00e1 la extensi\u00f3n.'),
	HARNESS_EXTENSION_MCP_PATH: t => t('Una extensi\u00f3n de ArmotuSitio apunta sus herramientas a un archivo fuera de su carpeta o que no existe. Reinstal\u00e1 o actualiz\u00e1 la extensi\u00f3n.'),
	HARNESS_EXTENSION_MCP_MANIFEST: t => t('La lista de herramientas de una extensi\u00f3n de ArmotuSitio est\u00e1 da\u00f1ada o incompleta. Reinstal\u00e1 o actualiz\u00e1 la extensi\u00f3n.'),
	HARNESS_MCP_CONNECTION_LOST: t => t('Se perdi\u00f3 la conexi\u00f3n MCP. Verific\u00e1 si la operaci\u00f3n se complet\u00f3 antes de repetirla.'),
	HARNESS_MCP_DISCOVERY_FAILED: t => t('No se pudo descubrir el servidor MCP. Revis\u00e1 su comando y autenticaci\u00f3n con /mcp.'),
	HARNESS_MCP_HTTP_URL: t => t('La URL del servidor MCP HTTP debe usar HTTPS o HTTP local (localhost/127.0.0.1/::1), sin credenciales ni fragmentos. Correg\u00ed la direcci\u00f3n configurada con /mcp antes de reconectar.'),
	HARNESS_MCP_HTTP_HEADERS: t => t('El servidor MCP HTTP solo admite el encabezado Authorization con un valor v\u00e1lido y acotado. Revis\u00e1 la configuraci\u00f3n de autenticaci\u00f3n sin copiar ni mostrar el token.'),
	HARNESS_MCP_HTTP_STATUS: t => t('El servidor MCP HTTP devolvi\u00f3 una respuesta de error. Revis\u00e1 su disponibilidad, URL y autenticaci\u00f3n; si la llamada pod\u00eda escribir, verific\u00e1 su resultado antes de repetirla.'),
	HARNESS_MCP_PROTOCOL: t => t('El servidor MCP devolvi\u00f3 un protocolo incompatible. Actualizalo o deshabilitalo.'),
	HARNESS_MCP_SERVER_REQUEST_DENIED: t => t('El servidor MCP pidi\u00f3 una operaci\u00f3n no permitida. Revis\u00e1 el servidor sin ampliar sus permisos.'),
	HARNESS_MCP_STDIO_UNSUPPORTED: t => t('Este puente admite MCP stdio. Eleg\u00ed un servidor compatible o us\u00e1 el transporte disponible en Claude.'),
	HARNESS_MCP_STOP_FAILED: t => t('No se pudo confirmar el cierre del proceso MCP. Revis\u00e1 su PID antes de abrir otra conexi\u00f3n.'),
	HARNESS_PROCESS_DIAGNOSTIC_FAILED: t => t('Fall\u00f3 el diagn\u00f3stico del proceso. Revis\u00e1 los procesos del IDE antes de reanudar.'),
	HARNESS_PROCESS_TERMINATION_FAILED: t => t('El sistema no permiti\u00f3 terminar el proceso. Revis\u00e1 su PID y detenelo antes de reintentar.'),
	HARNESS_NATIVE_SKILL_METADATA_INVALID: t => t('El cat\u00e1logo de skills incluido con el IDE no es v\u00e1lido. Reinstal\u00e1 o repar\u00e1 el IDE desde su distribuci\u00f3n oficial.'),
	HARNESS_NATIVE_SKILL_INVALID: t => t('La skill nativa seleccionada no es v\u00e1lida. Consult\u00e1 /skills y volv\u00e9 a elegirla; si se repite, repar\u00e1 el IDE.'),
	HARNESS_MCP_FAILED: t => t('No se pudo consultar ArmotuSitio. Revis\u00e1 la conexi\u00f3n MCP y la clave del agente en este workspace.'),
	HARNESS_MCP_INPUT_INVALID: t => t('El pedido a ArmotuSitio tiene argumentos inv\u00e1lidos. Pedile al agente que revise los campos de la herramienta.'),
	HARNESS_MCP_TOOL_DENIED: t => t('La herramienta de ArmotuSitio no est\u00e1 habilitada para esta ejecuci\u00f3n. Revis\u00e1 la conexi\u00f3n, el modo de permisos y el alcance del agente.'),
	HARNESS_MCP_WRITE_DENIED: t => t('El cambio en ArmotuSitio no fue autorizado. La operaci\u00f3n qued\u00f3 sin ejecutar.'),
	HARNESS_FENCE_HELD_RECONCILIATION_REQUIRED: t => t('Otra ejecuci\u00f3n tiene el lock del proyecto o qued\u00f3 colgada. Si no hay nada corriendo, us\u00e1 {0} y reintent\u00e1.', RECONCILE_FENCE),
	HARNESS_ALREADY_RUNNING: t => t('Hay otra tarea de IA en curso. Esper\u00e1 a que termine o cancelala.'),
	HARNESS_PROVIDER_CAPACITY_REACHED: t => t('Hay otra tarea de IA en curso. Esper\u00e1 a que termine o cancelala.'),
	HARNESS_BUSY: t => t('Hay otra tarea de IA en curso. Esper\u00e1 a que termine o cancelala.'),
	HARNESS_UNTRUSTED_WORKSPACE: t => t('Marc\u00e1 el workspace como confiable para continuar.'),
	HARNESS_UNTRUSTED_OR_CANCELLED: t => t('Marc\u00e1 el workspace como confiable y volv\u00e9 a intentarlo.'),
	HARNESS_CANCELLED_BEFORE_START: t => t('La ejecuci\u00f3n se cancel\u00f3 antes de iniciar; no se modific\u00f3 ning\u00fan archivo.'),
	HARNESS_CHAT_VERIFICATION_CHANGED: t => t('La configuraci\u00f3n del proyecto cambi\u00f3 despu\u00e9s de revisar el plan. Pedile a la IA que lo confirme de nuevo.'),
	HARNESS_PROJECT_SKILL_CHANGED: t => t('La configuraci\u00f3n del proyecto cambi\u00f3 despu\u00e9s de revisar el plan. Pedile a la IA que lo confirme de nuevo.'),
	HARNESS_PROJECT_GUIDANCE_CHANGED: t => t('La configuraci\u00f3n del proyecto cambi\u00f3 despu\u00e9s de revisar el plan. Pedile a la IA que lo confirme de nuevo.'),
	HARNESS_PROJECT_SKILL_SELECTION_INVALID: t => t('El plan nombra una skill que el proyecto ya no tiene. Pedile a la IA que actualice el plan.'),
	HARNESS_PROJECT_SKILLS_TOO_MANY: t => t('El plan usa demasiadas skills a la vez. Pedile a la IA que elija las imprescindibles.'),
	HARNESS_CHAT_MESSAGE_TOO_LARGE: t => t('Tu mensaje no entra junto con el contexto del proyecto. Sub\u00ed \u00abatsHarness.promptBudgetKiB\u00bb o guard\u00e1 el detalle en un archivo del proyecto y mencion\u00e1 su ruta.'),
	HARNESS_CHAT_CONTEXT_TOO_LARGE: t => t('Tu mensaje no entra junto con el contexto del proyecto. Sub\u00ed \u00abatsHarness.promptBudgetKiB\u00bb o guard\u00e1 el detalle en un archivo del proyecto y mencion\u00e1 su ruta.'),
	HARNESS_CHAT_QUEUE_FULL: t => t('Ya hay 5 mensajes en cola. Esper\u00e1 a que avance la tarea o quit\u00e1 alguno.'),
	HARNESS_CHAT_MESSAGE_INVALID: t => t('Escrib\u00ed un mensaje de hasta 10.000 caracteres.'),
	HARNESS_FORK_UNAVAILABLE: t => t('Bifurcar necesita el transporte nativo (atsHarness.agentTransport en native o auto) y que no haya una tarea en curso.'),
	HARNESS_CHAT_SUSPENDED_MISSING: t => t('Ese pedido en pausa ya no est\u00e1 (otra ventana lo retom\u00f3 o lo descart\u00f3). Escribilo de nuevo si todav\u00eda lo necesit\u00e1s.'),
	HARNESS_CHAT_RUN_NOT_CONTINUABLE: t => t('Esa ejecuci\u00f3n ya no se puede continuar (hay una m\u00e1s nueva, el plan cambi\u00f3 o escribiste despu\u00e9s). Aprob\u00e1 el plan actual para ejecutarlo.'),
	HARNESS_CHAT_PLAN_CHANGED: t => t('El plan cambi\u00f3 mientras lo aprobabas. Revis\u00e1 la versi\u00f3n m\u00e1s nueva y aprobala.'),
	HARNESS_CHAT_PLAN_NOT_APPROVABLE: t => t('Este plan no se puede aprobar ahora; el motivo aparece debajo del bot\u00f3n.'),
	HARNESS_CHAT_MESSAGE_UNKNOWN: t => t('Ese mensaje ya no est\u00e1 en esta conversaci\u00f3n (otra ventana la cambi\u00f3 o se resumi\u00f3). Volv\u00e9 a abrir el chat y eleg\u00ed el mensaje de nuevo.'),
	HARNESS_DICTATION_UNSUPPORTED: t => t('El dictado por voz usa el de Windows y en este sistema no est\u00e1 disponible. Escrib\u00ed el mensaje o us\u00e1 el dictado de tu sistema.'),
	HARNESS_CHAT_STATE_BUSY: t => t('Otra ventana est\u00e1 guardando esta conversaci\u00f3n. Reintent\u00e1 en unos segundos.'),
	HARNESS_CHAT_CONTEXT_UNAVAILABLE: t => t('No se pudo leer el estado del proyecto. Reintent\u00e1 en unos segundos.'),
	HARNESS_CHAT_UNAVAILABLE: t => t('El Harness nativo est\u00e1 desactivado o no carg\u00f3. Revis\u00e1 \u00abatsHarness.enabled\u00bb y recarg\u00e1 la ventana.'),
	HARNESS_HYBRID_WRITER_UNAVAILABLE: t => t('Este proyecto tiene su propio Harness. Activ\u00e1 \u00abatsHarness.coordinatedProjectWriters\u00bb (Usuario) y us\u00e1 un motor con lease de escritura.'),
	HARNESS_HYBRID_WRITER_UNSUPPORTED: t => t('El Harness de este proyecto no declara la capacidad \u00abwriter-lease\u00bb; actualizalo para que el IDE pueda escribir.'),
	HARNESS_HYBRID_WRITER_PROJECT_BUSY: t => t('El Harness del proyecto est\u00e1 ejecutando otra tarea. Esper\u00e1 a que termine y reintent\u00e1.'),
	HARNESS_HYBRID_WRITER_CONSENT_REQUIRED: t => t('Aprob\u00e1 el plan para dar consentimiento al motor del proyecto y reintent\u00e1.'),
	HARNESS_HYBRID_WRITER_FAILED: t => t('El Harness del proyecto rechaz\u00f3 la operaci\u00f3n de escritura coordinada; su respuesta est\u00e1 abajo. Si habla del lease, mir\u00e1 su estado con /lease y liberalo con /lease liberar.'),
	HARNESS_HYBRID_WRITER_TIMEOUT: t => t('El Harness del proyecto no respondi\u00f3 a tiempo. Revis\u00e1 que su entrada no est\u00e9 esperando una respuesta en una terminal y reintent\u00e1.'),
	HARNESS_HYBRID_WRITER_PROCESS: t => t('No se pudo iniciar el Harness del proyecto. Revis\u00e1 que Node.js funcione y que su entrada exista.'),
	HARNESS_HYBRID_WRITER_LEASE_LOST: t => t('El lease de escritura venci\u00f3 o el Harness del proyecto lo retir\u00f3 antes de que termine la ejecuci\u00f3n. Los cambios quedaron hechos y revisados; verific\u00e1 que el motor no haya corrido nada mientras tanto.'),
	HARNESS_AGENT_ISOLATION_INSUFFICIENT: t => t('Tu configuraci\u00f3n exige m\u00e1s aislamiento del que ofrece este proveedor. Eleg\u00ed el otro o ajust\u00e1 \u00abatsHarness.writerIsolation\u00bb.'),
	HARNESS_PROMPT_BUDGET_INVALID: t => t('Revis\u00e1 \u00abatsHarness.promptBudgetKiB\u00bb: debe ser un n\u00famero entero entre 13 y 256.'),
	HARNESS_AGENT_TURNS_INVALID: t => t('Revis\u00e1 \u00abatsHarness.implementerMaxTurns\u00bb: debe estar entre 10 y 150.'),
	HARNESS_PROVIDER_MODEL_INVALID: t => t('Revis\u00e1 el modelo elegido en \u00abatsHarness.codexModel\u00bb o \u00abatsHarness.claudeModel\u00bb.'),
	HARNESS_PROVIDER_EFFORT_INVALID: t => t('Revis\u00e1 el nivel de razonamiento elegido para el proveedor.'),
	HARNESS_PROVIDER_UNSUPPORTED: t => t('Eleg\u00ed Codex, Claude Code o Codex + Claude.'),
	HARNESS_REVIEWER_UNAVAILABLE: t => t('Claude Code no est\u00e1 instalado, no es compatible o no tiene la sesi\u00f3n iniciada. Us\u00e1 \u00abArmoTuSitio: Diagnosticar Codex y Claude locales\u00bb para ver qu\u00e9 falta.'),
	HARNESS_REVIEWER_QUOTA: t => t('Claude Code agot\u00f3 su cuota o est\u00e1 en espera por un l\u00edmite de uso. Reintent\u00e1 la revisi\u00f3n cuando se libere.'),
	HARNESS_CHAT_REVIEW_NOT_RETRYABLE: t => t('No hay una revisi\u00f3n pendiente para el plan actual.'),
	HARNESS_NO_PROVIDER_AVAILABLE: t => t('Ning\u00fan proveedor est\u00e1 listo. Us\u00e1 \u00abArmoTuSitio: Diagnosticar Codex y Claude locales\u00bb para ver qu\u00e9 falta.'),
	HARNESS_EXEC_SURFACES_INVALID: t => t('El registro de scripts aprobados del proyecto est\u00e1 da\u00f1ado. Borr\u00e1 exec-surfaces.json en el almacenamiento del Harness; la pr\u00f3xima corrida lo vuelve a crear.'),
	HARNESS_EXEC_SURFACE_CHANGED: t => t('Cambi\u00f3 lo que ejecuta una verificaci\u00f3n (scripts, archivos de tareas o configuraci\u00f3n) y no se aprob\u00f3. Revis\u00e1 esos archivos y volv\u00e9 a ejecutar.'),
	HARNESS_COMMAND_SANDBOX_UNAVAILABLE: t => t('El aislamiento de comandos es obligatorio (atsHarness.commandSandbox: required) y este equipo no tiene un motor disponible: bubblewrap en Linux, sandbox-exec en macOS o la CLI de Codex en Windows. Instalalo o cambi\u00e1 la opci\u00f3n a auto.'),
	HARNESS_COMMAND_SANDBOX_INVALID: t => t('El valor de atsHarness.commandSandbox no es v\u00e1lido. Us\u00e1 off, auto o required.'),
	HARNESS_CACHE_SECRET_UNAVAILABLE: t => t('No se pudo leer ni crear la clave que firma la cach\u00e9 de verificaciones en el almac\u00e9n de secretos del IDE. Revis\u00e1 el llavero del sistema y volv\u00e9 a intentar.'),
	HARNESS_CACHE_SECRET_INVALID: t => t('La clave que firma la cach\u00e9 de verificaciones es demasiado corta.'),
	HARNESS_EXECUTABLE_UNAVAILABLE: t => t('No se encontr\u00f3 el programa necesario en el PATH. Instalalo o us\u00e1 \u00abArmoTuSitio: Diagnosticar Codex y Claude locales\u00bb.'),
	HARNESS_NODE_EXECUTABLE_UNAVAILABLE: t => t('No se encontr\u00f3 un Node.js utilizable. Us\u00e1 \u00abArmotuSitio: Seleccionar Node.js\u00bb para guardar su ruta en tu configuraci\u00f3n de usuario y reintent\u00e1.'),
	HARNESS_FILE_OPERATION_FAILED: t => t('No se pudo borrar o mover el archivo. Revis\u00e1 que no est\u00e9 abierto en otro programa y que tengas permisos sobre la carpeta.'),
	HARNESS_COMMAND_ARGUMENT_UNSAFE: t => t('En Windows este programa arranca a trav\u00e9s de cmd.exe, y un argumento tiene comillas o alguno de % ! & | < > ^, que cmd interpretar\u00eda. Pasalo sin esos caracteres.'),
	HARNESS_COMMAND_FAILED: t => t('No se pudo preparar el comando. Revis\u00e1 el error del sistema en los detalles; esto no significa que falte la herramienta.'),
	HARNESS_CHAT_TURN_INVALID: t => t('Escrib\u00ed un mensaje nuevo para que la IA responda.'),
	HARNESS_CHECKPOINT_APPROVAL_REQUIRED: t => t('Esta acci\u00f3n necesita tu confirmaci\u00f3n. Volv\u00e9 a ejecutarla y aprobala.'),
	HARNESS_CHECKPOINT_ROLLBACK_INCOMPLETE: t => t('La reversi\u00f3n qued\u00f3 incompleta. Revis\u00e1 git status antes de seguir y us\u00e1 {0}.', DIAGNOSE),
	HARNESS_WORKFLOW_AUTH_REVOKED: t => t('Se revoc\u00f3 la confianza o el consentimiento durante el workflow. Volv\u00e9 a aprobarlo para continuar.'),
	HARNESS_WORKFLOW_CALL_BUDGET_EXCEEDED: t => t('El workflow us\u00f3 todas las llamadas a la IA que ten\u00eda permitidas. Revis\u00e1 el resultado y crea uno nuevo si falta trabajo.'),
	HARNESS_WORKFLOW_FOREIGN_PROJECT_STATE: t => t('El estado guardado pertenece a otro proyecto. Abr\u00ed el proyecto correcto o us\u00e1 {0}.', DIAGNOSE),
	HARNESS_GATE_CAPACITY_INVALID: t => t('La configuraci\u00f3n de verificaciones en paralelo no es v\u00e1lida. Us\u00e1 \u00abArmoTuSitio: Configurar Harness nativo del proyecto\u00bb para regenerarla.'),
	HARNESS_CHANNEL_PATH_TOO_LONG: t => t('La carpeta temporal del sistema tiene una ruta demasiado larga para el canal local del Harness. Defin\u00ed una carpeta temporal m\u00e1s corta (variable TMPDIR) y reintent\u00e1.'),
	HARNESS_PROFILE_LIMIT: t => t('Alcanzaste el m\u00e1ximo de perfiles de IA. Elimin\u00e1 uno que no uses y reintent\u00e1.'),
	HARNESS_PROFILE_ALIAS_INVALID: t => t('El alias del perfil debe tener entre 1 y 40 caracteres, sin caracteres de control.'),
	HARNESS_PROFILE_ALIAS_TAKEN: t => t('Ya existe un perfil de ese proveedor con ese alias. Eleg\u00ed otro nombre.'),
	HARNESS_PROFILE_NOT_FOUND: t => t('El perfil ya no existe. Actualiz\u00e1 la lista de cuentas y volv\u00e9 a elegir.'),
	HARNESS_PROFILES_UNSAFE: t => t('El archivo de perfiles est\u00e1 da\u00f1ado o es de una versi\u00f3n m\u00e1s nueva. No se modific\u00f3; revis\u00e1lo o us\u00e1 {0}.', DIAGNOSE),
	HARNESS_MCP_SERVER_INVALID: t => t('El servidor MCP no es v\u00e1lido: us\u00e1 un nombre en min\u00fasculas (letras, n\u00fameros y guiones), una URL https (o http en localhost) o un comando, y sin credenciales dentro de la URL.'),
	HARNESS_MCP_SERVER_EXISTS: t => t('Ya hay un servidor MCP con ese nombre. Quitalo primero con /mcp remove.'),
	HARNESS_MCP_SERVER_LIMIT: t => t('Alcanzaste el m\u00e1ximo de servidores MCP. Quit\u00e1 uno que no uses y reintent\u00e1.'),
	HARNESS_MCP_SERVERS_UNSAFE: t => t('El archivo de servidores MCP est\u00e1 da\u00f1ado o es de una versi\u00f3n m\u00e1s nueva. No se modific\u00f3; revis\u00e1lo o us\u00e1 {0}.', DIAGNOSE),
	HARNESS_MCP_OAUTH_UNSUPPORTED: t => t('El servidor no admite el inicio de sesi\u00f3n que usa el IDE (OAuth con PKCE y registro din\u00e1mico sobre https). Pedile al proveedor un token y us\u00e1 --token.'),
	HARNESS_MCP_OAUTH_FAILED: t => t('No se pudo completar el inicio de sesi\u00f3n del servidor MCP. Reintent\u00e1 /mcp add con --oauth.'),
	HARNESS_MCP_OAUTH_TIMEOUT: t => t('No volviste del navegador a tiempo. Reintent\u00e1 /mcp add con --oauth.'),
	HARNESS_TIMEOUT: t => t('La operaci\u00f3n super\u00f3 su tiempo m\u00e1ximo. Reintent\u00e1 o acot\u00e1 el pedido.'),
	HARNESS_OPERATION_FAILED: t => t('Ocurri\u00f3 un error inesperado. La conversaci\u00f3n se conserva; pod\u00e9s reintentar. El detalle t\u00e9cnico qued\u00f3 en {0}; si se repite, us\u00e1 {1}.', ERROR_LOG, DIAGNOSE)
};

/** Families, checked in order; the first prefix that matches decides. */
const FAMILIES: Array<[RegExp, Hint]> = [
	[/^HARNESS_PROVIDER_.*(BUDGET|QUOTA|RATE_LIMITED)/, t => t('Se alcanz\u00f3 un l\u00edmite local de uso del proveedor. Revis\u00e1 \u00abArmoTuSitio: Consultar cupo local de llamadas de IA\u00bb o eleg\u00ed el otro proveedor.')],
	[/^HARNESS_FENCE_RECOVERY_/, t => t('Hay trabajo interrumpido pendiente de revisar antes de liberar el lock. Us\u00e1 \u00abArmoTuSitio: Reconciliar workflows interrumpidos\u00bb y despu\u00e9s {0}.', RECONCILE_FENCE)],
	[/^HARNESS_(FENCE|LOCK|LOCKED)_/, t => t('El lock del proyecto no est\u00e1 en un estado seguro. Si no hay nada corriendo, us\u00e1 {0}.', RECONCILE_FENCE)],
	[/^HARNESS_WORKFLOW_.*RECONCILIATION|^HARNESS_(RECONCILIATION_REQUIRED|RECONCILE)|^HARNESS_WORKFLOW_(PENDING_JOURNAL|ACTIVE_LOCK|ALREADY_RUNNING)/, t => t('Hay un workflow interrumpido. Us\u00e1 \u00abArmoTuSitio: Reconciliar workflows interrumpidos\u00bb y reintent\u00e1.')],
	[/^HARNESS_(WORKFLOW|CHECKPOINT|WORKTREE|INTEGRATION)_.*(DIRTY|HEAD|REPOSITORY|NOT_REPOSITORY_ROOT|GIT)/, t => t('El repositorio no est\u00e1 en el estado esperado (cambios sin guardar, otra rama o git no disponible). Revis\u00e1 git status y reintent\u00e1.')],
	[/^HARNESS_(HANDSHAKE|PROJECT_STATUS|PROJECT_GATE|CAPABILIT|HYBRID|CONTRACT|PROJECT_AUTHORITY)/, t => t('El Harness propio del proyecto no respondi\u00f3 como el IDE espera. Revis\u00e1 que est\u00e9 actualizado y us\u00e1 \u00abArmoTuSitio: Consultar estado del Harness externo\u00bb.')],
	[/^HARNESS_(CONFIG|GATE_CATALOG|PLAN_SCHEMA|INVALID_|DUPLICATE_GATE|CYCLE|DEPENDENCY|PATH_|PROJECT_(FILE|GUIDE|SKILL))/, t => t('La configuraci\u00f3n del Harness del proyecto no es v\u00e1lida. Us\u00e1 \u00abArmoTuSitio: Configurar Harness nativo del proyecto\u00bb para regenerarla.')],
	[/^HARNESS_(SCOPE|SENSITIVE)_/, t => t('No se pudo verificar qu\u00e9 archivos cambi\u00f3 la consulta. Revis\u00e1 que git funcione en el proyecto y reintent\u00e1.')],
	[/^HARNESS_(CHECKPOINT|WORKTREE)_.*(IDENTITY|ID_INVALID|WORKTREE_INVALID)/, t => t('El worktree o checkpoint del Harness no coincide con lo registrado. Us\u00e1 \u00abArmoTuSitio: Retirar Git worktree limpio del Harness\u00bb o {0}.', DIAGNOSE)],
	[/^HARNESS_.*(ROOT_CHANGED|PATH_CHANGED|_CHANGED)$/, t => t('El proyecto o su configuraci\u00f3n cambi\u00f3 mientras se preparaba la operaci\u00f3n. Reintent\u00e1.')],
	[/^HARNESS_.*(UNSAFE|STORAGE|STATE_INVALID|STATE_TOO_LARGE|TOO_LARGE|INVALID_STATE|INCOMPATIBLE_SCHEMA)/, t => t('El estado guardado del Harness est\u00e1 da\u00f1ado o es demasiado grande. Us\u00e1 {0} para ver cu\u00e1l y c\u00f3mo recuperarlo.', DIAGNOSE)],
	[/^HARNESS_(OTLP)_/, t => t('No se pudo exportar la traza. Revis\u00e1 \u00abatsHarness.otlpEndpoint\u00bb y que el colector responda.')],
	[/^HARNESS_(EVIDENCE|SUPPORT)/, t => t('No se pudo generar la evidencia o el informe de soporte. Reintent\u00e1 desde \u00abArmoTuSitio: Diagn\u00f3sticos y evidencias del Harness nativo\u00bb.')],
	[/^HARNESS_(AGENT|HANDOFF|DAG|READ_ONLY|IMPLEMENTER|ADAPTIVE)_/, t => t('El pedido al agente no pas\u00f3 la validaci\u00f3n del IDE. Ped\u00ed a la IA que regenere el plan y reintent\u00e1.')],
	[/^HARNESS_(OS_SANDBOX)_/, t => t('El aislamiento del sistema operativo no est\u00e1 disponible en esta m\u00e1quina. Ajust\u00e1 \u00abatsHarness.writerIsolation\u00bb o eleg\u00ed el otro proveedor.')],
	[/^HARNESS_(RESUME|RETRY|STOP_PENDING|ATTEMPT|APPROVAL_EXPIRED|NOT_OWNED|TASK|CREATE|PROGRESS|PREFLIGHT|PLAN_CHANGED|REQUEST|ANSWERS|ARGUMENTS|SOURCE|TOOL|WORKSPACE|UNSUPPORTED|OUTPUT_LIMIT|METRICS|PROVIDER|ROOT|STATE)/, t => t('La tarea no se pudo ejecutar como estaba preparada. Volv\u00e9 a abrirla o creala de nuevo; si se repite, us\u00e1 {0}.', DIAGNOSE)]
];

/** What the user can do about a known failure; an unknown code falls back to the generic retry hint. */
export function recoveryHint(t: Translate, code: string): string {
	const exact = EXACT[code];
	if (exact) { return exact(t); }
	const family = FAMILIES.find(([pattern]) => pattern.test(code));
	return (family?.[1] ?? EXACT.HARNESS_OPERATION_FAILED)(t);
}

/** True when a code has its own hint instead of the generic fallback. */
export function hasRecoveryHint(code: string): boolean {
	return code !== 'HARNESS_OPERATION_FAILED' && (Object.hasOwn(EXACT, code) || FAMILIES.some(([pattern]) => pattern.test(code)));
}

/** A button that fixes a failure: its label and the command it runs (L6). Only codes with a fix that needs no reading. */
export interface RecoveryAction { label: string; command: string }
const ACTIONS: ReadonlyArray<[RegExp, (t: Translate) => RecoveryAction]> = [
	[/^HARNESS_(UNTRUSTED_WORKSPACE|UNTRUSTED_OR_CANCELLED|UPLOAD_UNTRUSTED)$/, t => ({ label: t('Confiar en este proyecto'), command: 'workbench.trust.manage' })],
	[/^HARNESS_(NODE_EXECUTABLE_UNAVAILABLE)$/, t => ({ label: t('Elegir Node.js'), command: 'atsHarness.selectNodeRuntime' })],
	[/^HARNESS_(EXECUTABLE_UNAVAILABLE|SYSTEM_NOT_FOUND|SYSTEM_NETWORK|COMMAND_SANDBOX_UNAVAILABLE)$/, t => ({ label: t('Revisar mi entorno'), command: 'atsHarness.machineDoctor' })],
	[/^HARNESS_SYSTEM_DISK_FULL$/, t => ({ label: t('Liberar espacio con Lola'), command: 'atsHarness.cleanup' })],
	[/^HARNESS_(PROVIDER_CAPACITY_REACHED|REVIEWER_QUOTA|REVIEWER_UNAVAILABLE|NO_PROVIDER_AVAILABLE|PROVIDER_UNSUPPORTED)$/, t => ({ label: t('Elegir el proveedor'), command: 'atsHarness.selectProvider' })],
	[/^HARNESS_(MCP_TOOL_DENIED|MCP_WRITE_DENIED|DELEGATION_DENIED|MCP_SERVER_REQUEST_DENIED)$/, t => ({ label: t('Ver mis permisos'), command: 'atsHarness.managePermissions' })],
	[/^HARNESS_DECISIONS_(INVALID|MISSING)$/, t => ({ label: t('Ver las decisiones'), command: 'atsHarness.decisions' })]
];

/** The fix button of a code, when there is one. */
export function recoveryAction(t: Translate, code: string): RecoveryAction | undefined {
	return ACTIONS.find(([pattern]) => pattern.test(code))?.[1](t);
}
