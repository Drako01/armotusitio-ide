# Harness de ArmotuSitio IDE

La barra de estado abre el inicio de ArmotuSitio IDE con un clic.


## Ejecución nativa de agentes IA (experimental, opt-in)

La paleta agrega **ArmoTuSitio: Ejecutar agente IA con autorización**
(`atsHarness.nativeAgentExecute`). Se mantiene la prioridad del Harness del proyecto:
el comando solo está habilitado para carpetas sin `.harness/` ni `harness/`.
No modifica ninguna configuración de proveedor, no crea PRs, no hace push ni despliega.

1. Instalá e iniciá sesión en Codex CLI o Claude Code CLI en la misma máquina donde corre el IDE.
2. Abrí una carpeta de trabajo confiable, seleccioná el proveedor y el rol.
3. Revisá el JSON que muestra el ejecutable, argumentos, permisos e instrucción.
4. Confirmá **Ejecutar agente**. La ejecución tiene límite de 30 minutos, salida acotada,
   cancelación manual desde **Cancelar tarea nativa** y resultado visible en un documento JSON.
   Las últimas 100 ejecuciones se resumen localmente en **ArmoTuSitio: Métricas locales de agentes IA**:
   porcentaje de éxito, duración promedio y p95, sin prompts, rutas de proyecto ni salidas.
5. Revisá los cambios con `git diff` y corré las verificaciones del proyecto antes de incorporarlos.
   El sistema no comitea ni integra cambios automáticamente.

Codex: `exec --sandbox read-only` para planner/reviewer y `workspace-write` para implementer.
Claude: `--permission-mode plan` para planner/reviewer y `dontAsk` para implementer.
`dontAsk` no equivale a un sandbox de filesystem: depende de las reglas de permisos del
proveedor y deniega herramientas no autorizadas. La ejecución nativa **no garantiza**
aislamiento de red, secretos, filesystem o procesos externos; para código no confiable usá
un contenedor/VM aislado. Nunca concedas permisos de bypass.

Ahora también existe **ArmoTuSitio: Ejecutar workflow multiagente nativo** con opción\nde revisión cruzada entre Codex y Claude (requiere ambos proveedores configurados) y handoffs
ejecutables (plan → implementación → revisión), aprobación explícita, bloqueo de ejecución,
historial persistente y recuperación conservadora desde **Reconciliar workflows interrumpidos**.
El reviewer debe terminar con una única línea `HARNESS_REVIEW: PASS` para aprobar;\nuna respuesta ambigua o truncada falla cerrado. Si detecta defectos, el Harness puede\nhacer **un solo ciclo correctivo** (implementador + nueva revisión) previamente autorizado;\nno hay reintentos ilimitados.
Si el proyecto configura `.ats-harness.json`, el workflow ejecuta los gates después de la revisión;
sin esos gates, el estado de verificación es `not-configured` y no equivale a un resultado verificado.

**El modo recomendado crea un Git worktree aislado automáticamente** después de solicitar autorización.
No modifica el checkout principal y conserva el worktree al finalizar para revisar el diff. La
alternativa es ejecutar en el workspace actual bajo autorización explícita. El worktree por sí
solo no es un sandbox de sistema operativo; un proceso puede conservar acceso a recursos del
usuario. Los handoffs transportan resúmenes acotados en memoria y no guardan prompts en el
historial. Los roles de solo lectura verifican un fingerprint de Git y de archivos sensibles
antes y después de la ejecución; las diferencias bloquean el avance sin borrar cambios.

La ejecución de Claude con rol implementador usa `dontAsk` con autorización explícita de herramientas
de lectura y edición, y denegación explícita de Bash y herramientas web. Los gates del proyecto
son responsables de comprobar el resultado. Las ejecuciones de Codex conservan sandbox
`workspace-write` o `read-only` según el rol.

Se limita a dos operaciones de proveedor simultáneas por ventana del IDE y a un máximo\nde una hora por workflow, incluyendo la verificación. El diagnóstico de CLI consulta\nversiones sin consumir tokens y sin afirmar que las sesiones estén autenticadas.\nEl runner consume eventos JSONL de Codex y JSON de Claude, conserva solamente el mensaje\nfinal y métricas verificables de tokens, y muestra el costo estimado informado por Claude\ncuando existe. Los costos son estimaciones parciales y no equivalen a facturación real.\nCodex ejecuta con sesiones efímeras y política de aprobación no interactiva; Claude\nrecibe una señal para no persistir el historial de prompts cuando su versión la admite.\n\n**Pendiente para calificación AAA:** sandbox OS/red, integración transaccional automática,
correcciones autónomas del feedback, contabilidad verificable de tokens/costos y benchmarks
reales con proveedores autenticados.

El Harness especializado de cada proyecto conserva sus capacidades anteriores.

### Validación local

Desde la raíz de este repositorio:

```bash
node scripts/ats-harness-check.mts
cd extensions/armotusitio-ide
npm test
npm run check
```

El check focalizado no llama a proveedores de IA.
El test de integración real de Codex/Claude requiere CLI, autenticación y aprobación del usuario;
no se simulan credenciales ni se ejecutan agentes en las pruebas automatizadas.

## Ejecutar una tarea con el Harness

1. Abrí **ArmotuSitio: Inicio** desde la paleta de comandos.
2. Elegí el proyecto. En RedEvent, elegí la IA o conservá **Configuración del proyecto**.
   ArmotuSitio usa **Verificaciones del proyecto**, con el host nativo `project`.
3. Describí el cambio y cómo verificarlo. Elegí **Preparar tarea**.
4. El Harness revisa requisitos y verificaciones. Respondé sus preguntas si las hay.
5. Revisá el plan. **Editar tarea** permite corregir la descripción antes de empezar.
6. Elegí **Ejecutar con Harness** para crear y ejecutar la tarea nativa.
7. Seguí el gate activo, los dominios y los intentos. Abrí **Ver detalles** o la evidencia de cada verificación.

La selección de IA de este formulario se aplica al proceso de la tarea; no edita `.harness/.env`.
Si hay un comando de agente personalizado, se usa **Configuración del proyecto** para respetarlo.
La preparación no crea ni ejecuta la tarea hasta que confirmás el plan.
El Harness conserva la autoridad sobre agentes, dependencias, verificaciones, bloqueos y recuperación.

**Detener tarea** confirma proyecto, tarea e intento antes de actuar.
RedEvent permite detener procesos propios; ArmotuSitio ofrece cancelación nativa cooperativa también al observar tareas.
Los cambios realizados se conservan. **Reanudar tarea** y **Reintentar tarea** requieren una acción explícita.
Al volver a abrir el IDE, se consulta el estado nativo; no se reanudan tareas automáticamente.
Cerrar el panel no cancela la ejecución.

Se conservan hasta 40 referencias terminales por workspace; las referencias activas no se eliminan por ese límite.
El historial no copia las fuentes de las tareas.
El propio Harness conserva sus registros y fuentes de acuerdo con la política del proyecto.
Los borradores usan SecretStorage por workspace y las plantillas locales se guardan solo al solicitarlas.
Los textos de borradores, respuestas y comandos privados quedan fuera de los resúmenes del historial.

## Herramientas del Harness

