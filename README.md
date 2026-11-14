# Pool de agentes

Un equipo de agentes de Claude que recibe una tarea, la prioriza, escribe la especificación, diseña, desarrolla, prueba y revisa, sobre repositorios locales. Incluye un tablero web para ver en qué está cada agente y un chat con el Director, por teclado o por voz.

Funciona con tu sesión de **Claude Code** (suscripción), sin clave de API: cada agente es un proceso `claude -p`.

## Requisitos

- Node 22.18 o superior
- Claude Code instalado y con sesión iniciada (`claude`)
- Repositorios git con al menos un commit

## Uso

```bash
npm install
npm start            # tablero en http://localhost:4317
```

En el tablero: añade un proyecto (ruta del repositorio), elige el proyecto y pídele la tarea al Director. También puedes lanzar una tarea desde la terminal:

```bash
npm run task -- --repo /ruta/al/repo "descripción de la tarea"
```

Opciones de la terminal: `--concurrencia <n>`, `--aprobar spec`, `--vueltas <n>`, `--en-sitio`.

## Cómo funciona

```
Priorizador → Analista → Arquitecto  ┐                    ┌ Desarrollador · parte 1 ┐
                       → Diseñador   ┴→ (si se reparte) ──┤                         ├→ Desarrollador (integra) → Tester   ┐ en paralelo
                                                          └ Desarrollador · parte 2 ┘                          → Revisor  ┘
```

- **Paralelismo:** los pasos sin dependencias entre sí corren a la vez, hasta un límite global (3 por defecto, `AGENTS_POOL_CONCURRENCY`). El tablero muestra quién espera a quién.
- **Desarrollo repartido:** si el Arquitecto divide el trabajo en 2 a 4 partes con archivos distintos, cada parte la hace un Desarrollador en su propia copia del repositorio. Después se integran en la copia de la tarea; si chocan, un Desarrollador resuelve los conflictos.
- **Modelo más económico:** el Priorizador elige modelo (`haiku`, `sonnet`, `opus`) y esfuerzo por paso y omite los pasos innecesarios. Si un paso falla o el Tester o el Revisor rechazan, se repite un nivel más arriba. El Priorizador recibe el historial de cuántas veces tuvo que subir cada modelo por rol y ajusta su elección.
- **Aislamiento:** cada tarea trabaja en un worktree de git en la rama `agents/<id>`. Los cambios quedan sin confirmar para que los revises.
- **Aprobaciones:** un paso puede detenerse hasta que lo apruebes o lo rechaces con comentarios.
- **Cancelar y reanudar:** una tarea en curso se puede cancelar (los agentes se detienen). Una tarea cancelada, fallida o interrumpida por un reinicio se reanuda conservando lo terminado; si falló por rechazos, se le concede una vuelta más.
- **Voz:** botón Hablar (Alt+M) para dictar y opción Voz para oír respuestas y avisos. Usa las funciones de voz del navegador; mejor en Chrome o Safari.
- **Avisos:** notificaciones de macOS cuando un paso espera tu aprobación o una tarea termina o falla (`AGENTS_POOL_NOTIFY=0` para desactivarlas).

## Agentes

Cada rol es un archivo en [`roles/`](roles/): la cabecera define nombre, permisos (`tools`), modelo y esfuerzo por defecto y `skills`; el cuerpo son sus instrucciones.

| Rol | Permisos | Skills |
|---|---|---|
| Director | ninguno (solo conversa) | — |
| Priorizador | solo lectura | — |
| Analista de producto | solo lectura | `brainstorming` |
| Arquitecto | solo lectura | `brainstorming`, `writing-plans` |
| Diseñador visual | solo lectura | `brainstorming` |
| Desarrollador | lectura, edición y terminal | `executing-plans`, `test-driven-development`, `systematic-debugging`, `receiving-code-review`, `verification-before-completion` |
| Tester | lectura, edición y terminal | `test-driven-development`, `systematic-debugging`, `verification-before-completion` |
| Revisor de código | solo lectura | `requesting-code-review`, `verification-before-completion` |

