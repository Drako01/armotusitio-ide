# 11. Lola y tus extensiones de ArmotuSitio

[← Anterior: Comparativa de chats](10-comparativa-chats.md) · [Índice](../../README.md#índice) · [Permisos](09-permisos.md)

Desde la versión 1.149.0 r5, Lola puede usar las herramientas de las extensiones oficiales de ArmotuSitio: revisar un pull request con Probato PR, medir el impacto de un cambio con Noditrivo o diagnosticar el entorno con Indizivo. No hace falta configurar nada: si la extensión está instalada y habilitada y su versión ya trae herramientas, Lola las encuentra sola.

Vale igual para **Claude** y para **Codex**, en el chat y en los objetivos.

## Qué extensiones ofrecen herramientas

| Extensión | Herramienta | Qué hace | ¿Pregunta antes? |
|---|---|---|---|
| Probato PR | `probato_review_changes` | Revisa los cambios de la rama y explica los riesgos. | No |
| Probato PR | `probato_list_checks` | Lista los controles disponibles para el proyecto. | No |
| Probato PR | `probato_verify_changes` | Corre los controles del proyecto sobre los cambios. | Sí |
| Noditrivo | `noditrivo_analyze_change_impact` | Muestra qué partes del código toca un cambio. | No |
| Vivativo | `vivativo_check_android_setup` | Revisa SDK, emulador, JDK y Gradle. | No |
| Vivativo | `vivativo_list_devices` | Lista dispositivos conectados y emuladores instalados. | No |
| Orquestivo | `orquestivo_analyze_pipelines` | Audita los archivos de CI/CD sin ejecutar nada. | No |
| Indizivo | `indizivo_diagnose_project` | Diagnostica versiones, configuración y puertos del proyecto. | No |
| Vestigivo | `vestigivo_analyze_evidence` | Lee los logs y trazas del proyecto y arma la línea de tiempo, con los datos sensibles ocultos. | No |
| Vinculivo | `vinculivo_project_context` | Busca en las instrucciones, el README y los registros de decisiones del proyecto lo que sirve para la tarea. | No |
| Contractivo | `contractivo_analyze_contract` | Lee un contrato OpenAPI del proyecto y lista sus operaciones y problemas, sin llamar a la API. | No |
| Saturivo | `saturivo_check_scenarios` | Revisa los escenarios de prueba de carga del proyecto con las mismas reglas que Saturivo. | No |
| Saturivo | `saturivo_compare_results` | Compara dos corridas guardadas y dice si la nueva empeoró. | No |
| Saturivo | `saturivo_check_setup` | Revisa si están instalados k6 y Go, y sus versiones. | No |
| Persistivo | `persistivo_analyze_migrations` | Analiza las migraciones `.sql` de una carpeta: orden, huecos y riesgos, sin conectarse a ninguna base. | No |
| Persistivo | `persistivo_enterprise_review` | Revisa el portfolio declarado contra la política de la organización. | No |
| Persistivo | `persistivo_enterprise_gate` | Dice si la política de la organización bloquea. | No |

Cada extensión las incorpora en su próxima versión publicada. Para ver cuáles tenés hoy, escribí `/mcp` en el chat: muestra cada extensión con la cantidad de herramientas y cuántas son de solo lectura.

## Ejemplos de pedidos

- "Revisá mi rama con Probato antes de abrir el pull request."
- "¿Qué rompe este cambio? Usá Noditrivo."
- "¿Por qué no me arranca el emulador?" (Lola usa Vivativo)
- "Auditá los workflows de GitHub Actions del proyecto." (Lola usa Orquestivo)
- "¿Tengo bien la versión de Node para este proyecto?" (Lola usa Indizivo)
- "¿Qué pasó en este error? Mirá los logs." (Lola usa Vestigivo)
- "¿Qué endpoints tiene nuestro contrato de la API?" (Lola usa Contractivo)
- "Revisá mis escenarios de carga." (Lola usa Saturivo)
- "Analizá las migraciones de la carpeta `migrations` para PostgreSQL 16." (Lola usa Persistivo)

No hace falta nombrar la extensión: Lola elige la herramienta por lo que pedís.

## Cuándo te pregunta

- **Herramientas de solo lectura:** corren sin preguntar. Son las que solo leen el proyecto y no salen de tu computadora.
- **El resto:** muestran la tarjeta de permiso de siempre, con las mismas reglas de [Permisos](09-permisos.md). En los objetivos, que corren sin tarjetas, solo se ofrecen las de solo lectura.
- Una regla `deny` tuya siempre gana, también sobre las de solo lectura.

## Seguridad

- Solo se usan extensiones **oficiales** de ArmotuSitio, y solo si están habilitadas y la carpeta es de confianza.
- El IDE ejecuta el servidor con su propio Node, desde un archivo dentro de la extensión. Una extensión no puede pedir que se ejecute otro programa.
- Cada extensión declara de antemano sus herramientas y cuáles solo leen. Si intenta usar una herramienta que no declaró, el IDE la bloquea.

## Si una extensión no aparece

`/mcp` muestra la extensión como "no disponible" con el motivo y qué hacer. Lo más común:

| Código | Qué significa | Qué hacer |
|---|---|---|
| `HARNESS_EXTENSION_MCP_PROTOCOL` | La extensión usa un formato más nuevo que tu IDE. | Actualizá el IDE. |
| `HARNESS_EXTENSION_MCP_MANIFEST` | La lista de herramientas de la extensión está dañada o falta. | Reinstalá o actualizá la extensión. |
| `HARNESS_EXTENSION_MCP_PATH` | El servidor no está dentro de la carpeta de la extensión. | Reinstalá la extensión. |
| `HARNESS_EXTENSION_MCP_COMMAND` | La extensión pide un programa que el IDE no acepta. | Avisá al equipo de ArmotuSitio. |