Abrí **Herramientas del proyecto y actividad anterior** y elegí una herramienta por su propósito:

- **Tareas:** listado, estado, avance, métricas e importación desde la bandeja de entrada.
- **Calidad y diagnóstico:** entorno, conexión con IA, contratos, verificaciones, pruebas, CI y migraciones.
- **Contexto y agentes:** contexto, inventario, cambios, tokens, lecciones y documentación de agentes.
- **Rendimiento:** telemetría y medición del paralelismo.
- **Mantenimiento:** consulta de caché y diagnóstico de tareas o espacios abandonados.

La descripción explica qué hace cada herramienta. Las herramientas de una tarea piden su identificador.
Las operaciones con efectos piden confirmación y los resultados aparecen en el panel.
Las salidas estructuradas se pueden desplegar por secciones; la salida técnica queda disponible en los detalles.
Las consultas de mantenimiento no eliminan espacios de trabajo ni limpian tareas automáticamente.

La ejecución libre se habilita cuando RedEvent expone `preflight`, `run`, `execute`, `progress`,
`resume`, `retry` y `abort`.
ArmotuSitio requiere `harness:ide` y el contrato `armotusitio-harness-ide` v1 comprobado con `capabilities`.
Su entrada es `node harness/scripts/ide.mjs`; `harness:run -- <comando>` conserva el uso anterior.
Las tareas IDE de ArmotuSitio ejecutan gates del proyecto, sin iniciar agentes de IA.

## Progreso

- Ambos productores usan lecturas compartidas por raíz, con un máximo global de dos subprocesos de consulta.
- Los cambios de archivos invalidan el estado; el respaldo usa unos 2 s con actividad y 15 s en reposo.
- Detecta tareas externas, incluso las iniciadas desde una terminal.
- El porcentaje y la duración provienen del Harness; no se calculan estimaciones de avance.
- Una tarea sin proceso activo aparece como tal, aunque conserve un porcentaje registrado.
- ArmotuSitio: descubre también ejecuciones externas y conserva su resultado por ID.
- La tarea iniciada desde el IDE tiene prioridad sobre registros antiguos sin proceso activo.
- Un error de lectura marca el progreso como desactualizado.
- El ícono **Actualizar estado** consulta manualmente el estado; la tarea muestra la hora de la última lectura correcta.

La consulta requiere un workspace confiable y `atsHarness.enabled` activado.
RedEvent necesita Node disponible en el PATH y los requisitos de su propio Harness.
El monitor no inicia, reintenta ni cancela ejecuciones.

## Experiencia y recuperación

El panel ofrece modo foco, vista compacta, tarea fijada y atención pendiente.
Cada tarea indica si se inició desde este IDE, si es una ejecución externa observada o si es un objetivo preparado sin ejecutar.
**Qué significa cada estado** explica los estados y las medidas; el estado de cada tarea también tiene su explicación.
Los requisitos que bloquean la ejecución se separan de los avisos e indican su corrección manual.
Las acciones deshabilitadas muestran el motivo, por ejemplo modo restringido o una tarea del proyecto en curso.
Los errores ofrecen **Diagnóstico** y **Ver detalles** como siguiente paso.
Los filtros permiten buscar por proyecto, estado, host y fecha.
La paleta **ArmotuSitio: Abrir Tarea del Harness** permite navegar a una ejecución concreta.
Las actualizaciones conservan foco, selección, formularios y secciones abiertas.
Los logs capturados admiten búsqueda y seguimiento voluntario; leer líneas anteriores detiene ese seguimiento.
Los logs nativos se abren desde referencias verificadas dentro de la raíz, con contenido acotado y redactado.

Si cambia el plan o la configuración de ejecución, se exige otra revisión antes de crear la tarea.
Una creación sin resultado confirmado bloquea nuevas preparaciones y permite revisar el listado para reconciliarla.
La cancelación pendiente sigue visible hasta obtener confirmación nativa.
El modo foco conserva los avisos de errores y reduce las notificaciones de éxito de tareas propias.

**Más acciones** permite consultar una tarjeta MCP y exportar un resumen local con selección previa de contenido.
La exportación abre una vista local; no publica ni envía información.
Reutilizar una tarea o plantilla abre otro borrador y requiere preflight y aprobación nuevos.
**Diagnóstico** consulta el contrato y el entorno sin ejecutar la tarea.

La pausa segura, el presupuesto de tokens con unidades verificables y la atribución de cambios requieren soporte nativo.
No se ofrecen controles operativos ni datos inventados para capacidades ausentes.
La ETA de RedEvent se identifica como estimación; ArmotuSitio v1 declara que no la ofrece.

## Elegir IA por proyecto

Usá **ArmotuSitio: Elegir IA del Harness**, el botón de IA del panel o la fila **IA** debajo de cada proyecto.
El inicio del IDE también muestra la selección y permite cambiarla.

- RedEvent: elegí **Codex** o **Claude Code** para guardar `HARNESS_HOST` en `.harness/.env`.
- **Usar configuración del proyecto** conserva el valor actual sin modificarlo.
- Se mantienen las demás variables, credenciales, comentarios y finales de línea del archivo.
- El CLI elegido debe existir en `PATH`; la comprobación no ejecuta un agente ni valida su sesión.
- Los cambios se aplican a futuras ejecuciones. El historial conserva la IA capturada al iniciar cada tarea del IDE.
- Las pruebas del Harness mantienen su aislamiento: no se les inyecta `HARNESS_HOST` desde el IDE.

Requiere un workspace confiable y el archivo `.env` sin cambios pendientes en el editor.
La selección se detiene si encuentra cambios externos o un archivo enlazado.
Si `HARNESS_AGENT_COMMAND` está definido, se muestra **Comando personalizado** y se avisa que tiene prioridad.
Si el IDE heredó `HARNESS_HOST`, esa variable tiene prioridad sobre el archivo.
Se informa sin cambiar el entorno global.

El contrato IDE v1 de ArmotuSitio usa el host `project` para ejecutar verificaciones.
Sus herramientas anteriores de planes de agentes conservan su propia configuración.
Las tareas iniciadas fuera del IDE no reciben una IA estimada en el panel de progreso.

## Historial

Se guardan las últimas 20 tareas terminales de comandos por proyecto.
Los registros activos o desconocidos se conservan para evitar pérdidas al recargar.
Incluye acción, proyecto, fecha de inicio, resultado y fecha de finalización cuando se conoce.
No guarda salida de terminal, argumentos, credenciales ni títulos de tareas externas.
Una ejecución pendiente al reiniciar figura con resultado desconocido.
El historial pertenece al workspace abierto y no se sincroniza entre workspaces distintos.

Usá **ArmotuSitio: Historial del Harness** para abrirlo desde la paleta de comandos.
**Borrar historial** solicita confirmación y conserva las tareas que siguen ejecutándose.
Las tareas nativas externas mantienen su referencia y resultado; observarlas no concede propiedad de sus procesos.

### Repetir tareas