Las skills vienen del plugin [superpowers](https://github.com/obra/superpowers) (`claude plugin install superpowers@claude-plugins-official`). Los agentes se lanzan **sin tus plugins ni ajustes globales** (`--setting-sources project,local`): cada uno recibe solo las skills de su rol, en un plugin propio que el pool monta al arrancar en `data/agent-plugins/`. Una skill declarada que no esté instalada aparece tachada en el tablero. Se aceptan skills `plugin:skill` de plugins instalados o `skill` de `~/.claude/skills`.

## La oficina

El tablero muestra una oficina pixel-art donde cada agente tiene su escritorio. Los personajes reflejan lo que pasa en el pool:

| Lo que ves | Qué significa |
|---|---|
| Sentado de espaldas tecleando, monitor encendido | Trabajando en un paso (el Desarrollador y el Tester teclean; los demás leen) |
| Bocadillo **!** | Espera tu aprobación |
| Bocadillo **…** | Espera a que otro agente termine |
| Bocadillo **✓** o **✗** | Acaba de terminar o de fallar |
| Paseando o en el sofá | Libre |
| El Director con **♪** o **?** | Te está hablando o escuchando por voz |

Pasa el ratón por un personaje para ver qué hace; haz clic para cambiar su nombre, descripción y personaje. El arte (suelos, paredes, muebles y personajes) viene de [pixel-agents](https://github.com/pixel-agents-hq/pixel-agents) (MIT), basado en Metro City de JIK-A-4; los personajes se generan con `scripts/build-pixel-assets.mjs` (ver `public/office/NOTICE.md`).

## ClickUp

Con estas variables, el servidor vigila una lista de ClickUp y crea en el pool las tareas que lleven la etiqueta indicada. Comenta en ClickUp al recibirla, cuando un paso espera aprobación y al terminar o fallar.

| Variable | |
|---|---|
| `CLICKUP_TOKEN` | Token personal (ClickUp → Settings → Apps → API Token) |
| `CLICKUP_LIST_ID` | Lista a vigilar |
| `CLICKUP_REPO` | Repositorio local sobre el que trabajan los agentes |
| `CLICKUP_TAG` | Etiqueta que marca las tareas para el pool (por defecto `agentes`) |
| `CLICKUP_DONE_STATUS` | Estado al que pasar la tarea al terminar (opcional, p. ej. `review`) |
| `CLICKUP_INTERVAL` | Segundos entre revisiones (por defecto 60, mínimo 15) |

```bash
CLICKUP_TOKEN=pk_... CLICKUP_LIST_ID=123 CLICKUP_REPO=/ruta/al/repo npm start
```

## Estructura

| Ruta | Contenido |
|---|---|
| `roles/` | Instrucciones, permisos, modelo y skills de cada rol |
| `src/scheduler.ts` | Planificador: dependencias, cola, concurrencia, escalada, cancelar y reanudar |
| `src/pipeline.ts` | Pasos de una tarea, decisión del Priorizador, reparto en partes, retrabajo |
| `src/runner.ts` | Lanza Claude Code y lee sus eventos |
| `src/skills.ts` | Monta las skills de cada rol |
| `src/workspace.ts` | Copias aisladas con git e integración de partes |
| `src/director.ts` | Director conversacional |
| `src/clickup.ts`, `src/notify.ts` | Integración con ClickUp y avisos del sistema |
| `src/server.ts` | Servidor local y eventos en vivo |
| `public/` | Tablero web; `public/office.js` es el motor de la oficina y `public/office/` su arte |
| `scripts/build-pixel-assets.mjs` | Genera los personajes y copia el arte desde pixel-agents |
| `data/` | Base de datos local y skills montadas (no se versiona) |

## Notas

- Si tu carpeta de usuario termina en punto o espacio, Claude Code bloquea las ediciones automáticas bajo ella; las copias de trabajo se crean entonces en `/Users/Shared/agents-pool/worktrees` (configurable con `AGENTS_POOL_WORKTREES`).
- El costo que se muestra es equivalente en dólares; con suscripción no se cobra, pero cuenta contra el límite del plan.
- El servidor solo acepta conexiones locales.
- El arte de la oficina es de pixel-agents (MIT), basado en Metro City de JIK-A-4 (ver `public/office/NOTICE.md`).

## Pruebas

```bash
npm test
npm run typecheck
```
