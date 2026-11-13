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
Priorizador → Analista → Arquitecto  ┐
                       → Diseñador   ┴→ Desarrollador → Tester   ┐ (en paralelo)
                                                      → Revisor  ┘
```

- **Paralelismo:** los pasos sin dependencias entre sí corren a la vez, hasta un límite global (3 por defecto, `AGENTS_POOL_CONCURRENCY`). El tablero muestra quién espera a quién.
- **Modelo más económico:** el Priorizador elige modelo (`haiku`, `sonnet`, `opus`) y esfuerzo por paso y omite los pasos innecesarios. Si un paso falla o el Tester o el Revisor rechazan, se repite un nivel más arriba.
- **Aislamiento:** cada tarea trabaja en un worktree de git en la rama `agents/<id>`. Los cambios quedan sin confirmar para que los revises.
- **Aprobaciones:** un paso puede detenerse hasta que lo apruebes o lo rechaces con comentarios.
- **Voz:** botón Hablar (Alt+M) para dictar y opción Voz para oír respuestas y avisos. Usa las funciones de voz del navegador; mejor en Chrome o Safari.
- **Agentes personalizables:** pulsa el avatar de un agente para cambiar su nombre, descripción y avatar.

## Estructura

| Ruta | Contenido |
|---|---|
| `roles/` | Instrucciones, permisos y modelo por defecto de cada rol |
| `src/scheduler.ts` | Planificador: dependencias, cola, concurrencia, escalada |
| `src/pipeline.ts` | Pasos de una tarea, decisión del Priorizador, retrabajo |
| `src/runner.ts` | Lanza Claude Code y lee sus eventos |
| `src/director.ts` | Director conversacional |
| `src/server.ts` | Servidor local y eventos en vivo |
| `public/` | Tablero web |
| `data/` | Base de datos local (no se versiona) |

## Notas

- Si tu carpeta de usuario termina en punto o espacio, Claude Code bloquea las ediciones automáticas bajo ella; las copias de trabajo se crean entonces en `/Users/Shared/agents-pool/worktrees` (configurable con `AGENTS_POOL_WORKTREES`).
- El costo que se muestra es equivalente en dólares; con suscripción no se cobra, pero cuenta contra el límite del plan.
- El servidor solo acepta conexiones locales.

## Pruebas

```bash
npm test
npm run typecheck
```

## Pendiente

- Fase 4: dividir el desarrollo en partes paralelas y fusionar ramas, cancelar y reanudar tareas, afinar la elección de modelo con el historial.
- Fase 5: integración con ClickUp y notificaciones.