Las entradas finalizadas de `check`, `verify` y `test` incluyen **Repetir tarea**.
Requiere el proyecto original abierto, el comando disponible y un workspace confiable.
Se solicita confirmación y se crea una ejecución nueva con su propio registro.
Una tarea igual activa en el IDE, o esperando confirmación, bloquea otra ejecución del mismo comando y proyecto.
El bloqueo también aplica a esos tres comandos desde el panel de proyectos.
Se libera al cancelar la confirmación o si no se puede iniciar el proceso.
Las entradas con resultado desconocido al reiniciar y los comandos `run`, `dispatch` y `abort` no se repiten.
Este bloqueo controla ejecuciones del IDE; no detecta procesos equivalentes iniciados desde otras terminales.

## Notificaciones

Los comandos del historial anterior avisan al finalizar según `atsHarness.notifications`:

- `errors` (predeterminado): avisa ante fallos o cuando falta el código de salida.
- `always`: también avisa cuando terminan correctamente o se cancelan.
- `never`: desactiva los avisos.

Cada aviso incluye acción, proyecto, duración y **Ver historial**.
Las cancelaciones voluntarias no generan avisos en el modo `errors`.
Podés configurar esta opción por proyecto desde los ajustes de VS Code.
La preferencia vigente al terminar la tarea determina si se muestra el aviso.
No se notifican tareas externas ni entradas recuperadas del historial después de reiniciar.
Desactivar `atsHarness.enabled` también silencia estos avisos.

## Alice, la asistente conversacional

Abrí Alice con su icono de la barra superior, con **ArmoTuSitio: Abrir Alice** desde la paleta, desde la barra de estado o desde Inicio. Si ya está abierta, el icono la enfoca sin abrir otra ni reiniciar la conversación.
Es una conversación real con la IA elegida sobre el proyecto abierto, y todo el flujo ocurre en el mismo panel.

- **Enviar = conversar.** Cada mensaje inicia un turno de solo lectura del CLI local elegido (`codex exec --sandbox read-only` o `claude --permission-mode plan`). La IA puede leer el repositorio, hacer preguntas y proponer un plan, pero nunca modifica archivos al enviar.
- **Plan versionado.** Cuando la IA propone o ajusta un plan, aparece una tarjeta «Plan vN» con pasos, archivos, riesgos, skills y las verificaciones configuradas. Solo la última versión puede aprobarse; las anteriores quedan como reemplazadas. «Pedir cambios» sigue la conversación. Escribir algo nuevo después de un plan suspende su aprobación hasta que la IA lo confirme o lo actualice; si lo confirma sin cambios, conserva su número de versión.
- **Qué recibe la IA.** En los turnos de conversación, el historial reciente de mensajes del usuario, respuestas y ejecuciones (hasta unos 13 KB). En la implementación, solo el plan aprobado y los requisitos escritos por el usuario: las respuestas del modelo y los avisos locales (resultados de `/comandos` y de Work Management) no se reenvían, para que contenido de terceros no pueda dirigir al agente. Las credenciales que se escriban por error se ocultan antes de guardarlas o enviarlas.
- **Aprobar y ejecutar = modificar código.** Ejecuta el agente implementador sobre el plan aprobado, identificado por su digest. Usa el mismo camino protegido que el resto del Harness nativo: Workspace Trust, lock compartido de escritores, cuota y presupuesto del proveedor, métricas y referencias a guías y skills verificadas por digest. Si el agente termina bien y el proyecto tiene `.ats-harness.json`, sus gates corren con el mismo lock y se registran como una tarea más en el historial.
- **Seguimiento en el chat.** Se ven la etapa (preparación, agente, verificaciones), el estado de cada gate, el tiempo transcurrido y la actividad observada, y la ejecución se puede detener en cualquier fase, incluso antes de que arranque el proceso. Con Codex y Claude Code, los mensajes intermedios del agente aparecen como «Respuesta en curso» mientras trabaja (eventos JSONL/stream-json reales del CLI, redactados y no persistidos). Al terminar queda un resumen con el informe del agente y el resultado de las verificaciones, y la conversación continúa con ese contexto. Un plan que ya se ejecutó bien no se puede volver a aplicar; para eso se pide una versión nueva. Si un error tiene solución conocida (lock tomado, cupo agotado, configuración cambiada), el aviso indica qué hacer.
- **Selector de IA.** La cabecera muestra **Codex / Claude Code** con su estado local (autenticado, sin sesión, no instalado o versión incompatible), obtenido con `--version`, `auth status` y la ayuda del CLI, sin enviar prompts. La elección se guarda por proyecto y cambiarla no afecta un turno ya iniciado. Si el proveedor elegido no está instalado, el chat lo avisa antes de gastar un turno y conserva el texto escrito.
- **Versión del modelo y razonamiento.** Junto al proveedor aparecen dos controles independientes: **Modelo** (alias dinámico, como Opus, o versión explícita, como **Opus 5.5**) y **Esfuerzo de razonamiento** (Predeterminado, Bajo, Medio, Alto, Extra alto y, en Claude, Máximo). Elegir Predeterminado no sobrescribe la configuración de los CLI. Las selecciones se almacenan como preferencias personales del IDE por proveedor (`atsHarness.claudeModel`, `atsHarness.claudeEffort`, `atsHarness.codexModel`, `atsHarness.codexEffort`), y se aplican a **nuevas invocaciones**, incluidas las fases de los workflows. Los permisos y modelos disponibles dependen de la cuenta; si el CLI rechaza la combinación, el Harness informa el fallo sin ejecutar comandos de sustitución ni alterar permisos.
- **Estado de ArmotuSitio MCP.** El indicador muestra Conectado, Desconectado, Verificando o Error según un handshake real (`initialize` + `tools/list`) contra el endpoint existente; una clave guardada sola no cuenta como conexión. El detalle muestra servidor, cantidad de herramientas, motivo y hora de la última verificación, sin secretos, con accesos para verificar, habilitar, configurar o cambiar la clave. El MCP es opcional para conversar y ejecutar.
- **Historial por proyecto.** La conversación se guarda en el almacenamiento privado del IDE, con un máximo de 200 mensajes. Un archivo dañado o alterado se archiva y no se usa. «Nueva conversación» pide confirmación. Si el IDE se cierra durante una respuesta o una ejecución, al volver el chat avisa una vez qué quedó interrumpido y cómo verificarlo. Dos ventanas abiertas sobre el mismo proyecto no se pisan el historial: cada una agrega sus mensajes nuevos al guardar.
- **Accesibilidad.** Todo se opera con teclado (el selector de IA es un grupo de radio con flechas; Escape cierra los paneles y devuelve el foco). El lector de pantalla anuncia los cambios de fase y no los contadores de tiempo, y el Markdown del modelo se muestra como texto, sin ejecutar HTML ni enlaces.
- **Proyectos con Harness propio** (`.harness/` o `harness/`): se puede conversar y planificar, pero «Aprobar y ejecutar» queda deshabilitado con el motivo visible, porque el IDE no habilita escritores concurrentes sin coordinación verificable con ese motor. La opción de escritores coordinados, desactivada por defecto, se describe más abajo.

Los mensajes que empiezan con `/` (por ejemplo `/estado` o `/tareas RED`) se resuelven con los comandos locales de abajo y su resultado queda en la conversación.

### Conversaciones largas, escritores coordinados y aislamiento

