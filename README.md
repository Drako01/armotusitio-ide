<p align="center">
  <img src="extensions/armotusitio-ide/resources/logo.png" alt="ArmoTuSitio IDE" width="124" height="124">
</p>

<h1 align="center">ArmoTuSitio IDE</h1>

<p align="center">
  Editor de código basado en Code - OSS con Lola, un Harness de ingeniería de software que coordina Claude Code y Codex, controla permisos y verifica los cambios contra las reglas del proyecto.
</p>

<p align="center">
  <a href="https://github.com/Drako01/armotusitio-ide/releases/latest">Descargas</a> ·
  <a href="docs/guia/02-instalacion.md">Instalación</a> ·
  <a href="docs/guia/04-chat-harness.md">Guía de Lola</a> ·
  <a href="https://armotusitio.com.ar">ArmoTuSitio.com.ar</a>
</p>

**Autor:** Alejandro Daniel Di Stefano. Proyecto independiente basado en [Microsoft Code - OSS](https://github.com/microsoft/vscode), con atribuciones y licencia MIT conservadas.

## Índice

- [Estado del proyecto](#estado-del-proyecto)
- [Instalación y primeros pasos](#instalación-y-primeros-pasos)
- [Lola: el Harness de ingeniería](#lola-el-harness-de-ingeniería)
- [Agentes, modelos y especialistas](#agentes-modelos-y-especialistas)
- [Seguridad, costos y evidencia](#seguridad-costos-y-evidencia)
- [Integraciones y extensiones](#integraciones-y-extensiones)
- [Desarrollo y verificaciones](#desarrollo-y-verificaciones)
- [Documentación](#documentación)
- [Licencia y atribución](#licencia-y-atribución)

## Estado del proyecto

| Componente | Estado en `main` |
|---|---|
| Base Code - OSS | 1.151.0 ([package.json](package.json)) |
| Electron | 43.8.13 |
| Node.js para desarrollar el IDE | 24.22.3, según [`.nvmrc`](.nvmrc) |
| Gestor de dependencias del repositorio | pnpm 12.26.0, fijado en `package.json` |
| Harness propio | [Lola](extensions/armotusitio-ide) |
| Catálogo de extensiones | Open VSX |

El [PR #146](https://github.com/Drako01/armotusitio-ide/pull/146), integrado el 17 de diciembre de 2026, incorporó Code - OSS 1.151.0 y optimizaciones del Harness de Lola. El [PR #86](https://github.com/Drako01/armotusitio-ide/pull/86) es parte del historial de evolución, no trabajo pendiente de integración.

La versión del código fuente no necesariamente coincide con la última distribución publicada: consultá [Releases](https://github.com/Drako01/armotusitio-ide/releases/latest) para conocer la revisión estable y los binarios disponibles. Cada publicación tiene un tag `ats-v<versión>-r<revisión>`.

## Instalación y primeros pasos

| Plataforma | Distribución |
|---|---|
| Windows x64 | Instalador EXE y ZIP portable |
| Linux x64 | Paquetes DEB, RPM y TAR.GZ |
| macOS Apple Silicon / Intel | ZIP por arquitectura cuando se adjunta a una release estable (`arm64` / `x64`) |
| WSL | Servidor Linux x64/arm64 para desarrollo remoto; no es un instalador gráfico |

1. Descargá el archivo correspondiente a tu plataforma en [Releases](https://github.com/Drako01/armotusitio-ide/releases/latest). Si no figura un artefacto, no está disponible para esa revisión.
2. Instalá [Claude Code](https://docs.claude.com/en/docs/claude-code) o [Codex CLI](https://github.com/openai/codex) e iniciá sesión con tu propia cuenta. Para usar ambos proveedores, configurá ambos CLI.
3. Abrí una carpeta de confianza. Desde la paleta (`Ctrl+Shift+P` o `Cmd+Shift+P` en macOS), ejecutá **ArmoTuSitio: Abrir Lola**.
4. Elegí el proveedor y el modo de trabajo. Podés empezar con `Revisá la arquitectura de este proyecto sin modificar archivos.` o pedir una implementación con sus pruebas.

El IDE no incluye cuentas, credenciales ni cuota gratuita de los proveedores. Podés diagnosticar los CLI locales desde **ArmoTuSitio: Diagnosticar Codex y Claude locales** sin consumir tokens.

Más detalles: [Instalación](docs/guia/02-instalacion.md) · [Primeros pasos](docs/guia/03-primeros-pasos.md) · [Proceso de distribución](docs/guia/07-releases.md).

## Lola: el Harness de ingeniería

**LOLA — Local Orchestration & Learning Architecture** (Arquitectura local de orquestación y aprendizaje). IA significa Inteligencia Artificial. En ArmoTuSitio IDE, Lola es el Harness integrado: el nombre expresa su orientación técnica, no implica que todas las capacidades de una futura plataforma de IA estén implementadas.

Lola no es un nuevo modelo fundacional ni un reemplazo de Claude Code o Codex. Es una capa de ingeniería que integra esos proveedores con el contexto, las reglas, las herramientas y las verificaciones del proyecto.

### Cómo trabaja

| Modo o camino | Comportamiento |
|---|---|
| **Preguntar** | Consulta de solo lectura; si pedís un cambio, puede proponer un plan para aprobar y ejecutar. |
| **Actuar** | Resuelve consultas, encamina cambios directos o propone objetivos de varias etapas con alcance y presupuesto. |
| **`/editar PEDIDO`** | Arranca una edición explícita sin el turno previo de decisión de ruta; conserva los controles del escritor y la verificación. |
| **`/objetivo PEDIDO`** | Inicia el flujo por etapas previa aprobación de la carta del objetivo. Permite pausar o detener desde `/objetivos`. |
| **Codex + Claude** | Modo colaborativo explícito: Codex implementa y corrige; Claude revisa en solo lectura. Requiere ambos proveedores disponibles. |

```mermaid
flowchart TD
    A[Pedido del usuario] --> B{Modo y ruta}
    B -->|Consulta| C[Respuesta sin escritura]
    B -->|Edición| D[Agente implementador]
    B -->|Objetivo| E[Aprobación de alcance y presupuesto]
    E --> F[Plan por etapas]
    F --> D
    D --> G[Verificaciones del proyecto]
    G -->|Errores de código| H[Corrección acotada]
    H --> G
    G -->|Verificadas| I[Revisión independiente si está habilitada]
    I --> J[Resultado, diff y evidencia]
    G -->|Bloqueo o fallo persistente| K[Resultado parcial o fallido]
```

El diagrama resume el flujo conceptual, no todas las transiciones del runtime. Sin verificaciones configuradas no se declara el cambio verificado; una decisión de enrutamiento no concede permisos.

### Capacidades actuales

| Área | Qué ofrece Lola |
|---|---|
| Conversación | Chat central y lateral, `@harness`, streaming, preguntas del agente y línea de tiempo. |
| Sesiones | Transporte nativo persistente cuando el CLI es compatible; fallback estructurado, historial, bifurcación, resumen y recuperación de pedidos en pausa. |
| Contexto | Archivos, selección, símbolos, diagnósticos, carpetas, diff, instrucciones del proyecto y memoria confirmada. |
| Adjuntos | Pegar, arrastrar o seleccionar hasta cinco archivos por mensaje (10 MB por archivo, 20 MB total); la lectura depende de las capacidades del proveedor. `/documento` ofrece extracción acotada opt-in de PDF y notebooks. |
| Ejecución | Edición, comandos y git bajo política; tareas con Harness del proyecto o con verificaciones detectadas por el IDE. |
| Verificación | Tests, lint, typecheck y gates configurados; E2E local opt-in si el proyecto tiene el runner instalado. |
| Corrección y revisión | Correcciones automáticas acotadas (hasta dos por pedido y dos rondas de revisión de problemas graves); revisión independiente de solo lectura con el otro proveedor cuando está disponible. |
| Objetivos | Análisis, diseño, implementación, revisión y verificación por etapas; alcance y presupuesto aprobados, rama aparte y posible entrega por PR si se solicitó y permite la política. |
| Recuperación | Diff, `/deshacer`, `/checkpoints` y restauración con comprobación de huellas; no sobrescribe silenciosamente cambios humanos. |
| Navegador | Edge o Chrome en perfil separado y vacío, con permiso por sitio, navegación y capturas; no utiliza las sesiones personales del usuario. |
| Memoria y cuaderno | `/memoria` para decisiones confirmadas; cuaderno local de Lola y preferencias de aprendizaje configurables. |
| Observabilidad | `/auditoria`, `/costo`, métricas locales y evidencia de verificaciones. |

En la actualización a 1.151.0 se añadieron la edición explícita sin turno de clasificación, mejoras de latencia y persistencia, priorización de verificaciones previamente fallidas y medición del flujo de edición. No se publica una cifra de aceleración sin un benchmark comparable.

## Agentes, modelos y especialistas

Los proveedores se ejecutan mediante sus CLI locales. El selector de Lola permite trabajar con Claude, Codex o el modo colaborativo. Los ajustes `atsHarness.claudeModel` y `atsHarness.codexModel` permiten elegir el modelo del proveedor; vacíos, utilizan su configuración predeterminada.

### Especialistas definidos por el proyecto

El archivo `.armotusitio/agents.json` admite perfiles de planificación y revisión de solo lectura. Este ejemplo define un revisor de seguridad con un modelo Claude opcional; usá un identificador que admita el proveedor que lo ejecute, o eliminá `model` si preferís su configuración predeterminada.

```json
{
  "schemaVersion": 1,
  "maxConcurrent": 1,
  "maxLaunches": 2,
  "agents": [
    {
      "id": "revisor-seguridad",
      "role": "reviewer",
      "enabled": true,
      "instruction": "Revisá autorización, aislamiento de datos y contratos de integración.",
      "model": "sonnet",
      "maxTurns": 4,
      "tools": []
    }
  ]
}
```

- Los roles son `planner` y `reviewer`; `model` es opcional y `tools` solo permite una lista vacía.
- El perfil define la instrucción y los límites; solo puede reducir los máximos del IDE. El archivo es contexto, no una fuente de autoridad.
- Cada lanzamiento requiere aprobación. El modelo se configura por perfil: no debe confundirse con una política automática de selección de modelo según el riesgo de la tarea.
- El Control Center muestra el mapa de agentes y el consumo informado por proveedor.

### Delegación nativa y compatibilidad

La delegación nativa de Codex es experimental y requiere opt-in explícito del usuario (`atsHarness.codexReadOnlySubagents`, apagado por defecto). Está limitada a dos hijos simultáneos, cuatro inicios/reanudaciones por turno, profundidad uno y solo lectura, sin IDE MCP ni web. Una aparición inesperada de un hijo, exceso de profundidad o de cantidad provoca la interrupción de la corrida.

Los presupuestos rígidos de tokens/USD o límites diarios incompatibles con la contabilidad por hijo bloquean la delegación cuando no se dispone de recibos auditables.

El transporte nativo de Codex fue comprobado contra los binarios 0.166.0 y 0.169.0 sin llamadas al modelo; versiones superiores al rango validado permanecen en transporte nativo con aviso, y las anteriores al mínimo usan transporte estructurado. No se afirma que todos los modelos/versiones tengan paridad ni que el aislamiento de hijos esté verificado con cada proveedor real.

## Seguridad, costos y evidencia

### Permisos y límites

- Las acciones sensibles se someten al broker de permisos: una vez, por tarea, por sesión, siempre o denegar. Las reglas no conceden permisos fuera del piso de seguridad.
- Workspace de confianza, límites de escritura, reglas git, protección de credenciales y revisión de archivos sensibles o fuera del alcance anunciado.
- El contenido de un archivo, página web, MCP o respuesta de IA se trata como datos, no como autorización.
- Lola no es un sandbox de sistema operativo ni garantiza aislamiento de red o de procesos externos del CLI. Para código no confiable, usá un contenedor o una VM.

### Control de consumo y aprendizaje

`/costo` muestra tokens, latencia y consumo de subagentes cuando el proveedor los informa. Los límites opcionales de 24 horas cubren invocaciones, tokens reportados y costo estimado reportado; no equivalen a facturación. Si falta contabilidad necesaria para un presupuesto rígido, se aplican bloqueos en vez de inventar costos.

El cuaderno local de Lola puede registrar decisiones y resultados para aprendizaje. `atsHarness.learning` y `atsHarness.learningTeaching` permiten administrar esa función; las clases habilitadas pueden realizar llamadas a los proveedores y consumir cuota. Las preferencias del modelo local compatible con Ollama son opcionales. El aprendizaje no amplía permisos.

### Cómo interpretar una entrega

| Estado | Significado |
|---|---|
| Verificada | Los cambios se aplicaron y los gates ejecutados pasaron. |
| Aplicada sin verificar | No se ejecutaron verificaciones suficientes; no prueba que funcione. |
| Fallida / bloqueada | Hay un fallo persistente, una dependencia, permiso o decisión pendiente. |
| Parcial / sin cambios | La tarea quedó incompleta o no modificó archivos. |

La verificación técnica, la revisión independiente y la aceptación funcional son evidencias distintas. Si no se ejecutó una prueba E2E/smoke funcional, la interfaz lo indica. Si no se pudo ejecutar la revisión, no se registra como aprobada.

## Integraciones y extensiones

- **MCP:** herramientas del Harness, servidores Stdio y HTTP JSON/SSE (incluido legacy SSE) bajo el broker; credenciales retenidas en el host. Work Management es opcional y requiere su clave y un workspace confiable.
- **Claude:** `/integraciones` descubre hooks, agentes, skills, comandos y plugins como datos. Los hooks simples admitidos de `UserPromptSubmit`, `SessionStart` y `Stop` requieren confirmación; `PreToolUse` y `PostToolUse` son de inspección.
- **Ecosistema propio:** el producto incorpora diez identificadores oficiales: Probato PR, Noditrivo, Vivativo, Orquestivo, Indizivo, Vestigivo, Vinculivo, Contractivo, Saturivo y Persistivo. Lola descubre las herramientas disponibles de las versiones habilitadas en un workspace confiable; las operaciones sensibles requieren permisos.

Consultá `/mcp` para conocer las herramientas reales de tu instalación, y la [guía de extensiones](docs/guia/11-extensiones.md) para sus capacidades y límites.

## Desarrollo y verificaciones

Requisitos de código fuente: Node.js según `.nvmrc`, pnpm según `package.json`, Git y las dependencias nativas de la plataforma. Para verificar el contrato de la extensión se pueden reproducir los comandos del workflow [ATS IDE Extension](.github/workflows/ats-ide-extension.yml):

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm --dir extensions install --frozen-lockfile --ignore-scripts
npm ci --prefix extensions/armotusitio-ide --ignore-scripts --omit=optional --no-audit --no-fund
npm run check --prefix extensions/armotusitio-ide
npm run compile --prefix extensions/armotusitio-ide
npm run check:native-package --prefix extensions/armotusitio-ide
npm test --prefix extensions/armotusitio-ide
pnpm run precommit
```

El comando npm ci focalizado instala las dependencias propias fijadas de la extensión, como hace el CI. No sustituye la instalación pnpm del repositorio. Para construir e instalar el IDE, seguí la [guía de desarrollo](docs/guia/06-desarrollo.md).

Estas son instrucciones de verificación, no una declaración de que los tests del último SHA hayan pasado. Las pruebas reales de proveedores consumen cuota y requieren autorización. La matriz y los checklists históricos conservan su alcance y no son certificaciones del binario más reciente.

## Documentación

| Guía | Contenido |
|---|---|
| [Introducción](docs/guia/01-que-es.md) | Alcance y principios |
| [Instalación](docs/guia/02-instalacion.md) · [Primeros pasos](docs/guia/03-primeros-pasos.md) | Plataformas, proveedores y uso inicial |
| [Lola](docs/guia/04-chat-harness.md) · [Configuración](docs/guia/05-configuracion.md) | Modos, comandos y preferencias |
| [Permisos](docs/guia/09-permisos.md) | Reglas y controles |
| [Comparativa de chats](docs/guia/10-comparativa-chats.md) | Referencia histórica de capacidades, fechada dentro de la guía |
| [Lola y extensiones](docs/guia/11-extensiones.md) | Herramientas del ecosistema |
| [Desarrollo](docs/guia/06-desarrollo.md) · [Releases](docs/guia/07-releases.md) | Build, pruebas y distribución |
| [Referencia técnica de la extensión](extensions/armotusitio-ide/README.md) | API, integración y comandos |
| [Arquitectura del runtime (r8)](docs/R8_ARCHITECTURE.md) · [Matriz de paridad (r8)](docs/NATIVE_CHAT_PARITY_MATRIX.md) | Diseño y evidencia de esa etapa |
| [Evidencia histórica del PR #86](docs/CHAT_HARNESS_UPGRADE_PROGRESS.md) · [Protocolo de capturas](docs/PR86_SCREENSHOT_CAPTURE.md) | Progreso, verificaciones y límites de la etapa |
| [Paridad con Claude Code](docs/CLAUDE_CODE_PARITY_MATRIX.md) · [Upgrade Codex 0.169](docs/CHAT_HARNESS_UPGRADE_2026-11.md) | Referencias técnicas históricas |

No se incluyen mockups ni capturas sintéticas como evidencia del producto. Para reproducir una evaluación, instalá una distribución identificable, registrá el tag y las versiones de CLI y distinguí resultados de contrato, simulaciones, pruebas reales y aceptación funcional.

Los reportes de errores y las devoluciones técnicas son bienvenidos en [Issues](https://github.com/Drako01/armotusitio-ide/issues). No compartas credenciales, prompts privados ni datos de clientes.

## Licencia y atribución

[MIT](LICENSE.txt). Code - OSS y los componentes de terceros mantienen sus licencias y atribuciones. ArmoTuSitio IDE y su integración de Lola: Alejandro Daniel Di Stefano — [ArmoTuSitio.com.ar](https://armotusitio.com.ar).
