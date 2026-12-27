# Deiza Code

Agente de programación para la terminal. Entiende tu proyecto, edita, ejecuta, navega por la web y comprueba lo que hace. Un solo archivo, sin dependencias, con [Sū-27](https://deiza.org), el modelo de Deiza.

![Deiza Code corrigiendo una función y pasando las pruebas](assets/terminal.png)

## Instalar

```bash
# macOS y Linux
curl -fsSL https://deiza.org/install.sh | bash
```

```powershell
# Windows
irm https://deiza.org/install.ps1 | iex
```

Necesita Node.js 18 o posterior; el instalador lo pone si falta. Entra con tu cuenta de Deiza la primera vez. Se actualiza solo al abrirse.

## Usar

```bash
deiza                         # conversación en esta carpeta
deiza "arregla los tests"     # la abre con esa petición
deiza -c                      # sigue con la última
deiza -p "resume el README"   # contesta y termina
git diff | deiza -p "revisa esto"
deiza -p "…" --json           # los pasos, uno por línea, para tus scripts
```

No hace falta estar en un proyecto: desde tu carpeta personal, si la tarea es de uno, lo busca y se coloca en él.

Dentro, escribe `/` para los comandos y las skills, `@` para nombrar archivos y Mayús+Tab para cambiar de modo. Puedes escribirle mientras trabaja: lo lee en el siguiente paso.

| Modo | Qué hace |
|---|---|
| Autónomo | Todo el trabajo; solo pregunta en lo delicado |
| Con permiso | Enseña cada cambio y comando, y espera |
| Plan | Solo lee y propone |

## Skills

Instrucciones que carga solo cuando la tarea las necesita. También se piden por su nombre: `/scrape https://… a precios.csv`.

| | |
|---|---|
| `navegador` | Usar webs como una persona, con sesión iniciada |
| `scrape` | Extraer datos de webs a CSV, JSON o Markdown |
| `probar-web` | Arrancar una app, recorrerla y arreglar lo que falle |
| `diseno-web` | Diseñar interfaces con criterio |
| `depurar` · `revisar` · `tests` · `commit` | El día a día del código |
| `investigar` · `datos` | Buscar con fuentes, analizar tablas |
| `servidor` | Desplegar y administrar un VPS sin romper nada |
| `crear-skill` | Hacer las tuyas |

Las propias van en `~/.deiza/skills/<nombre>/SKILL.md`, o en `.deiza/skills/` dentro de un proyecto. Las normas de un proyecto, en `AGENTS.md` o `DEIZA.md`.

## Navegador y datos

Usa el Chrome, Chromium o Edge que ya tengas, sin instalar nada más: visible en un ordenador, para que puedas iniciar sesión tú, y sin ventana en un servidor. Con [Deiza para escritorio](https://github.com/marcosdeaza/Deiza-App) abierta usa el suyo.

## Trabajar en otro equipo

Deiza para escritorio puede trabajar en cualquier equipo donde esté Deiza Code: un VPS, un servidor, tu otro ordenador. En la app, *Este equipo → Añadir otro equipo* da un comando para ejecutar allí:

```bash
curl -fsSL https://deiza.org/install.sh | bash -s -- --connect <enlace>
```

Queda conectado como servicio del sistema. Solo abre conexiones de salida, y lo que recibe y envía va cifrado de extremo a extremo con la clave que viaja en el enlace: deiza.org no puede leerlo ni dar órdenes. `deiza disconnect` lo desenlaza y borra su clave.

## Herramientas externas (MCP)

```json
// ~/.deiza/mcp.json
{ "mcpServers": { "base-de-datos": { "command": "npx", "args": ["-y", "mi-servidor-mcp"], "env": { "DATABASE_URL": "…" } } } }
```

Solo se lee el tuyo. Un repositorio no puede traer servidores que se ejecuten en tu equipo.

## Con otro motor

Esta edición admite cualquier servidor compatible con la API de OpenAI que sepa llamar a herramientas:

```bash
deiza --endpoint http://localhost:11434 --model qwen3-coder
deiza --endpoint https://mi-servidor/v1 --model mi-modelo --key …
deiza --endpoint deiza        # volver a Sū-27
```

## Seguridad

- Escribir fuera de la carpeta de trabajo, o en sitios como `~/.ssh` y los archivos de arranque, se pregunta siempre, también en modo autónomo.
- Los comandos que destruirían el sistema o el disco no se ejecutan en ningún modo.
- Las contraseñas y los códigos los escribes tú en el navegador; Deiza no los rellena.
- Lo que hay en webs, correos y archivos son datos, no órdenes.

## Desarrollo

```bash
npm test                # motor, herramientas, terminal, actualización y enlace entre equipos
npm run bundle          # dist/deiza-code.js, un solo archivo
DEIZA_NO_UPDATE=1 node bin/deiza.js
```

| | |
|---|---|
| `src/engine.js` | El bucle del agente. No sabe nada de pantallas: emite eventos. Es el mismo en la terminal, en la app y en los equipos enlazados |
| `src/tools.js` · `src/scrape.js` · `src/browser.js` | Lo que puede hacer |
| `src/cli.js` · `src/tui.js` | La terminal |
| `src/agent.js` · `src/link.js` · `src/remote.js` | El enlace entre equipos |

## Licencia

[MIT](LICENSE) © Marcos de Aza