- **Memoria de conversación.** Cuando el historial supera 160 mensajes, los más antiguos se compactan en una memoria acotada que arma el IDE de forma determinista, **sin pedirle un resumen a la IA**: contiene únicamente lo que escribió el usuario y los planes y ejecuciones registrados. La prosa de la IA no entra, así que un resumen no puede arrastrar instrucciones inyectadas, y la memoria se rotula como datos que nunca autorizan una ejecución. El último plan y sus mensajes posteriores nunca se compactan; las versiones de plan siguen creciendo; un cambio de proyecto o «Nueva conversación» descarta la memoria. Límites: 25 requisitos, 15 registros y 4 KB por turno.
- **Proyectos con Harness propio y escritores coordinados** (`atsHarness.coordinatedProjectWriters`, desactivado, solo a nivel de usuario). Si lo activás, el chat puede modificar un proyecto con `.harness/` **solo mientras el motor del proyecto confirme un lease exclusivo de escritura** del protocolo v2: el motor debe declarar y reportar `writer-lease`, responder `ide-writer-lease` repitiendo el nonce y la época del lock compartido, no tener tareas en curso, y el IDE verifica antes y después que no se creó ninguna tarea y que su entrypoint, manifiesto y catálogo de gates no cambiaron. Ante cualquier duda la escritura se rechaza, y una violación se informa tras la ejecución. Hoy no existe ningún motor externo real que implemente el lease: la integración se probó contra un motor de referencia, y RedEvent necesita adoptar `ide-writer-lease` e `ide-writer-release` antes de usarla.
- **Aislamiento mínimo de escritura** (`atsHarness.writerIsolation`, solo a nivel de usuario). `tool-allowlist` (predeterminado) acepta los permisos de herramientas del proveedor; `provider-sandbox` exige el sandbox del sistema operativo del propio proveedor (hoy solo Codex: medido en Windows 11, las escrituras fuera del proyecto se deniegan, **las lecturas no están confinadas**); `os-kernel` exige un sandbox de kernel aplicado por el IDE, que ningún proveedor ofrece, por lo que bloquea toda escritura. El chat muestra el aislamiento junto a «Aprobar y ejecutar». Claude Code no tiene sandbox del sistema operativo en Windows.
- **Asignación adaptativa** en el workflow multiagente: una opción más al elegir el proveedor, que asigna planificador, implementador y revisor según lo medido localmente (instalado y con sesión, cupo restante, espera por límite, aislamiento exigido), prefiere un revisor independiente y lo rotula cuando no lo hay, y puede sumar hasta dos analistas de solo lectura de un catálogo fijo (arquitectura, pruebas, seguridad). Muestra cada asignación con su motivo antes de pedir la autorización de siempre.
- **Exportación OTLP opcional** (`atsHarness.otlpEndpoint`, comando «Exportar trazas del Harness por OTLP»). Solo https, o http hacia esta máquina; sin credenciales ni redirecciones; confirmación que nombra el destino y la cantidad de spans. Salen estructura y contadores, nunca prompts, salida de la IA, rutas ni credenciales.
- **Recuperación.** «Reconciliar workflows interrumpidos» indica qué workflows tuvieron un escritor iniciado: no se reinician, y su worktree debe revisarse antes de integrarlo o descartarlo.

### Cambios de la r5: el Harness como compañero

La r5 reemplaza la mayoría de los bloqueos por caminos guiados, sin dejar de mostrar los límites. Cambios de comportamiento:

- **El agente corre comandos.** Los escritores reciben el servidor de herramientas del IDE (`ats-runner`): builds, tests y linters de cada ecosistema detectado (Go, Node, Python, Rust, .NET, PHP), con un piso fijo (sin `git` que modifique, publicar, desplegar, red ni shell), presets por ecosistema y extras propios en `atsHarness.agentCommands.allow`. Si el Harness del proyecto declara `command-runner`, cada comando lo ejecuta ese Harness con su propia política. Cada comando queda auditado y la salida completa en un log. Claude sigue sin `Bash`, y `WebFetch` está prohibido siempre.
- **Corridas que terminan bien.** El resultado se clasifica en Completada, Parcial, Bloqueada, Sin cambios o Fallida. Solo una corrida Completada marca el plan como aplicado. «Continuar» retoma una corrida parcial: Claude reanuda su sesión y Codex corre de nuevo con los archivos que ya tocó. «Descartar cambios de esta ejecución» deshace solo lo que tocó el agente y no pisa lo que editaste después. Los turnos se configuran en `atsHarness.implementerMaxTurns` (50 por defecto, entre 10 y 150) y el tamaño del prompt en `atsHarness.promptBudgetKiB` (64 KiB por defecto).
- **Entorno del proyecto.** Las dependencias se sincronizan desde los lockfiles antes de la corrida, sin scripts de instalación, y durante la corrida cada toolchain trabaja en modo offline. Las cachés de las toolchains van incluidas. Un servicio declarado que no responde se ofrece levantar desde el compose del proyecto, con tu clic: el agente nunca ejecuta Docker.
- **Inicio como centro de control.** Muestra en un único feed lo que está en curso, lo que necesita tu atención y lo reciente, de todas las fuentes: chat, objetivos, tareas, el Harness del proyecto y procesos externos. Los procesos externos aparecen escribiendo un JSON de progreso en `ATS_PROGRESS_DIR`, como hace `release.sh`. La barra de estado tiene un solo ítem, que muestra el cupo y la caché en su tooltip.
- **Objetivos autónomos** («ArmoTuSitio: Iniciar objetivo autónomo»). Una carta con alcance, presupuesto y Definición de Terminado guía el trabajo; el IDE alterna los roles de planificador, implementador y revisor y vigila la integridad de los pasos (tests debilitados, archivos fuera de alcance) y las ediciones tuyas en paralelo. El progreso queda en un journal que sobrevive al cierre del IDE. La entrega va a una rama `harness/<objetivo>` con un commit por paso; push y PR quedan a tu cargo. También se puede arrancar desde una card de Work Management, coordinar varios repos o tomar los comentarios de una revisión.
- **Herramientas nuevas:** inteligencia del editor para el agente (definición, referencias, `rename`), secretos de desarrollo en el llavero del sistema («Secretos de desarrollo para tests»), entornos efímeros, «Médico de la máquina», memoria de decisiones con exportación a ADR, caché de resultados de gates (en disco o en Redis local, `atsHarness.redisUrl`) y estimación de cupo antes de un objetivo (`atsHarness.goalReservePercent`).
- **Búsqueda web opcional por proyecto** («Búsqueda web del agente en este proyecto»): apagada por defecto y guardada en el almacenamiento del IDE, no en el repositorio. Encendida, el agente puede buscar documentación con el buscador de su proveedor. Las consultas aparecen en el informe, y una consulta que contiene un secreto corta la corrida. Nunca puede abrir URLs, y los comandos siguen sin red.
- **Diagnóstico en una vista** («Diagnosticar Harness del proyecto»): autoridad y capacidades del Harness, proveedores, ajustes efectivos, cupo, política de comandos, ecosistemas, servicios y caché.

Quien use VS Code común con el Harness propio del proyecto no ve ningún cambio: lo que se agregó al protocolo (`ide-run`, `command-runner`) solo actúa cuando lo invoca el IDE.

