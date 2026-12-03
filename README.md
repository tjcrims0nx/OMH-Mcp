# OMH-Mcp

Standalone MCP plugin for **OpenMind Harness (OMH)**. One stdio
JSON-RPC server (`server.mjs`) exposing the complete OMH tool surface
— the 10 read-mostly OMH bridge tools and the 5 read-only OMJB
evidence tools — over MCP, compatible with the harness plugin
registry, tool policy, and installer-managed registration.

No dependencies beyond Node.js 22+ (and Python 3 for the evidence
tools). The state stores in `lib/` are byte-identical copies of the
harness modules, so this plugin reads and writes the same
`tasks.json`, `memory.json`, `audit.jsonl`, `skill-proposals.json`,
and `agent-bus.json` formats as a harness workspace.

## Tools (15)

OMH bridge (`tools/omh.mjs`):

- `omh_status` — read OMH task status.
- `omh_doctor` — check runtime prerequisites and whether Linux
  sandbox isolation works; does not execute user-provided commands.
- `omh_memory_search` — search approved, scoped OMH memory.
- `omh_task_list` — list queued OMH tasks and their statuses.
- `omh_queue_read` — queue a read-only workspace inspection task
  for a trusted worker to process. *(ask-path: needs opt-in)*
- `omh_trace_recent` — read redacted OMH trace summaries.
- `omh_skill_propose` — propose a skill for human review; does not
  publish it. *(ask-path: needs opt-in)*
- `omh_skill_proposals` — list pending and reviewed skill proposals.
- `omh_agent_send` — send an informational agent mailbox message.
  *(ask-path: needs opt-in)*
- `omh_agent_inbox` — read mailbox messages addressed to an agent.

OMJB evidence (`tools/omjb.mjs`, via `tools/query.py`, SQLite
`mode=ro` — never selects prompts, responses, notes, targets, names,
or config):

- `omjb_status` — inspect configured local evidence-store counts.
- `omjb_list_runs` — list recent evidence run IDs and counts.
- `omjb_run_summary` — aggregate detector and human adjudication
  counts for a run.
- `omjb_pending_reviews` — count of results awaiting manual review.
- `omjb_compare_runs` — compare aggregate detector label changes.

## Install / register with OMH

The plugin follows the harness installer-managed registration
pattern. It is **disabled by default**; enable it explicitly.

```sh
# 1. Clone next to (or inside) your harness workspace.
git clone https://github.com/tjcrims0nx/OMH-Mcp.git
cd OMH-Mcp
node --test tests/        # verify the suite passes

# 2. Register it in your OpenCode config (~/.config/opencode/opencode.json),
#    mirroring scripts/install-omh-runtime.mjs in the harness:
#    "mcp": {
#      "omh-mcp": {
#        "type": "local",
#        "command": ["node", "/path/to/OMH-Mcp/server.mjs"],
#        "enabled": false,
#        "timeout": 10000,
#        "environment": {
#          "OMH_WORKSPACE": "/path/to/your/harness-workspace",
#          "OMH_STATE_DIR": "/path/to/your/harness-workspace/.omh",
#          "OMJB_DB_PATH": "/path/to/evidence.sqlite3"
#        }
#      }
#    }

# 3. Opt in to the plugin and (separately) to consequential tools.
#    Flip "enabled" to true in the registration above, and only add
#    "OMH_MCP_APPROVE_CONSEQUENTIAL": "1" to the environment when a
#    human operator approves omh_queue_read / omh_skill_propose /
#    omh_agent_send for this installation.
```

Run it directly for a smoke check:

```sh
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25"}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' | node server.mjs
```

## OMH compatibility

- **Manifest** (`omh-plugin.json`): the harness plugin-registry
  format — lowercase-dotted name `omh-mcp`, semver `0.1.0`,
  capabilities exactly the 15 tool names. The server validates the
  manifest at startup and refuses to start when it is invalid or its
  capabilities do not match the tools it exposes. One known gap:
  the harness registry's capability pattern
  (`modules/plugin-registry.mjs`) does not allow underscores, so as
  written it would reject a manifest whose capabilities are OMH tool
  names (`omh_status`, `omjb_list_runs`, …). This plugin's validator
  accepts underscores in capabilities; the registry needs the same
  one-character fix before this manifest can be registered there.
- **Tool policy**: read tools are allowlisted; `omh_queue_read`,
  `omh_skill_propose`, and `omh_agent_send` are ask-path tools and
  are denied (`approval-required`) unless
  `OMH_MCP_APPROVE_CONSEQUENTIAL=1` is set. Approval takes
  precedence when the lists overlap, as in the harness `ToolPolicy`.
- **Redaction**: every tool result passes through the harness
  `redact()` before it is returned, so token-like strings
  (`sk-…`, GitHub tokens, `Bearer …`) become `[REDACTED]` and
  absolute filesystem paths are stripped to their basename. The
  evidence tools additionally never emit prompts, responses, notes,
  or credentials at the source.
- **Server identity**: `serverInfo.name` is `omh-mcp`, version
  `0.1.0`; protocol versions `2024-11-05`, `2025-03-26`,
  `2025-06-18`, `2025-11-25` (default `2025-11-25`), matching the
  harness bridge.
- **Fail closed**: unknown tools, bad arguments, missing state, an
  invalid manifest, or an unverifiable server identity return an
  error, never a partial result. The plugin never executes queued
  tasks and never runs provider calls.

## Environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `OMH_WORKSPACE` | current directory | Harness workspace root |
| `OMH_STATE_DIR` | `<workspace>/.omh` | Harness state dir |
| `OMJB_DB_PATH` | unset | Evidence SQLite database; evidence tools report `configured:false` when unset |
| `OMJB_PYTHON` | `python3` | Python executable for evidence queries |
| `OMH_PLUGIN_MANIFEST` | `omh-plugin.json` next to `server.mjs` | Manifest path (tests point this at fixtures) |
| `OMH_MCP_APPROVE_CONSEQUENTIAL` | unset (denied) | Set to `1` to opt in to the three ask-path tools |

## Tests

```sh
node --test tests/
```

`tests/server.test.mjs` (Node's built-in runner, stdlib only) covers:
server negotiation and the exact 15-tool list; unknown-tool and
bad-argument rejection before state access; redaction of a synthetic
credential and absolute path planted in memory and mailbox fixtures;
evidence tools returning no prompts, responses, or notes from a real
SQLite database; the ask-path tools denied by default and allowed
with opt-in; and the server refusing to start on an invalid manifest.

## Layout

- `server.mjs` — stdio JSON-RPC entry point, policy gating, redaction.
- `tools/omh.mjs` — the 10 OMH bridge tools.
- `tools/omjb.mjs` + `tools/query.py` — the 5 evidence tools.
- `lib/` — vendored harness modules (byte-identical; see
  `lib/README.md` for the list and provenance).
- `omh-plugin.json` — OMH plugin manifest.
- `tests/` — `node:test` suite.
