# MCP Server — IDU Cross-CLI

El servidor expone **7 herramientas** por stdio. Es la superficie que usan los orquestadores
para delegar trabajo y para pasar por los gates de calidad.

> Este documento antes listaba ~52 herramientas (`idu_master_plan_*`, `idu_source_*`,
> `idu_agentlab_*`, `idu_supervisor_*`, `idu_bibliotecario_*`) que pertenecen al sistema
> retirado y **no existen**. Si buscás una de esas, no está.

## Catálogo

Cada herramienta agrupa acciones con el mismo permiso y recibe cuál en `action` (obligatorio).

| Herramienta | Acciones | Propósito |
| --- | --- | --- |
| `idu_project` | `status` · `preflight` · `postflight` · `capabilities` · `sessions` | Solo lectura: estado del proyecto, riesgo antes de cambiar, revisión después, agentes disponibles y cuota. |
| `idu_worker` | `status` · `wait` · `result` | Solo lectura: seguir un worker. `wait` no es destructivo: si expira, el worker sigue vivo. |
| `idu_delegate` | `run` · `parallel` | Lanza uno o varios workers. Es el núcleo. |
| `idu_decide` | `record` · `list` · `arbitrate` | Registro de decisiones y arbitraje entre opciones: Kev local, Jev en la nube o reglas fijas. |
| `idu_machine_inspect` | `status` · `reap_plan` · `disk_map` · `disk_query` · `startup_audit` | Solo lectura: procesos, puertos, disco y programas de inicio. |
| `idu_machine_lease` | `register` · `heartbeat` · `claim` · `release` | Anota qué sesión usa cada recurso. |
| `idu_machine_reap` | `apply` · `disk_apply` | **Destructiva.** Aplica un plan ya revisado, con el `plan_token` que devolvió la lectura. |

Los parámetros de cada una están en la [skill del protocolo](../skills-bundle/idu-pi-parent-protocol/SKILL.md). Los 18
nombres anteriores, como `idu_worker_wait` o `idu_arbitrate`, siguen funcionando aunque ya no aparezcan en la lista.

## `idu_delegate`

| Parámetro | Tipo | Notas |
| --- | --- | --- |
| `task` | string | Instrucciones para el worker. |
| `action` | string | `run` para uno; `parallel` para varios en `tasks[]`, siempre en modo async. |
| `profile` | string | Un rol (`audit`, `explore`...) o un agente exacto (`audit-2`). |
| `fleet` | string | Déjalo fuera: idu-pi elige la flota que puede ver los datos. |
| `repo` | string | URL de un repositorio público para el laboratorio, o `.` para atacar una copia de tu proyecto. |
| `async` | boolean | `true` devuelve `run_id` al instante y el worker corre como daemon. |
| `working_dir` / `cwd` | string | Directorio del proyecto a auditar. |
| `session_id` | string | Reanuda una sesión existente, o crea una con ese id. |
| `parent_session_id` | string | Padre, para la jerarquía. |
| `fork` | boolean | Ramifica desde `session_id` en vez de continuarla. |
| `timeout_ms` | number | Anula el `timeout_ms` del perfil. |
| `context_files` | string[] | Rutas a adjuntar como contexto. |
| `verbose` | boolean | Incluye `stdout`/`stderr` completos. Consume tokens; úsalo solo al depurar. |

### Modo async: la regla del `wait`

Con `async: true` el proceso del worker queda **desligado**. Para no gastar tokens ni dejar
runs huérfanos, la forma correcta de esperar es:

```bash
idu-pi wait <run_id> --timeout 540000
```

**No uses `--follow`**: vuelca el NDJSON crudo al contexto y lo desborda. Códigos de salida de
`wait`: `0` completado, `1` fallido, `124` timeout **con el worker todavía corriendo** (volvé a
invocarlo).

### Perfiles con permiso de escritura

Un perfil `workspace` queda bloqueado si hay un intento SDD activo (guard de Work Unit). Para
revisión externa usá perfiles `read-only`, como `arch-1`, `audit-1` o `consult-1`.

## Validación de entrada

El servidor es **fail-closed** en los esquemas: rechaza parámetros desconocidos, tipos
incorrectos y valores fuera del `enum`, con un mensaje que nombra el parámetro culpable. Un
argumento mal escrito produce un error, nunca un default silencioso.

## Configuración por cliente

El binario es `dist/src/mcp-server.js`. **Compilá antes de usarlo** (`pnpm build`): `dist/` no
está versionado.

### OpenCode

`~/.config/opencode/opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "idu-pi": {
      "type": "local",
      "command": ["node", "/ruta/absoluta/al/repo/dist/src/mcp-server.js"],
      "cwd": "/ruta/absoluta/al/repo",
      "enabled": true,
      "timeout": 1800
    }
  }
}
```

OpenCode cancela llamadas MCP largas por defecto; `timeout: 1800` (segundos) y
`experimental.mcp_timeout: 1800000` en `opencode.json` evitan que corte una delegación de
varios minutos.

### Codex CLI

`~/.codex/config.toml`:

```toml
[mcp_servers.idu-pi]
command = "node"
args = ["/ruta/absoluta/al/repo/dist/src/mcp-server.js"]
startup_timeout_ms = 30000
```

### Claude Code

```bash
claude mcp add idu-pi -- node /ruta/absoluta/al/repo/dist/src/mcp-server.js
```

Usá la **ruta absoluta**. Un path relativo resuelve contra el cwd del cliente MCP, que no es el
del proyecto.

Otros clientes / requisitos opcionales: consultá la sección [Dependencias opcionales por capacidad](../README.md#dependencias-opcionales-por-capacidad) en el `README.md` si vas a conectar además `engram` o `blender` (`uvx mcp-for-blender`) o usar el stack multimedia/web (`@wladimirfn/iduframe`, `ffmpeg`, `Playwright`, `Blender`, `Manim`, `Remotion`).

## Notas de operación

- `idu_project` con `action: "postflight"` y `expected_files: []` marca **todo** cambio observado como violación de
  blast radius. Es intencional: es la forma de afirmar "no toqué nada".
- El ledger es un log append-only en `~/.idu/decisions.jsonl`: una decisión por línea, y cada
  alta es un append. Es a propósito. La versión anterior guardaba todo en un array JSON y lo
  reescribía entero en cada alta, que es un read-modify-write sobre un archivo compartido: dos
  escritores leen el mismo estado, ambos escriben, y una entrada desaparece sin error. Peor aún,
  un lector que encontraba el archivo a medio escribir lo interpretaba como "no hay decisiones
  todavía" y escribía una sola entrada encima de todas. Catorce decisiones pasaron a ser una, en
  silencio, con `id: 1`. El append no tiene ninguno de esos dos fallos. Crece sin poda automática.
- El esquema de sesión y el de `verify` viven en `openspec/specs/` cuando esa carpeta está
  versionada; el repo la excluye por `.gitignore`, así que en un clone fresco no están.