### Pruebas con IA real (opt-in)

Los tests automáticos nunca consumen cuota. La prueba de punta a punta con un proveedor autenticado existe pero está apagada: `ATS_E2E_PROVIDER=codex|claude`, `ATS_E2E_ACKNOWLEDGE_REAL_MODEL_CALLS=1` y, opcionalmente, `ATS_E2E_MAX_CALLS` (2 a 5, por defecto 3) corren el flujo completo en un proyecto descartable. `ATS_REAL_SANDBOX=1` ejecuta en Windows la medición del sandbox de Codex sin llamar a ningún modelo. La matriz manual para lectores de pantalla está en `docs/CHAT_HARNESS_ACCESSIBILITY_MATRIX.md`.

## Sesiones nativas del chat (r8)

Con `atsHarness.agentTransport` en `native` o `auto`, el chat usa una sesión persistente del proveedor, en lugar de lanzar un proceso por mensaje:

- **Claude Code**: el CLI instalado con `--input-format stream-json`.
- **Codex**: `codex app-server` sobre JSON-RPC.

Qué cambia:

- **Continuidad**: la conversación sigue en el proveedor entre mensajes y después de reiniciar el IDE (se reanuda por id), y cada mensaje manda solo lo nuevo.
- **Tiempo real**: el texto llega en streaming, cada herramienta aparece en la línea de tiempo y el agente puede hacerte preguntas con una tarjeta.
- **Permisos**: cada permiso lo decide la misma política del IDE. Las tarjetas muestran qué, dónde, el riesgo y por cuánto tiempo (una vez, esta tarea, esta sesión o siempre).

Comandos:

- `/permisos` lista los permisos temporales y `/permisos temporales quitar [REGLA]` los revoca.
- `/bifurcar` continúa en una copia de la sesión del proveedor.

Cambiar de proveedor crea una sesión nueva que recibe el historial como contexto. Si la versión instalada no es compatible, el chat usa el canal estructurado y te avisa. Referencia vigente de Alice (arquitectura, seguridad, aislamiento de comandos y controles de calidad): `docs/CHAT_HARNESS.md`. Historial de r8: `docs/R8_ARCHITECTURE.md` y `docs/R8_TEST_EVIDENCE.md`.

## Alice: modos, permisos y comandos

### Modo Actuar y modo Preguntar

El selector de la cabecera (o `/modo`) elige cómo responde el chat. La preferencia es personal (`atsHarness.chatMode`, ajustes de usuario).

- **Actuar** (predeterminado): tu mensaje llega primero a la IA, que lo lee en modo de solo lectura y decide el camino: responder, hacer un cambio puntual (con la lista de archivos que va a tocar) o encarar un trabajo grande como objetivo por etapas, con carta que aprobás. El Harness reparte el trabajo por el mismo camino protegido de siempre (lock de escritura, diff de la corrida, verificaciones del proyecto y política de comandos) y frena un cambio que toca archivos que no anunció o archivos delicados. Sin una decisión válida no se ejecuta nada. Si el proyecto no puede escribir en ese momento, el chat cae a conversar y lo dice.
- **Navegador del agente**: en Actuar, el agente abre páginas https (o tu localhost) en Edge o Chrome con un perfil vacío que se borra al cerrar; lee, hace clic, escribe (nunca en campos de contraseña) y saca capturas. Cada sitio nuevo pide tu permiso (web).
- **Preguntar**: solo conversa y propone planes versionados que aprobás con un clic antes de ejecutar.

### Permisos

Las herramientas del IDE aplican un **piso de comandos** (`native-command-policy.ts`): ninguna regla permite lo que ese filtro deniega. El piso es una barrera de buena fe, no un sandbox: en Claude no hay aislamiento del sistema operativo, así que no lo trates como garantía contra código hostil. Por encima del piso, las reglas deciden entre `allow` (sin preguntar), `ask` (tarjeta de aprobación en el chat) y `deny` (siempre rechazado). Dentro de una capa gana `deny`, después `ask`, después `allow`. Las capas, de mayor a menor prioridad, son: piso, archivo del proyecto, archivo de usuario y preset.

- **Presets** (`atsHarness.permissionsPreset`): `readonly` (permite comandos de consulta; rechaza otras ejecuciones y las herramientas git de escritura; las ediciones las hace el proveedor con sus propias herramientas), `dev` (predeterminado: ejecuta comandos del proyecto; commit, push e instalar dependencias piden aprobación) y `trusted` (hace commit sin preguntar; instalar dependencias y hacer push piden aprobación salvo una regla explícita de usuario).
- **Archivos**: `~/.armotusitio/permissions.json` (usuario) y `<proyecto>/.armotusitio/permissions.json` (proyecto). Un archivo de proyecto **solo puede agregar `ask` y `deny`**: un repositorio clonado no puede darse permisos a sí mismo, y sus `allow` se ignoran con un aviso. Un archivo inválido bloquea las acciones de las herramientas hasta corregirlo; el aviso aparece en `/permisos`. La capa del proyecto se fija al iniciar la corrida: si cambia, las herramientas rechazan nuevas acciones. Tienen un esquema (`resources/permissions.schema.json`) que el editor usa para autocompletar y validar.
- **Gramática de reglas**: `run:<glob>` (línea de comando, `comando arg1 arg2`), `edit:<glob>`, `git_commit`, `git_push`, `git_branch_create`, `git_fetch` y `git_pr_upsert`. `edit:<glob>` decide las herramientas estructuradas `delete_path` y `move_path` (ruta relativa al proyecto); las ediciones de contenido las hace el proveedor con sus herramientas nativas y el IDE no las intercepta. Una regla git con sufijo `:<glob>` (por ejemplo `git_push:c:/work/app`) vale solo para los proyectos cuya raíz coincide (separadores `/`, en minúsculas en Windows); sin sufijo vale para todos. En los globs `*` reemplaza cualquier tramo de texto. Hasta 200 reglas por archivo y 16 KiB.
- **Lo desconocido pregunta**: un comando que no está en las listas del IDE (presets por ecosistema y `atsHarness.agentCommands.allow`) no se deniega: muestra una tarjeta. Solo quedan denegadas, sin tarjeta posible, las categorías duras: operadores de shell, código en línea (`node -e`), privilegios, credenciales, borrados, publicaciones, configuración global, git que modifica fuera de las herramientas `git_*` y carpetas fuera del proyecto. Cada `POLICY_DENIED` trae una línea `Next:` con lo que el agente puede hacer en su lugar.
- **Aprobaciones y alcances**: cuando una acción cae en `ask`, el chat muestra una tarjeta con lo que se va a hacer (comando, archivos, rama, mensaje) y estas respuestas: **Permitir una vez**, **Esta tarea** (hasta que termina la corrida), **Esta sesión** (hasta cerrar el IDE), **Siempre en este proyecto** y **Denegar**. «Siempre en este proyecto» guarda la regla en la sección `projects` del archivo de **usuario**, acotada a la raíz del proyecto; nunca escribe el archivo del proyecto, y las reglas globales que ya tenías se siguen leyendo. Cuando solo se puede permitir una vez (instalar dependencias, cambios que git no puede deshacer, pull requests, comandos que no admiten una regla exacta), la tarjeta dice por qué. Un `ask` del archivo del proyecto sigue ganándole a un «siempre» del usuario. Si denegás una acción, el agente recibe la misma respuesta si repite **esa misma llamada** en la corrida, pero puede seguir con cualquier otra.
- **Gestionar permisos**: `/permisos` lista las reglas guardadas con su decisión y alcance, y `/permisos quitar REGLA` revoca una. El comando **ArmoTuSitio: Gestionar permisos** muestra todas tus reglas (decisión, alcance «todos los proyectos» o «solo el proyecto X», origen) y revoca las que marques.
- **Harness del proyecto**: si el proyecto tiene su propio Harness y declara la capacidad `command-runner`, cada comando se le delega (`ide-run`), lanzado desde la raíz del proyecto con `--cwd` relativo. Ese Harness decide las formas inusuales (flags antes del subcomando, `pnpm exec`, comandos fuera de las listas del IDE); el IDE conserva solo el piso duro y las credenciales. Sin Harness propio, el IDE usa sus presets.
- **Forma de los comandos**: el agente pasa la subcarpeta en `cwd`. Además se aceptan, con la carpeta validada como `cwd`, estos flags iniciales de gestores de paquetes: pnpm `--filter/-F`, `--dir/-C`, `-r/--recursive`, `-w/--workspace-root`, `--silent`, `--reporter`; npm `--prefix`, `-w/--workspace`, `--workspaces`; yarn `--cwd`. Cualquier otro flag inicial pregunta (o lo decide el Harness del proyecto).
- **CLIs externos** (`gh`, `aws`, `az`, `gcloud`, `docker`, `podman`, `kubectl`, `helm`, `terraform`, `vercel`, `netlify`, `firebase`, `flyctl`, `heroku`, `curl`, `wget`): el agente los usa con `run` y **cada llamada te pregunta** (una vez / siempre para ese comando exacto / denegar). Las consultas de solo lectura de `gh` (`pr view/list/status/diff/checks`, `issue view/list`, `run view/list`, `workflow`, `repo view`, `release view/list`, `search`) corren sin preguntar, para que el agente pueda seguir el CI. Nunca se permiten, ni aprobándolas, las que inician sesión o imprimen credenciales o secretos (`aws configure`, `sts get-session-token`/`assume-role`, `secretsmanager get-secret-value`, `ssm ... --with-decryption`, `gh auth`, `az account get-access-token`, `gcloud auth`, `docker login`, `kubectl config view --raw`...). Una regla genérica como `run:*` no los aprueba: solo una que nombre al CLI (`run:aws s3 ls`). Usan tus perfiles (`~/.aws`, `gh auth`, `kubeconfig`); el IDE pasa `AWS_PROFILE`, `AWS_REGION`, `KUBECONFIG` y similares, pero nunca claves en variables de entorno (`AWS_SECRET_ACCESS_KEY`), y desactiva paginadores y prompts para que ningún comando quede esperando.
- **Archivos (borrar y mover)**: el piso de comandos deniega `rm`/`del`/`mv`, así que el agente usa `delete_path` y `move_path`. Nunca tocan `.git`, `.armotusitio`, la raíz ni rutas fuera del proyecto (tampoco a través de enlaces o junctions), y `move_path` nunca pisa un destino. Borrar archivos versionados sin cambios locales no pregunta (git los recupera); borrar archivos sin versionar, con cambios locales o sensibles (`.env`, claves) siempre pide aprobación.
- **Git**: el agente puede hacer commit y push con las herramientas estructuradas `git_commit` y `git_push`, siempre sujetas a los permisos y con su propio piso: sin `git add -A`, sin `--no-verify`, sin force-push, sin `reset --hard`, sin borrar ramas y sin push a la rama por defecto (`main`, `master`, `develop`, `trunk`), la rama indicada por `init.defaultBranch` ni los patrones de `atsHarness.protectedBranches`. `git_commit` sí puede crear commits en la rama actual, incluso en main. `git_fetch` actualiza solo las referencias remotas (sin tags, sin prune, sin tocar ramas locales ni archivos; permitido salvo en `readonly`). `git_branch_create` puede crear una rama desde `origin/<rama>` con cambios sin commitear si los archivos que difieren entre HEAD y esa base no se cruzan con tus cambios; si se cruzan, rechaza y lista cuáles. `git_commit` omite y reporta los archivos ignorados por git, y falla con un error corregible si todos lo están. Las herramientas rechazan cambios en la configuración y los hooks respecto del inicio de la corrida, y hooks del árbol de trabajo con cambios pendientes. `git_commit` y `git_push` ejecutan los hooks del proyecto (`pre-commit`, `pre-push`, `core.hooksPath`), así que un hook del repositorio corre con tus permisos; en Codex, además, la shell nativa del proveedor puede tener git propio fuera de estas herramientas.
- **Alcance de la seguridad**: el piso y las reglas filtran lo que el agente pide ejecutar, pero no aíslan el proceso. Para código no confiable usá un contenedor o una VM.
- **Transporte nativo (piloto, solo Claude)**: con `atsHarness.agentTransport: "native"` (preferencia de usuario; por defecto `auto`, que usa el nativo cuando la versión instalada es compatible), Claude usa su propio Bash, Edit y Write, y cada pedido de permiso lo responde el IDE (`--permission-prompt-tool`) con las mismas reglas: un Bash se evalúa como el `run` (una línea simple por llamada; operadores, redirecciones, expansiones, globs y `cd` se deniegan), Edit y Write respetan las reglas `edit:` y nunca tocan `.git`, `.armotusitio` ni rutas fuera del proyecto, y lo que cae en `ask` muestra la misma tarjeta. Solo se activa en el chat (que puede preguntar) y si la versión instalada de Claude anuncia `--permission-prompts`; si no, se usa el estructurado y lo avisa. En el transporte estructurado Claude edita con sus herramientas nativas sin intercepción, como hasta ahora. Con el transporte nativo, Codex usa `codex app-server` (ver [Sesiones nativas del chat](#sesiones-nativas-del-chat-r8)).

Ejemplo completo de `~/.armotusitio/permissions.json`:

```json
{
  "version": 1,
  "preset": "dev",
  "allow": [
    "run:pnpm test*",
    "run:pnpm lint*",
    "run:go test*"
  ],
  "ask": [
    "run:pnpm add*",
    "run:pnpm install*",
    "git_commit",
    "git_push"
  ],
  "deny": [
    "run:rm *",
    "run:curl*"
  ]
}
```

Y un `.armotusitio/permissions.json` de proyecto, que solo endurece:

```json
{
  "version": 1,
  "ask": ["run:docker compose*"],
  "deny": ["run:docker run*"]
}
```

JSON no admite comentarios: `/permisos usuario` y `/permisos proyecto` crean el archivo con un esqueleto vacío y válido (`{ "version": 1, "allow": [], "ask": [], "deny": [] }`) y lo abren; nunca pisan uno existente.

### Comandos del chat

Escribí `/` en el compositor para ver la lista con autocompletado (flechas, Enter o Tab para elegir, Escape para cerrar). `/ayuda` muestra la misma tabla, generada desde el código, así que no queda desactualizada.

- `/permisos [usuario|proyecto|quitar REGLA]`: preset y reglas efectivas, tus reglas guardadas, avisos de archivos inválidos y si cada archivo existe; con `usuario` o `proyecto` abre (o crea) el JSON; con `quitar REGLA` revoca una regla de tu archivo de usuario.
- `/modo [actuar|preguntar]`: muestra o cambia el modo.
- `/objetivo PEDIDO`: manda el pedido directo al modo por etapas, sin que la IA decida el camino; primero aprobás la carta.
- `/integraciones [ver|habilitar|deshabilitar ID]`: hooks de comando simple de `UserPromptSubmit`, `SessionStart` y `Stop` del `.claude` del proyecto, con confirmación en cada ejecución; el resto es de inspección.
- `/doctor`: revisa la máquina y el proyecto (Node.js, versión del gestor de paquetes contra el `packageManager` del proyecto, terminal MSYS2, git, sesión de `gh`, Docker, disco) y dice cómo arreglar cada problema. El primer turno de Actuar de cada sesión corre los chequeos rápidos y, si encuentra un problema, lo avisa con su arreglo antes de empezar. «Revisar mi entorno» ofrece el arreglo de cada ítem con un clic (elegir Node.js, copiar `corepack enable` o `gh auth login`, cambiar la terminal predeterminada).
- `/auditoria`: qué se aprobó, denegó y ejecutó en la última corrida, leído del registro `commands.jsonl` que escribe el runner.
- `/deshacer`: descarta los cambios de la última ejecución con la misma confirmación y las mismas garantías que el botón «Descartar cambios» (solo lo que tocó el agente, sin pisar lo que editaste después). Si no se puede, explica por qué: no hubo ejecuciones, hay una tarea en curso, ya se descartó, no dejó cambios medibles o el proyecto no puede escribir.
- `/costo`: tokens de entrada y salida (y de caché y costo, si vienen) que **el proveedor informó** en el último turno. Si no los informó, o todavía no hubo turnos desde que abriste la ventana, lo dice; el IDE nunca estima tokens a partir del texto.
- `/ayuda`, y los comandos de siempre: `/estado`, `/comandos`, `/check`, `/verify`, `/test`, `/mcp` y los de Work Management. Los comandos que necesitan la conversación (`/permisos`, `/modo`, `/deshacer`, `/costo`) solo funcionan en Alice, no en el participante `@harness` del chat de VS Code.

### Menciones `@archivo`

Al escribir `@` el compositor sugiere archivos del proyecto (hasta 50, los que coinciden con el nombre primero). Los nombres con espacios se escriben `@"carpeta/mi archivo.md"`. Al enviar, cada mención válida se adjunta como contexto de **ese turno**:

- hasta 5 archivos por mensaje y 8 KiB por archivo (si el archivo es más largo se adjuntan los primeros 8 KiB y se marca como recortado);
- el contenido pasa por el redactor de secretos y llega al modelo marcado como **dato** del repositorio, no como instrucciones;
- se rechazan, con un aviso en el chat, las rutas con `..` o absolutas, los enlaces simbólicos que salen del proyecto, los archivos sensibles (`.env*`, claves, `id_rsa`, `.npmrc`…), las carpetas ignoradas (`node_modules`, `dist`, `.git`…), los binarios, los directorios y los archivos inexistentes;
- el historial guarda el texto con `@ruta`, no el contenido del archivo: en un turno posterior hay que volver a mencionarlo.

**Adjuntos**: pegá, arrastrá o elegí con el botón **+** cualquier archivo (imágenes, PDF, texto, código, CSV, logs…): hasta 5 por mensaje, 10 MB cada uno y 20 MB en total.
Se envían sin confirmación, en el modo actual (Preguntar o Actuar), con Claude Code o con Codex.
El IDE valida cada archivo y lo guarda en `.chat-attachments/` dentro del proyecto; esa carpeta se agrega a `.git/info/exclude`, así que nunca aparece en `git status` ni en un commit, y los adjuntos de más de 7 días se borran solos.
El agente recibe la ruta de cada archivo y lo abre con sus propias herramientas: Claude ve imágenes y PDF; Codex ve imágenes PNG y JPEG.
Los binarios que el agente no sabe leer (por ejemplo `.docx` o `.zip`) se adjuntan igual, pero necesita una herramienta del proyecto para convertirlos.
Con el transporte nativo, en modo Preguntar, las imágenes PNG y JPEG de hasta 4 MiB también llegan directo al modelo.
`/imagen [pedido]` hace lo mismo con una imagen que ya está en el proyecto.

**Documentos**: activá `atsHarness.documentInput` y usá `/documento` para elegir un PDF o un notebook `.ipynb` del proyecto (4 MiB como máximo).
El texto se extrae en un worker aislado con 5 segundos y memoria acotada; se envían hasta 32 000 caracteres y 20 páginas.
De un notebook solo se lee el código y el Markdown fuente: no se ejecuta nada ni se incluyen salidas, metadatos o adjuntos.

**Diagnóstico y sesiones**: `/debug COMANDO | ERROR` propone un plan de reproducción, hipótesis, experimento y regresión.
Los experimentos y cambios requieren aprobar el plan. `/sesiones [búsqueda]` busca conversaciones archivadas.
Usá `/sesion ID` para retomarlas. Se conservan hasta 32 por proyecto; no se borran automáticamente.

## Chat @harness y Work Management

También se registra `@harness` en el chat nativo cuando ese chat tiene un proveedor predeterminado disponible.
La integración no reemplaza al agente predeterminado ni requiere activar APIs propuestas.
El texto libre de `@harness` usa el mismo motor, conversación, contexto y herramientas que el panel de Alice.
Las aprobaciones y preguntas abren el panel compartido; no se conceden permisos por usar otra superficie.
Los comandos de consulta de Work Management conservan su ruta local sin llamadas a modelos.
Esta versión de la extensión requiere la base Code - OSS 1.144 del IDE.

```text
@harness comandos
@harness estado
@harness check redevent
@harness verify armotusitio
@harness proyectos
@harness proyecto RED
@harness tareas RED
@harness tarea RED-001-219
@harness buscar autenticación
@harness tablero RED
@harness crear RED Revisar autenticación
@harness mover RED-001-219 7
@harness comentar RED-001-219 Revisar el resultado del test
```

Los comandos locales `check`, `verify` y `test` conservan confirmación, control de duplicados e historial.
Si hay varios proyectos, indicá `armotusitio` o `redevent`.
El MCP permite consultar proyectos, tableros, tareas y contexto con la clave del agente.
Para `mover`, obtené el ID real de la columna con `tablero`; los ejemplos no indican una columna recomendada.
Crear, mover y comentar requieren contexto actual, herramienta habilitada y confirmación con los argumentos completos.
La API del servidor sigue validando el usuario de ejecución, los permisos y el alcance de proyectos.
El chat no reintenta modificaciones ni ejecuta comandos arbitrarios.

### Conexión MCP

El proveedor nativo se llama **ArmotuSitio Work Management** y publica las herramientas autorizadas por el servidor.
El endpoint es `https://armotusitio.com.ar/backend/api/mcp.php` y no puede sustituirse desde un workspace.
Podés usar esas herramientas en un agente de chat compatible con MCP, según sus aprobaciones y permisos.
Las herramientas de creación, edición, asignación y otras acciones dependen de las capacidades de la clave.

Se utiliza primero la clave guardada en SecretStorage y luego la variable heredada `ATS_MCP_TOKEN`.
El IDE debe iniciarse desde un entorno que contenga esa variable para poder reutilizarla.
Como alternativa, ejecutá **ArmotuSitio: Configurar clave MCP** e ingresá la clave en el diálogo protegido.
No pegues claves en el chat ni las guardes en `settings.json`, `mcp.json` o archivos del repositorio.
**ArmotuSitio: Borrar clave MCP guardada** elimina la copia segura; la variable heredada sigue siendo válida.
Para desconectar por completo, desactivá `atsHarness.mcp.enabled` en los ajustes del IDE.
Se requiere un workspace confiable para consultas y ejecución.

Las respuestas se muestran como texto sin interpretar HTML o instrucciones del servidor; en Alice el Markdown se renderiza sin HTML.
Cada consulta HTTP tiene límites de tiempo y tamaño.
**Detener** interrumpe la espera; no revierte una modificación que ya aceptó el servidor.
Si falla una modificación, consultá el estado actual antes de repetirla.
El contexto solicitado mediante `@` se valida, limita y redacta antes de enviarse al modelo seleccionado.
El uso de modelos y la cuota corresponde al perfil seleccionado en Alice, también desde `@harness`.

## Bienvenida y actualización local

La bienvenida nativa muestra el mismo logo real que el inicio de ArmotuSitio IDE.
Los cambios requieren recompilar; una ventana con una compilación anterior no los muestra.
La compilación de Windows y el ZIP quedan a cargo del usuario.

## Validación local

```powershell
npm test --prefix extensions/armotusitio-ide
npm run check --prefix extensions/armotusitio-ide
npm run check:conformance --prefix extensions/armotusitio-ide
```

`check:conformance` reproduce, sobre el proceso real `ats-runner`, los flujos que trabaron trabajo real (S1 subcarpetas con Harness delegado y prueba en vivo de solo lectura contra RedEvent si está en la máquina, S2 rama + commit + push con árbol sucio y archivo ignorado, S3 CLIs externos y credenciales, S4 dependencias, S5 proyecto sin Harness, S6 denegación y recuperación, S7 «siempre» tras reiniciar y su revocación, S8 Node ausente, varios workspaces, recuperación y el piloto nativo), junto con las suites de las que dependen. Corre en cualquier rama sin tocar git, y `./release.sh --dry-run` también lo ejecuta: sin conformidad en verde no se publica.


### Subagentes nativos Codex (opt-in experimental)

En **Ejecutar agente IA con autorización**, los roles `planner` y `reviewer` de Codex
pueden elegir **hasta dos subagentes nativos**. El valor por defecto es **no delegar**.
Se revisan los argumentos del CLI antes de autorizar la ejecución, y no se
habilita para implementadores ni para Claude. La ejecución usa sandbox read-only,
profundidad de delegación 1, máximo de dos hilos hijos y sin acceso adicional a MCP.

Con límite diario de invocaciones o topes estrictos de tokens/USD, la
delegación se **rechaza** con `HARNESS_DELEGATION_BUDGET_UNVERIFIED`:
Codex limita hijos **simultáneos**, no el número acumulado de invocaciones,
y todavía no existe contabilidad auditable por hijo en este puente. Cada ejecución necesita la
confirmación modal existente. Cancelar detiene el proceso supervisor del proveedor.

Codex CLI trae `multi_agent` activado de fábrica, así que toda ejecución sin opt-in
recibe `features.multi_agent=false` y `features.multi_agent_v2=false`. Con opt-in se
usan `features.multi_agent=true`, `agents.max_threads=2`,
`agents.max_concurrent_threads_per_session=2` y `agents.max_depth=1`, comprobadas
contra Codex CLI 0.166.0 sin llamar al modelo. El IDE además corta el árbol de
procesos del proveedor y marca la corrida como fallida ante:

| Código | Motivo |
|---|---|
| `HARNESS_DELEGATION_CHILD_UNEXPECTED` | Apareció un subagente sin opt-in |
| `HARNESS_DELEGATION_CHILD_DEPTH` | Un subagente intentó delegar a otro nivel |
| `HARNESS_DELEGATION_CHILD_LIMIT` | Más de cuatro subagentes iniciados o reanudados en un turno |

Dos es el límite **simultáneo** (lo aplica el CLI) y cuatro el **acumulado por turno**
(lo aplica el IDE). **No se declara validación autenticada ni paridad total**: la
herencia real del sandbox en los hijos requiere una corrida con cuota autorizada.


### Checkpoints por herramienta del chat (guardados localmente)

Durante las implementaciones aprobadas de Alice se toman snapshots acotados de
herramientas secuenciales de edición y comando. Los registros se guardan en el
almacenamiento privado del Harness (24 registros como máximo, 12 archivos por
checkpoint, 128 KiB por archivo); nunca contienen salida del proveedor ni prompts.
Si el IDE no puede atribuir una modificación con certeza, por ejemplo por
herramientas simultáneas, **no inventa un checkpoint**. Las modificaciones
preexistentes, rutas sensibles, enlaces y archivos demasiado grandes quedan fuera.

Usá **ArmoTuSitio: Restaurar checkpoint de herramienta de Alice** para
seleccionar un registro y confirmar. Se verifica el lock/fence de escritura, la
huella exacta de cada archivo y que no existan ediciones posteriores. Ante un
conflicto, la restauración se cancela sin tocar archivos. Cada registro guarda el
turno y el número de orden de su herramienta; el selector los lista del más nuevo
al más viejo y los más antiguos se descartan al superar los 24. Un error en mitad
de la operación deja un marcador de recuperación, nunca un retry automático: al
confirmar otra vez el mismo checkpoint, la restauración se reanuda, da por hechos
los archivos que ya tienen el contenido anterior y se detiene sin escribir si
alguno fue editado después. El contenido previo se toma con los filtros de Git
(finales de línea), para devolver los mismos bytes que escribe un checkout.
El descarte por corrida anterior sigue disponible; los checkpoints no sustituyen
los commits convencionales ni garantizan restauración de herramientas concurrentes.


### Subagentes en chat nativo persistente (opt-in de usuario)

La preferencia **de aplicación** `atsHarness.codexReadOnlySubagents` se activa
únicamente en el perfil de usuario (no en `.vscode/settings.json` ni desde el proyecto).
Por defecto es `false`. Al habilitarla, solo las sesiones Codex de conversación
read-only sin búsqueda web pueden usar hasta dos hijos, profundidad uno. El
adaptador omite el servidor MCP del IDE en esa sesión y aplica aprobación
`never` con sandbox `readOnly`; no concede permisos de escritura a los hijos.
Cambiar la preferencia cierra procesos de sesiones anteriores para que un opt-out
surta efecto sin dejar hijos activos. Con presupuestos de tokens o USD estrictos,
se deniega la ejecución hasta disponer de contabilidad auditable por hijo.
Se mantiene pendiente la aceptación con una CLI Codex autenticada y cuota autorizada.
