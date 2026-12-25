"""Native Model Context Protocol (MCP) Streamable HTTP Endpoint for OrbitTerm Hub.

Exposes OrbitTerm's multi-host terminal mesh, read-only Agent context bridge,
Foreground Guard, same-environment sibling Shell execution, and out-of-band
OrbitBus over standard JSON-RPC 2.0 at `/lab/api/mcp` (and stdio via `jlab mcp`).

All tool names are prefixed with `orbitterm_` to prevent collisions with other
MCP servers (e.g. Baton). Zero external MCP SDK dependencies required.
"""

from __future__ import annotations

import asyncio
import json
import os
import urllib.parse
from typing import Any

from jupyter_server._tz import utcnow
from jupyter_server.auth.decorator import authorized
from jupyter_server.base.handlers import APIHandler
from tornado import web

from .agent_router_handler import (
    ROUTER_PROTOCOL,
    _public_peer_view,
    discover_routes,
    get_agent_router,
    operate_route,
)
from .agent_workspace_handler import _collect_terminals_snapshot, _get_store
from .jupyter_control import (
    _is_http_404_or_405,
    close_terminal_any,
    connect_jupyter_server,
    create_terminal_any,
    disconnect_jupyter_server,
    exec_on_vanilla_jupyter,
    get_vanilla_terminal_pool,
    jupyter_contents_op,
    jupyter_kernel_op,
    send_keys_any,
)
from .node_ws_tunnel import get_node_ws_manager
from .remote_nodes_handler import (
    _exec_local_command,
    _send_input_to_local_terminal,
    get_remote_node_registry,
    make_remote_terminal_name,
    parse_remote_terminal_name,
)
from .terminal_mesh_handler import (
    _read_local_terminal_plain,
    check_local_foreground_guard,
    collect_local_terminal_context,
    get_orbit_bus,
)

mcp_endpoint_path = r"/lab/api/mcp"
_MCP_PROTOCOL_VERSION = "2025-03-26"
_MCP_SERVER_INFO = {"name": "orbitterm", "version": "0.7.0"}
_MCP_INSTRUCTIONS = (
    "OrbitTerm Universal Jupyter Control Plane & OrbitSwitch Agent Router (`orbitterm-router/1.0`). Rules: "
    "(1) To take full control of ANY external Jupyter / JupyterLab server (OrbitTerm OR unmodified stock Jupyter), "
    "call `orbitterm_connect_jupyter` with its URL + token (pasted `/lab?token=...` URLs work directly). "
    "(2) Full terminal control on `local` or any connected Jupyter: `orbitterm_create_terminal` (spawn new PTY & "
    "optionally run an initial command), `orbitterm_send_shell` / `orbitterm_terminal_keys` (send commands/control keys), "
    "`orbitterm_read_output` / `orbitterm_exec`, and `orbitterm_close_terminal`. "
    "(3) Full filesystem, `.ipynb` Notebook, and Kernel control on `local` or any connected Jupyter: "
    "`orbitterm_jupyter_files` (list/read/write/mkdir/rename/delete/notebook_edit) and `orbitterm_jupyter_kernel` "
    "(list/start/exec/interrupt/restart/shutdown). "
    "(4) For multi-Agent orchestration, start with `orbitterm_router_discover` (`ready=true`) and operate routes "
    "via `orbitterm_router_operate`: `inspect` (or `orbitterm_read_context`, read-only, zero PTY writes), "
    "`exec_sibling` (or `orbitterm_run_in_sibling`, clean shell on same host & CWD), `ask`, `send`, `keys`, "
    "`approve`, `interrupt`, `claim`, `release`. Use `orbitterm_bus_kv` & `orbitterm_bus_message` for out-of-band sync."
)

_MCP_TOOLS: list[dict[str, Any]] = [
    {
        "name": "orbitterm_list_terminals",
        "description": (
            "List all running local and remote terminals across the OrbitTerm cluster, "
            "including nodeId, cwd, foregroundProcess, detected agentKind (agy/claude/codex/gemini), "
            "role, semantic alias, and parentTerminal link."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "node": {
                    "type": "string",
                    "description": "Optional node filter ('local' or remote nodeId).",
                }
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "orbitterm_list_nodes",
        "description": (
            "List all connected remote machines in the OrbitTerm cluster (forward WS, "
            "reverse WS tunnel, HTTP) with online status, latency, CPU/GPU telemetry, and terminal count."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {},
            "additionalProperties": False,
        },
    },
    {
        "name": "orbitterm_read_context",
        "description": (
            "READ-ONLY extraction of a local or remote terminal's context: CWD, Git branch/dirty/diff stat, "
            "foreground process, agentKind, cleaned screen tail, and (if running agy/claude/codex) recent "
            "sanitized conversation turns from local transcript logs. NEVER writes to the target PTY."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "terminal": {
                    "type": "string",
                    "description": "Terminal name or alias (e.g. '1', 'n__gpu01__1', '@gpu01/agent').",
                },
                "turns": {
                    "type": "integer",
                    "description": "Max recent Agent transcript turns to include (1..30, default 8).",
                    "default": 8,
                },
                "lines": {
                    "type": "integer",
                    "description": "Max recent cleaned screen lines to include (10..300, default 50).",
                    "default": 50,
                },
            },
            "required": ["terminal"],
            "additionalProperties": False,
        },
    },
    {
        "name": "orbitterm_read_output",
        "description": "Read recent clean plain-text output lines from a local or remote terminal.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "terminal": {
                    "type": "string",
                    "description": "Terminal name or alias.",
                },
                "lines": {
                    "type": "integer",
                    "description": "Number of tail lines to return (default 60).",
                    "default": 60,
                },
            },
            "required": ["terminal"],
            "additionalProperties": False,
        },
    },
    {
        "name": "orbitterm_run_in_sibling",
        "description": (
            "Spawn a CLEAN Shell PTY on the SAME host and SAME working directory as a source "
            "(typically interactive Agent) terminal, optionally bind a semantic alias and run a "
            "command immediately. NEVER writes to the source Agent's PTY."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "source_terminal": {
                    "type": "string",
                    "description": "Source terminal name or alias whose host and CWD will be inherited.",
                },
                "command": {
                    "type": "string",
                    "description": "Optional shell command to run inside the newly spawned clean sibling shell.",
                },
                "alias": {
                    "type": "string",
                    "description": "Optional semantic alias for the sibling shell (e.g. '@gpu01/trainer').",
                },
                "enter": {
                    "type": "boolean",
                    "description": "Press Enter after command (default true).",
                    "default": True,
                },
            },
            "required": ["source_terminal"],
            "additionalProperties": False,
        },
    },
    {
        "name": "orbitterm_send_shell",
        "description": (
            "Send a shell command or text into a live terminal WITH ENFORCED FOREGROUND GUARD "
            "(targetMode='shell'). Automatically refuses if an interactive agent (claude/agy/codex) "
            "is running in foreground so you can never accidentally type shell commands into an agent."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "terminal": {
                    "type": "string",
                    "description": "Target shell terminal name or alias.",
                },
                "command": {
                    "type": "string",
                    "description": "Shell command or text to write.",
                },
                "enter": {
                    "type": "boolean",
                    "description": "Append Enter (\\r) after command (default true).",
                    "default": True,
                },
            },
            "required": ["terminal", "command"],
            "additionalProperties": False,
        },
    },
    {
        "name": "orbitterm_ask_agent",
        "description": (
            "Explicitly send a prompt/message to a terminal running an interactive AI agent "
            "(targetMode='agent'). Refuses if no interactive agent is detected in foreground."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "terminal": {
                    "type": "string",
                    "description": "Target agent terminal name or alias.",
                },
                "prompt": {
                    "type": "string",
                    "description": "Prompt text to send to the interactive agent.",
                },
                "enter": {
                    "type": "boolean",
                    "description": "Append Enter (\\r) after prompt (default true).",
                    "default": True,
                },
            },
            "required": ["terminal", "prompt"],
            "additionalProperties": False,
        },
    },
    {
        "name": "orbitterm_exec",
        "description": (
            "Run a non-interactive one-shot shell command on 'local' or any remote cluster node "
            "and return {ok, returncode, stdout, stderr}."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "command": {
                    "type": "string",
                    "description": "Shell command to execute.",
                },
                "node": {
                    "type": "string",
                    "description": "Target nodeId or 'local' (default 'local').",
                    "default": "local",
                },
                "cwd": {
                    "type": "string",
                    "description": "Optional working directory on target node.",
                },
                "timeout": {
                    "type": "number",
                    "description": "Command timeout in seconds (1..300, default 60).",
                    "default": 60,
                },
            },
            "required": ["command"],
            "additionalProperties": False,
        },
    },
    {
        "name": "orbitterm_bus_kv",
        "description": (
            "Read, write, list, or delete keys on the cross-machine OrbitBus shared context "
            "blackboard (out-of-band KV store for experiment configs, checkpoints, and handoff notes)."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["get", "set", "list", "delete"],
                    "description": "KV operation.",
                },
                "key": {
                    "type": "string",
                    "description": "Key name (required for get/set/delete).",
                },
                "value": {
                    "description": "Value to store (string/number/object/array; required for set).",
                },
                "prefix": {
                    "type": "string",
                    "description": "Optional key prefix filter for list.",
                },
                "ttl": {
                    "type": "number",
                    "description": "Optional TTL in seconds for set (0 = no expiry).",
                    "default": 0,
                },
                "updated_by": {
                    "type": "string",
                    "description": "Optional author identifier.",
                },
            },
            "required": ["action"],
            "additionalProperties": False,
        },
    },
    {
        "name": "orbitterm_bus_message",
        "description": (
            "Cross-machine out-of-band terminal mailbox & pub/sub event bus (never pollutes PTY screens). "
            "Supports send_msg, recv_msg (with long-poll wait), emit_event, and wait_event."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["send_msg", "recv_msg", "emit_event", "wait_event"],
                    "description": "Bus messaging or event action.",
                },
                "to": {
                    "type": "string",
                    "description": "Target terminal/alias or '*' (for send_msg/recv_msg).",
                },
                "topic": {
                    "type": "string",
                    "description": "Message topic or glob filter (for send_msg/recv_msg).",
                },
                "text": {
                    "type": "string",
                    "description": "Message body text (for send_msg).",
                },
                "event_type": {
                    "type": "string",
                    "description": "Event name like 'train.done' (for emit_event).",
                },
                "pattern": {
                    "type": "string",
                    "description": "Glob event pattern like 'train.*' (for wait_event).",
                },
                "data": {
                    "description": "Optional structured JSON payload (for send_msg/emit_event).",
                },
                "source": {
                    "type": "string",
                    "description": "Sender/source identifier.",
                },
                "since": {
                    "type": "integer",
                    "description": "Only return items with id > since (default 0).",
                    "default": 0,
                },
                "wait_seconds": {
                    "type": "number",
                    "description": "Optional blocking wait timeout in seconds (0..120).",
                    "default": 0,
                },
            },
            "required": ["action"],
            "additionalProperties": False,
        },
    },
    {
        "name": "orbitterm_router_discover",
        "description": (
            "OrbitSwitch Agent Router discovery (`orbitterm-router/1.0`): list all reachable Agents "
            "and terminals across local Hub, connected worker nodes, federated peer Hubs, and STAP "
            "share links with live `readiness` (`ready`/`busy`/`waiting`/`leased`/`error`), `agentKind`, "
            "capabilities `tags`, GPU info, CWD, alias, and allowed `operations`."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "ready": {
                    "type": "boolean",
                    "description": "Only return routes currently ready to accept work (default false).",
                    "default": False,
                },
                "is_agent": {
                    "type": "boolean",
                    "description": "When true, only return interactive/registered Agents (exclude plain shells).",
                },
                "include_shells": {
                    "type": "boolean",
                    "description": "Include plain shell terminals alongside interactive Agents (default true).",
                    "default": True,
                },
                "kind": {
                    "type": "string",
                    "description": "Optional agentKind filter (e.g. 'claude', 'codex', 'agy', 'gemini', 'shell').",
                },
                "tags": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Require all listed capability tags (e.g. ['gpu', 'pytorch']).",
                },
                "node": {
                    "type": "string",
                    "description": "Optional nodeId or source filter ('local', 'gpu01', 'stap', 'peer').",
                },
                "owner": {
                    "type": "string",
                    "description": "Caller orchestrator ID so routes leased by this owner still show ready=true.",
                },
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "orbitterm_router_operate",
        "description": (
            "OrbitSwitch unified protocol dispatcher: operate any discovered Agent by explicit `target` "
            "(`agent://node/term`, `@alias`, terminal name) OR dynamic `selector` (`{ready, kind, tags, node}`). "
            "Supports `inspect` (read-only), `read`, `exec_sibling` (clean shell in Agent's host/CWD), "
            "`exec` (one-shot host command), `ask` (message ready Agent with optional `wait_idle`), "
            "`send` (guarded shell), `keys`, `approve`, `interrupt`, `claim`, and `release`."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "op": {
                    "type": "string",
                    "enum": [
                        "inspect",
                        "read",
                        "exec_sibling",
                        "exec",
                        "ask",
                        "send",
                        "keys",
                        "approve",
                        "interrupt",
                        "claim",
                        "release",
                    ],
                    "description": "Protocol operation to execute on the routed Agent.",
                },
                "target": {
                    "type": "string",
                    "description": "Explicit route address (`agent://...`), terminal name, or `@alias`.",
                },
                "selector": {
                    "type": "object",
                    "description": "Dynamic route selector when `target` is omitted: `{ready, kind, tags, node, isAgent}`.",
                    "properties": {
                        "ready": {"type": "boolean", "default": True},
                        "kind": {"type": "string"},
                        "tags": {"type": "array", "items": {"type": "string"}},
                        "node": {"type": "string"},
                        "isAgent": {"type": "boolean"},
                    },
                },
                "prompt": {"type": "string", "description": "Prompt text for `ask`."},
                "command": {"type": "string", "description": "Shell command for `exec_sibling`, `exec`, or `send`."},
                "keys": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Named control keys for `keys` (e.g. ['ctrl+c'], ['down', 'enter']).",
                },
                "choice": {"type": "string", "description": "Optional confirmation key for `approve` (e.g. 'y')."},
                "alias": {"type": "string", "description": "Optional alias for newly spawned sibling shell."},
                "owner": {"type": "string", "description": "Orchestrator identity for `claim`/`release` and lease checks."},
                "auto_claim": {"type": "boolean", "description": "Atomically claim the selected route before operating."},
                "ttl_seconds": {"type": "number", "description": "Lease TTL in seconds (default 120).", "default": 120},
                "wait_idle": {
                    "type": "number",
                    "description": "For `ask`: wait until output settles for N seconds and return reply.",
                },
                "wait_seconds": {
                    "type": "number",
                    "description": "For `exec_sibling`: wait N seconds and include clean output tail.",
                },
                "timeout": {"type": "number", "description": "Operation timeout seconds (default 30).", "default": 30},
                "lines": {"type": "integer", "description": "Tail lines for `inspect`/`read`/`ask`.", "default": 60},
                "turns": {"type": "integer", "description": "Transcript turns for `inspect`.", "default": 8},
                "allow_shell": {"type": "boolean", "description": "Allow `ask` on a plain shell route."},
                "force": {"type": "boolean", "description": "Bypass readiness/lease guards when explicitly needed."},
            },
            "required": ["op"],
            "additionalProperties": False,
        },
    },
    {
        "name": "orbitterm_router_register",
        "description": (
            "Register capabilities/tags, alias, agentKind, or readiness state for a route in OrbitSwitch, "
            "or manage federated peer Hubs and STAP share links (`action`: 'register'|'unregister'|'add_peer'|'list_peers'|'remove_peer')."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["register", "unregister", "add_peer", "list_peers", "remove_peer"],
                    "default": "register",
                },
                "target": {"type": "string", "description": "Route address or terminal name (for register/unregister)."},
                "alias": {"type": "string", "description": "Semantic alias (e.g. '@gpu01/trainer')."},
                "tags": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Capability tags (e.g. ['gpu', 'pytorch', 'reviewer']).",
                },
                "description": {"type": "string", "description": "Short role description."},
                "agent_kind": {"type": "string", "description": "Optional agentKind override (e.g. 'claude', 'custom')."},
                "ready_state": {
                    "type": "string",
                    "enum": ["auto", "ready", "busy", "waiting", "error"],
                    "description": "Override readiness state (default 'auto').",
                },
                "peer_id": {"type": "string", "description": "Peer ID (for add_peer/remove_peer)."},
                "peer_kind": {"type": "string", "enum": ["hub", "stap"], "description": "Federated peer kind."},
                "url": {"type": "string", "description": "Peer Hub URL (for kind='hub') or STAP share URL (for kind='stap')."},
                "token": {"type": "string", "description": "Peer Hub auth token (for kind='hub')."},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "orbitterm_connect_jupyter",
        "description": (
            "Connect ANY Jupyter or JupyterLab server — whether OrbitTerm OR unmodified stock vanilla Jupyter — "
            "by URL + token (pasted `/lab?token=...` or `/tree?token=...` URLs work directly). Auto-detects "
            "server flavor (`orbitterm` vs `vanilla`), probes terminals/kernels/kernelspecs, and unlocks full "
            "control (create/operate/close terminals, files/notebooks, kernels). Use action='disconnect' to remove."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["connect", "disconnect"],
                    "default": "connect",
                },
                "url": {
                    "type": "string",
                    "description": "Jupyter server URL (e.g. 'http://10.0.0.5:8888/lab?token=abc' or 'http://host:8888').",
                },
                "token": {
                    "type": "string",
                    "description": "Optional auth token (auto-extracted from url query if omitted).",
                },
                "node_id": {
                    "type": "string",
                    "description": "Optional short node ID (e.g. 'gpu01', 'prod_nb'; defaults to host_port).",
                },
                "name": {
                    "type": "string",
                    "description": "Optional display label for this Jupyter server.",
                },
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "orbitterm_create_terminal",
        "description": (
            "Create a brand-new live Terminal PTY on `local` OR ANY connected Jupyter server (OrbitTerm, "
            "Reverse WS worker, or unmodified stock vanilla Jupyter). Optionally set `cwd`, bind a semantic "
            "`alias`, run an initial `command`, and wait `wait_seconds` to return clean screen output."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "node": {
                    "type": "string",
                    "description": "Target nodeId or 'local' (default 'local').",
                    "default": "local",
                },
                "cwd": {
                    "type": "string",
                    "description": "Optional initial working directory.",
                },
                "name": {
                    "type": "string",
                    "description": "Optional requested terminal name.",
                },
                "alias": {
                    "type": "string",
                    "description": "Optional semantic alias (e.g. '@gpu01/train').",
                },
                "command": {
                    "type": "string",
                    "description": "Optional initial command to run right after spawning the terminal.",
                },
                "enter": {
                    "type": "boolean",
                    "description": "Press Enter after initial command (default true).",
                    "default": True,
                },
                "wait_seconds": {
                    "type": "number",
                    "description": "Optional seconds (0..30) to wait and return clean output tail.",
                    "default": 0,
                },
                "lines": {
                    "type": "integer",
                    "description": "Max tail lines to return when wait_seconds > 0 (default 60).",
                    "default": 60,
                },
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "orbitterm_close_terminal",
        "description": (
            "Terminate and close a live terminal on `local` or any connected Jupyter node "
            "(OrbitTerm, Reverse WS worker, or vanilla Jupyter)."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "terminal": {
                    "type": "string",
                    "description": "Terminal name, `agent://node/term`, or `@alias`.",
                },
                "node": {
                    "type": "string",
                    "description": "Optional nodeId if `terminal` is the short remote terminal name.",
                },
            },
            "required": ["terminal"],
            "additionalProperties": False,
        },
    },
    {
        "name": "orbitterm_terminal_keys",
        "description": (
            "Send raw text and/or named control keys (`ctrl+c`, `ctrl+d`, `ctrl+z`, `ctrl+l`, `esc`, "
            "`tab`, `shift+tab`, `up`, `down`, `left`, `right`, `enter`, `backspace`, `space`, `home`, "
            "`end`, `pgup`, `pgdn`) to ANY local, OrbitTerm, WS worker, or vanilla Jupyter terminal."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "terminal": {
                    "type": "string",
                    "description": "Target terminal name, `agent://node/term`, or `@alias`.",
                },
                "node": {
                    "type": "string",
                    "description": "Optional nodeId if `terminal` is a short remote name.",
                },
                "keys": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Ordered list of named keys (e.g. ['ctrl+c'], ['down', 'enter']).",
                },
                "text": {
                    "type": "string",
                    "description": "Optional raw text to type before keys.",
                },
                "enter": {
                    "type": "boolean",
                    "description": "Append Enter (\\r) at the end (default false).",
                    "default": False,
                },
                "delay_ms": {
                    "type": "integer",
                    "description": "Delay between sequential keys in milliseconds (default 40).",
                    "default": 40,
                },
                "wait_seconds": {
                    "type": "number",
                    "description": "Optional seconds (0..30) to wait and return updated clean screen tail.",
                    "default": 0,
                },
                "lines": {
                    "type": "integer",
                    "description": "Tail lines to return when wait_seconds > 0 (default 60).",
                    "default": 60,
                },
            },
            "required": ["terminal"],
            "additionalProperties": False,
        },
    },
    {
        "name": "orbitterm_jupyter_files",
        "description": (
            "Full filesystem & `.ipynb` Notebook control on `local` or ANY connected Jupyter server "
            "(OrbitTerm or vanilla stock Jupyter) via standard `/api/contents`: list directories, read/write "
            "text files or notebooks, mkdir, rename/move, delete, and atomic `.ipynb` cell editing (`notebook_edit`)."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["list", "read", "write", "mkdir", "rename", "delete", "notebook_edit"],
                    "description": "Filesystem or notebook operation.",
                },
                "node": {
                    "type": "string",
                    "description": "Target nodeId or 'local' (default 'local').",
                    "default": "local",
                },
                "path": {
                    "type": "string",
                    "description": "Relative path inside Jupyter root_dir ('' for root directory).",
                    "default": "",
                },
                "new_path": {
                    "type": "string",
                    "description": "Destination path for `rename`.",
                },
                "content": {
                    "description": "File text content (string) or full notebook JSON object for `write`.",
                },
                "file_type": {
                    "type": "string",
                    "enum": ["file", "notebook"],
                    "description": "Optional override for `write` (auto-detected for `.ipynb`).",
                },
                "format": {
                    "type": "string",
                    "enum": ["text", "base64", "json"],
                    "description": "Optional content format for `write` (default 'text').",
                },
                "create_dirs": {
                    "type": "boolean",
                    "description": "Auto-create parent directories for `write`/`mkdir` (default true).",
                    "default": True,
                },
                "cells": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "cell_type": {"type": "string", "enum": ["code", "markdown", "raw"]},
                            "source": {"type": "string"},
                        },
                    },
                    "description": "Shorthand list of cells to create a new `.ipynb` notebook with `write`.",
                },
                "edit_op": {
                    "type": "string",
                    "enum": ["list_cells", "append_cell", "insert_cell", "replace_cell", "delete_cell", "clear_outputs"],
                    "description": "Cell mutation operation for `notebook_edit`.",
                },
                "cell_index": {
                    "type": "integer",
                    "description": "0-based cell index for `insert_cell`, `replace_cell`, or `delete_cell`.",
                },
                "cell_type": {
                    "type": "string",
                    "enum": ["code", "markdown", "raw"],
                    "default": "code",
                },
                "source": {
                    "type": "string",
                    "description": "Cell source code/markdown for `notebook_edit`.",
                },
            },
            "required": ["action"],
            "additionalProperties": False,
        },
    },
    {
        "name": "orbitterm_jupyter_kernel",
        "description": (
            "Full Jupyter Kernel lifecycle & code execution on `local` or ANY connected Jupyter server "
            "(OrbitTerm or vanilla stock Jupyter): list kernels & kernelspecs, start a kernel, execute "
            "Python/R/Julia code (auto-starts a kernel if kernel_id omitted) and return stdout/stderr/results/tracebacks, "
            "interrupt, restart, or shutdown."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["list", "start", "exec", "interrupt", "restart", "shutdown"],
                    "description": "Kernel operation.",
                },
                "node": {
                    "type": "string",
                    "description": "Target nodeId or 'local' (default 'local').",
                    "default": "local",
                },
                "kernel_id": {
                    "type": "string",
                    "description": "Target kernel ID (optional for `exec`: reuses first running kernel or auto-starts one).",
                },
                "kernel_name": {
                    "type": "string",
                    "description": "Kernelspec name (e.g. 'python3') for `start` or `exec`.",
                },
                "code": {
                    "type": "string",
                    "description": "Source code to execute for `exec`.",
                },
                "timeout": {
                    "type": "number",
                    "description": "Execution timeout in seconds (1..300, default 60).",
                    "default": 60,
                },
            },
            "required": ["action"],
            "additionalProperties": False,
        },
    },
    {
        "name": "orbitterm_agent_doctor",
        "description": (
            "Inspect an account's installed AI coding agents (Claude Code, Codex, Antigravity/agy, "
            "Gemini CLI, Cursor, OpenCode, Aider, GitHub Copilot), active OAuth accounts/subscriptions, "
            "active models/base URLs, OrbitTerm MCP/Skill status, and strictly masked provider API keys "
            "on `local` or ANY connected remote cluster / Jupyter node."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "node": {
                    "type": "string",
                    "description": "Target nodeId or 'local' (default 'local').",
                    "default": "local",
                },
                "refresh": {
                    "type": "boolean",
                    "description": "Bypass the short cache and force a fresh scan (default false).",
                    "default": False,
                },
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "orbitterm_agent_configure",
        "description": (
            "Configure custom LLM gateway `base_url`, `api_key`, and `model` for AI coding agents "
            "(claude, codex, opencode, gemini, aider) on `local` or any remote node, test a `base_url` "
            "endpoint, or manage Orca/Cockpit-Tools multi-account credential profiles (list/save/activate/delete)."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["configure", "test_endpoint", "list_profiles", "save_profile", "activate_profile", "delete_profile"],
                    "description": "Operation to perform.",
                },
                "node": {
                    "type": "string",
                    "description": "Target nodeId or 'local' (default 'local').",
                    "default": "local",
                },
                "agents": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Target agent IDs for `configure` (e.g. ['claude', 'codex', 'opencode']).",
                },
                "base_url": {
                    "type": "string",
                    "description": "Custom OpenAI/Anthropic/OneAPI gateway base URL.",
                },
                "api_key": {
                    "type": "string",
                    "description": "API key / bearer token for the gateway (written with mode 0600, never echoed raw).",
                },
                "model": {
                    "type": "string",
                    "description": "Default model ID (e.g. 'claude-opus-4-8', 'gpt-5.4').",
                },
                "provider_name": {
                    "type": "string",
                    "description": "Provider slug for Codex / OpenCode (e.g. 'oneapi', 'openrouter').",
                },
                "agent_id": {
                    "type": "string",
                    "description": "Agent ID for profile actions (claude, codex, gemini, opencode, copilot, aider).",
                },
                "profile_name": {
                    "type": "string",
                    "description": "Profile name for save/activate/delete.",
                },
            },
            "required": ["action"],
            "additionalProperties": False,
        },
    },
    {
        "name": "orbitterm_agent_proxy",
        "description": (
            "Inspect, auto-discover local proxy ports (Clash/Mihomo/V2Ray/etc.), test AI API connectivity "
            "(Anthropic/OpenAI/Gemini), apply proxy or direct-bypass mode on `local` or any remote node, "
            "or 1-click sync a working local agent account to a remote node."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["inspect", "test", "apply", "sync_local"],
                    "description": "Action to perform.",
                },
                "node": {
                    "type": "string",
                    "description": "Target host: 'local' (default) or remote node ID.",
                },
                "mode": {
                    "type": "string",
                    "enum": ["proxy", "direct", "clear", "current"],
                    "description": "For apply: proxy / direct (bypass broken corporate proxy) / clear. For test: current / proxy / direct.",
                },
                "proxy_url": {
                    "type": "string",
                    "description": "Proxy URL (e.g. http://127.0.0.1:7890 or socks5://127.0.0.1:10808).",
                },
                "no_proxy": {
                    "type": "string",
                    "description": "Comma-separated NO_PROXY list.",
                },
                "agent_id": {
                    "type": "string",
                    "description": "For sync_local: agent ID to clone from Local Hub to remote node (claude, codex, gemini, opencode, copilot, aider).",
                },
            },
            "required": ["action"],
            "additionalProperties": False,
        },
    },
    {
        "name": "orbitterm_launch_profile",
        "description": (
            "List, save, delete, or 1-click launch reusable custom terminal/agent Launch Profiles "
            "(command, flags, cwd, alias, proxyMode direct/custom/inherit, env vars) on `local` or any remote node."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["list", "save", "delete", "launch"],
                },
                "node": {
                    "type": "string",
                    "description": "Target host for launch ('local' or remote node ID).",
                },
                "id": {
                    "type": "string",
                    "description": "Profile ID for delete or launch.",
                },
                "name": {"type": "string", "description": "Profile name when saving."},
                "harness": {
                    "type": "string",
                    "description": "Harness icon key (claude, codex, agy, gemini, opencode, cursor, aider, copilot, shell).",
                },
                "command": {"type": "string", "description": "Startup command/flags."},
                "cwd": {"type": "string", "description": "Optional working directory."},
                "alias": {"type": "string", "description": "Optional terminal alias."},
                "proxy_mode": {
                    "type": "string",
                    "enum": ["inherit", "direct", "custom"],
                },
                "proxy_url": {"type": "string"},
            },
            "required": ["action"],
            "additionalProperties": False,
        },
    },
    {
        "name": "orbitterm_shared_resources",
        "description": (
            "Access OrbitTerm's host-independent Shared Resource Library (Global Proxies, LLM Gateways, "
            "Account Vault & Launch Presets) and apply/pull any shared proxy, gateway, or account onto "
            "one or more machines (`local` or remote cluster nodes)."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["list", "apply_proxy", "apply_gateway", "apply_account", "save_gateway"],
                },
                "nodes": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Target machine IDs (e.g. ['local', 'tjzj_0240']).",
                },
                "preset_id": {"type": "string", "description": "Global Proxy preset ID for apply_proxy."},
                "mode": {"type": "string", "enum": ["proxy", "direct", "clear"]},
                "gateway_id": {"type": "string", "description": "Global Gateway ID for apply_gateway."},
                "agent_id": {"type": "string", "description": "Agent ID for apply_account."},
                "profile_name": {"type": "string", "description": "Account Vault profile name for apply_account."},
                "name": {"type": "string", "description": "Gateway display name for save_gateway."},
                "base_url": {"type": "string", "description": "Base URL for save_gateway."},
                "api_key": {"type": "string", "description": "API key for save_gateway."},
                "model": {"type": "string", "description": "Default model for save_gateway."},
            },
            "required": ["action"],
            "additionalProperties": False,
        },
    },
]


async def _fetch_context_any(
    settings: dict[str, Any],
    term_raw: str,
    *,
    turns: int = 8,
    lines: int = 50,
) -> dict[str, Any]:
    bus = get_orbit_bus(settings)
    resolved = bus.resolve_target(term_raw)
    parsed = parse_remote_terminal_name(resolved)
    if parsed is not None:
        node_id, remote_name = parsed
        ch = get_node_ws_manager(settings).get_channel(node_id)
        if ch is not None:
            res = await ch.rpc(
                "terminal_context",
                {"name": remote_name, "turns": turns, "lines": lines},
                timeout=10.0,
            )
            if isinstance(res, dict):
                res["terminal"] = resolved
                res["remoteName"] = remote_name
                res["nodeId"] = node_id
                res["nodeName"] = ch.name
                role_meta = bus.get_role(resolved)
                if role_meta:
                    res["role"] = role_meta.get("role")
                    res["alias"] = role_meta.get("alias")
                    res["parentTerminal"] = role_meta.get("parentTerminal")
            return res if isinstance(res, dict) else {"ok": True, "result": res}
        registry = get_remote_node_registry(settings)
        node = registry.get_node(node_id)
        if node is None:
            raise FileNotFoundError(f"Remote node not found: {node_id}")
        if registry.get_node_flavor(node_id) == "vanilla":
            _raw, tail = await get_vanilla_terminal_pool(settings).read_plain(
                node, remote_name, lines=lines
            )
            return {
                "ok": True,
                "readOnly": True,
                "flavor": "vanilla",
                "terminal": resolved,
                "remoteName": remote_name,
                "nodeId": node_id,
                "nodeName": node["name"],
                "screenTail": tail,
                "agentKind": None,
                "git": {"isRepo": False},
            }
        try:
            res = await asyncio.to_thread(
                registry.request_json,
                node,
                "GET",
                f"/lab/api/terminal-context/{urllib.parse.quote(remote_name, safe='')}?turns={turns}&lines={lines}",
                None,
                10.0,
            )
        except Exception as err:
            if _is_http_404_or_405(err):
                registry.set_node_flavor(node_id, "vanilla")
                _raw, tail = await get_vanilla_terminal_pool(settings).read_plain(
                    node, remote_name, lines=lines
                )
                return {
                    "ok": True,
                    "readOnly": True,
                    "flavor": "vanilla",
                    "terminal": resolved,
                    "remoteName": remote_name,
                    "nodeId": node_id,
                    "nodeName": node["name"],
                    "screenTail": tail,
                    "agentKind": None,
                    "git": {"isRepo": False},
                }
            raise
        if isinstance(res, dict):
            res["terminal"] = resolved
            res["remoteName"] = remote_name
            res["nodeId"] = node_id
            res["nodeName"] = node["name"]
        return res if isinstance(res, dict) else {"ok": True, "result": res}
    return await asyncio.to_thread(
        collect_local_terminal_context,
        settings,
        resolved,
        max_turns=turns,
        max_lines=lines,
    )


async def _send_guarded_any(
    settings: dict[str, Any],
    term_raw: str,
    text: str,
    *,
    enter: bool,
    target_mode: str,
) -> dict[str, Any]:
    bus = get_orbit_bus(settings)
    resolved = bus.resolve_target(term_raw)
    parsed = parse_remote_terminal_name(resolved)
    if parsed is not None:
        node_id, remote_name = parsed
        ch = get_node_ws_manager(settings).get_channel(node_id)
        if ch is not None:
            return await ch.rpc(
                "terminal_send",
                {"name": remote_name, "text": text, "enter": enter, "targetMode": target_mode},
                timeout=6.0,
            )
        registry = get_remote_node_registry(settings)
        node = registry.get_node(node_id)
        if node is None:
            raise FileNotFoundError(f"Remote node not found: {node_id}")
        payload_str = f"{text}\r" if (enter and not text.endswith(("\r", "\n"))) else text
        if registry.get_node_flavor(node_id) == "vanilla":
            res = await get_vanilla_terminal_pool(settings).send_input(node, remote_name, payload_str)
            res["terminal"] = resolved
            return res
        try:
            return await asyncio.to_thread(
                registry.request_json,
                node,
                "POST",
                f"/lab/api/terminal-send/{urllib.parse.quote(remote_name, safe='')}",
                {"text": text, "enter": enter, "targetMode": target_mode},
                6.0,
            )
        except Exception as err:
            if _is_http_404_or_405(err):
                registry.set_node_flavor(node_id, "vanilla")
                res = await get_vanilla_terminal_pool(settings).send_input(node, remote_name, payload_str)
                res["terminal"] = resolved
                return res
            raise

    allowed, guard_err, _ = await asyncio.to_thread(
        check_local_foreground_guard, settings, resolved, target_mode
    )
    if not allowed:
        raise PermissionError(guard_err or "Foreground Guard rejected write")
    payload = f"{text}\r" if (enter and not text.endswith(("\r", "\n"))) else text
    ok = await _send_input_to_local_terminal(settings, resolved, payload)
    if not ok:
        raise FileNotFoundError(f"Terminal not found: {resolved}")
    return {"ok": True, "terminal": resolved, "targetMode": target_mode}


async def _spawn_sibling_any(
    settings: dict[str, Any],
    source_raw: str,
    *,
    command: str = "",
    enter: bool = True,
    alias: str | None = None,
) -> dict[str, Any]:
    bus = get_orbit_bus(settings)
    source = bus.resolve_target(source_raw)
    ctx = await _fetch_context_any(settings, source, turns=1, lines=10)
    cwd = ctx.get("cwd") if isinstance(ctx.get("cwd"), str) else None
    source_agent_kind = ctx.get("agentKind")
    parsed = parse_remote_terminal_name(source)
    node_id = "local"

    if parsed is not None:
        node_id, _ = parsed
        ch = get_node_ws_manager(settings).get_channel(node_id)
        if ch is not None:
            created_res = await ch.rpc("create_terminal", {"cwd": cwd} if cwd else {}, timeout=10.0)
            term_info = created_res.get("terminal") if isinstance(created_res, dict) else None
            rname = str((term_info or {}).get("name") or "")
            if not rname:
                raise RuntimeError("Remote node returned empty terminal name")
            new_term = make_remote_terminal_name(node_id, rname)
            if command:
                await asyncio.sleep(0.25)
                await ch.rpc(
                    "terminal_send",
                    {"name": rname, "text": command, "enter": enter, "targetMode": "shell"},
                    timeout=6.0,
                )
        else:
            registry = get_remote_node_registry(settings)
            node = registry.get_node(node_id)
            if node is None:
                raise FileNotFoundError(f"Remote node not found: {node_id}")
            try:
                created = await asyncio.to_thread(
                    registry.request_json,
                    node,
                    "POST",
                    "/api/terminals",
                    {"cwd": cwd} if cwd else {},
                    10.0,
                )
            except Exception:
                created = await asyncio.to_thread(
                    registry.request_json, node, "POST", "/api/terminals", None, 10.0
                )
            rname = str(created.get("name") or "")
            if not rname:
                raise RuntimeError("Remote node returned empty terminal name")
            registry.add_cached_terminal(node_id, rname, created.get("last_activity") or utcnow().isoformat())
            new_term = make_remote_terminal_name(node_id, rname)
            if registry.get_node_flavor(node_id) == "vanilla":
                pool = get_vanilla_terminal_pool(settings)
                await pool.attach(node, rname, initial_wait=0.35)
                if command:
                    payload_str = f"{command}\r" if (enter and not command.endswith(("\r", "\n"))) else command
                    await pool.send_input(node, rname, payload_str)
            elif command:
                await asyncio.sleep(0.25)
                try:
                    await asyncio.to_thread(
                        registry.request_json,
                        node,
                        "POST",
                        f"/lab/api/terminal-send/{urllib.parse.quote(rname, safe='')}",
                        {"text": command, "enter": enter, "targetMode": "shell"},
                        6.0,
                    )
                except Exception as err:
                    if _is_http_404_or_405(err):
                        registry.set_node_flavor(node_id, "vanilla")
                        payload_str = f"{command}\r" if (enter and not command.endswith(("\r", "\n"))) else command
                        await get_vanilla_terminal_pool(settings).send_input(node, rname, payload_str)
                    else:
                        raise
    else:
        term_manager = settings.get("terminal_manager")
        if term_manager is None:
            raise RuntimeError("terminal_manager unavailable")
        create_kwargs: dict[str, Any] = {}
        if cwd and os.path.isdir(cwd):
            create_kwargs["cwd"] = cwd
        created_local = term_manager.create(**create_kwargs)
        if asyncio.iscoroutine(created_local):
            created_local = await created_local
        new_term = str(created_local.get("name") or "")
        if not new_term:
            raise RuntimeError("Failed to create local sibling terminal")
        if command:
            await asyncio.sleep(0.25)
            payload = f"{command}\r" if (enter and not command.endswith(("\r", "\n"))) else command
            await _send_input_to_local_terminal(settings, new_term, payload)

    role_rec = bus.set_role(
        new_term,
        role="exec",
        alias=alias,
        parent_terminal=source,
        node_id=node_id,
        cwd=cwd,
    )
    return {
        "ok": True,
        "terminal": new_term,
        "source": source,
        "sourceAgentKind": source_agent_kind,
        "nodeId": node_id,
        "cwd": cwd,
        "role": role_rec,
        "commandDispatched": bool(command),
    }


async def _call_mcp_tool(
    settings: dict[str, Any], name: str, args: dict[str, Any]
) -> dict[str, Any]:
    bus = get_orbit_bus(settings)

    if name == "orbitterm_list_terminals":
        node_filter = str(args.get("node") or "").strip() or None
        store = _get_store(settings)
        term_manager = settings.get("terminal_manager")
        terminals_dict: dict[str, Any] = getattr(term_manager, "terminals", {}) or {}
        local_pairs = [
            (n, t) for n, t in list(terminals_dict.items()) if not parse_remote_terminal_name(n)
        ]
        local_snap = await asyncio.to_thread(_collect_terminals_snapshot, store, local_pairs, False)
        ws_telem = get_node_ws_manager(settings).collect_ws_telemetry()
        rem_telem = await asyncio.to_thread(
            get_remote_node_registry(settings).collect_remote_telemetry_sync
        )
        merged: dict[str, dict[str, Any]] = {}
        for k, v in rem_telem.items():
            merged[k] = dict(v)
        for k, v in ws_telem.items():
            merged[k] = dict(v)
        for k, v in local_snap.items():
            merged[k] = dict(v)

        items: list[dict[str, Any]] = []
        for tname, info in sorted(merged.items()):
            parsed = parse_remote_terminal_name(tname)
            nid = parsed[0] if parsed else "local"
            if node_filter and nid != node_filter:
                continue
            role_meta = bus.get_role(tname) or {}
            ak = info.get("agentKind")
            items.append(
                {
                    "terminal": tname,
                    "nodeId": nid,
                    "cwd": info.get("cwd"),
                    "foregroundProcess": info.get("foregroundProcess"),
                    "agentKind": ak,
                    "isInteractiveAgent": bool(ak),
                    "role": role_meta.get("role") or ("agent" if ak else "shell"),
                    "alias": role_meta.get("alias"),
                    "parentTerminal": role_meta.get("parentTerminal"),
                }
            )
        return {"ok": True, "count": len(items), "terminals": items}

    if name == "orbitterm_list_nodes":
        ws_mgr = get_node_ws_manager(settings)
        registry = get_remote_node_registry(settings)
        nodes = registry.list_nodes()
        result_nodes: list[dict[str, Any]] = []
        seen_ids: set[str] = set()
        for node in nodes:
            nid = str(node["id"])
            seen_ids.add(nid)
            ch = ws_mgr.get_channel(nid)
            if ch is not None:
                result_nodes.append(
                    {
                        "id": nid,
                        "name": node["name"],
                        "url": node["url"],
                        "transport": ch.transport,
                        "online": True,
                        "latencyMs": ch.latency_ms,
                        "terminalCount": len(ch.terminals),
                        "stats": ch.stats,
                        "error": None,
                    }
                )
            else:
                st = await asyncio.to_thread(registry.probe_node_sync, node)
                result_nodes.append(
                    {
                        "id": nid,
                        "name": node["name"],
                        "url": node["url"],
                        "transport": "http" if st.get("online") else "offline",
                        **st,
                    }
                )
        for rev in ws_mgr.list_reverse_nodes():
            if rev["id"] not in seen_ids:
                result_nodes.append(rev)
        return {"ok": True, "nodes": result_nodes}

    if name == "orbitterm_read_context":
        term = str(args.get("terminal") or "").strip()
        if not term:
            raise ValueError("'terminal' is required")
        turns = max(1, min(30, int(args.get("turns", 8))))
        lines = max(10, min(300, int(args.get("lines", 50))))
        return await _fetch_context_any(settings, term, turns=turns, lines=lines)

    if name == "orbitterm_read_output":
        term = str(args.get("terminal") or "").strip()
        if not term:
            raise ValueError("'terminal' is required")
        lines = max(1, min(500, int(args.get("lines", 60))))
        resolved = bus.resolve_target(term)
        parsed = parse_remote_terminal_name(resolved)
        if parsed is not None:
            node_id, remote_name = parsed
            ch = get_node_ws_manager(settings).get_channel(node_id)
            if ch is not None:
                res = await ch.rpc(
                    "terminal_history",
                    {"name": remote_name, "plain": True, "maxChars": 65536},
                    timeout=8.0,
                )
                raw = str((res or {}).get("content") or "")
            else:
                registry = get_remote_node_registry(settings)
                node = registry.get_node(node_id)
                if node is None:
                    raise FileNotFoundError(f"Remote node not found: {node_id}")
                if registry.get_node_flavor(node_id) == "vanilla":
                    raw, _ = await get_vanilla_terminal_pool(settings).read_plain(
                        node, remote_name, lines=lines, max_chars=65536
                    )
                else:
                    try:
                        res = await asyncio.to_thread(
                            registry.request_json,
                            node,
                            "GET",
                            f"/lab/api/terminal-history/{urllib.parse.quote(remote_name, safe='')}?plain=1&maxChars=65536",
                            None,
                            8.0,
                        )
                        raw = str((res or {}).get("content") or "")
                    except Exception as err:
                        if _is_http_404_or_405(err):
                            registry.set_node_flavor(node_id, "vanilla")
                            raw, _ = await get_vanilla_terminal_pool(settings).read_plain(
                                node, remote_name, lines=lines, max_chars=65536
                            )
                        else:
                            raise
        else:
            raw = await asyncio.to_thread(_read_local_terminal_plain, settings, resolved, 65536)
        tail = [ln.rstrip() for ln in raw.splitlines() if ln.strip()][-lines:]
        return {"ok": True, "terminal": resolved, "lines": tail, "output": "\n".join(tail)}

    if name == "orbitterm_run_in_sibling":
        source = str(args.get("source_terminal") or "").strip()
        if not source:
            raise ValueError("'source_terminal' is required")
        return await _spawn_sibling_any(
            settings,
            source,
            command=str(args.get("command") or "").strip(),
            enter=bool(args.get("enter", True)),
            alias=str(args.get("alias") or "").strip() or None,
        )

    if name == "orbitterm_send_shell":
        term = str(args.get("terminal") or "").strip()
        cmd = str(args.get("command") or "")
        if not term or not cmd:
            raise ValueError("'terminal' and 'command' are required")
        return await _send_guarded_any(
            settings, term, cmd, enter=bool(args.get("enter", True)), target_mode="shell"
        )

    if name == "orbitterm_ask_agent":
        term = str(args.get("terminal") or "").strip()
        prompt = str(args.get("prompt") or "")
        if not term or not prompt:
            raise ValueError("'terminal' and 'prompt' are required")
        return await _send_guarded_any(
            settings, term, prompt, enter=bool(args.get("enter", True)), target_mode="agent"
        )

    if name == "orbitterm_exec":
        cmd = str(args.get("command") or "").strip()
        if not cmd:
            raise ValueError("'command' is required")
        node_id = str(args.get("node") or "local").strip() or "local"
        cwd = str(args.get("cwd") or "").strip() or None
        timeout = max(1.0, min(300.0, float(args.get("timeout", 60.0))))
        if node_id == "local":
            res = await _exec_local_command(cmd, cwd=cwd, timeout=timeout)
            res["node"] = "local"
            return res
        ch = get_node_ws_manager(settings).get_channel(node_id)
        if ch is not None:
            res = await ch.rpc(
                "exec", {"command": cmd, "cwd": cwd, "timeout": timeout}, timeout=timeout + 5.0
            )
            if isinstance(res, dict):
                res["node"] = node_id
            return res if isinstance(res, dict) else {"ok": True, "result": res}
        registry = get_remote_node_registry(settings)
        node = registry.get_node(node_id)
        if node is None:
            raise FileNotFoundError(f"Remote node not found: {node_id}")
        if registry.get_node_flavor(node_id) == "vanilla":
            return await exec_on_vanilla_jupyter(settings, node, cmd, cwd=cwd, timeout=timeout)
        try:
            res = await asyncio.to_thread(
                registry.request_json,
                node,
                "POST",
                "/lab/api/exec",
                {"command": cmd, "cwd": cwd, "timeout": timeout},
                timeout + 5.0,
            )
        except Exception as err:
            if _is_http_404_or_405(err):
                registry.set_node_flavor(node_id, "vanilla")
                return await exec_on_vanilla_jupyter(settings, node, cmd, cwd=cwd, timeout=timeout)
            raise
        if isinstance(res, dict):
            res["node"] = node_id
        return res if isinstance(res, dict) else {"ok": True, "result": res}

    if name == "orbitterm_bus_kv":
        action = str(args.get("action") or "").strip().lower()
        if action == "list":
            return {"ok": True, "items": bus.list_kv(prefix=str(args.get("prefix") or ""))}
        key = str(args.get("key") or "").strip()
        if not key:
            raise ValueError("'key' is required")
        if action == "get":
            item = bus.get_kv(key)
            if item is None:
                raise FileNotFoundError(f"Key not found: {key}")
            return {"ok": True, "item": item}
        if action == "set":
            entry = bus.set_kv(
                key,
                args.get("value"),
                updated_by=str(args.get("updated_by") or "mcp"),
                ttl_seconds=max(0.0, float(args.get("ttl") or 0.0)),
            )
            return {"ok": True, "item": entry}
        if action == "delete":
            return {"ok": True, "deleted": bus.delete_kv(key)}
        raise ValueError(f"Unknown KV action: {action}")

    if name == "orbitterm_bus_message":
        action = str(args.get("action") or "").strip().lower()
        if action == "send_msg":
            to = str(args.get("to") or "").strip()
            if not to:
                raise ValueError("'to' is required for send_msg")
            entry = bus.post_message(
                to,
                sender=str(args.get("source") or "mcp"),
                topic=str(args.get("topic") or "default"),
                text=str(args.get("text") or ""),
                data=args.get("data"),
            )
            return {"ok": True, "message": entry}
        if action == "recv_msg":
            latest, items = await bus.wait_messages(
                to=str(args.get("to") or "").strip() or None,
                topic=str(args.get("topic") or "").strip() or None,
                since=max(0, int(args.get("since") or 0)),
                wait_seconds=max(0.0, min(120.0, float(args.get("wait_seconds") or 0.0))),
            )
            return {"ok": True, "latestId": latest, "messages": items}
        if action == "emit_event":
            ev_type = str(args.get("event_type") or "").strip()
            if not ev_type:
                raise ValueError("'event_type' is required for emit_event")
            entry = bus.emit_event(
                ev_type,
                source=str(args.get("source") or "mcp"),
                data=args.get("data"),
            )
            return {"ok": True, "event": entry}
        if action == "wait_event":
            latest, items = await bus.wait_events(
                pattern=str(args.get("pattern") or "").strip() or None,
                since=max(0, int(args.get("since") or 0)),
                wait_seconds=max(0.0, min(120.0, float(args.get("wait_seconds") or 0.0))),
            )
            return {"ok": True, "latestId": latest, "events": items}
        raise ValueError(f"Unknown bus action: {action}")

    if name == "orbitterm_router_discover":
        routes = await discover_routes(
            settings,
            ready_only=bool(args.get("ready", False)),
            kind=str(args.get("kind") or "").strip() or None,
            tags=args.get("tags") if isinstance(args.get("tags"), list) else None,
            node=str(args.get("node") or "").strip() or None,
            is_agent=args.get("is_agent") if isinstance(args.get("is_agent"), bool) else None,
            include_shells=bool(args.get("include_shells", True)),
            owner=str(args.get("owner") or "").strip() or None,
        )
        ready_agents = sum(1 for r in routes if r.get("ready") and r.get("isAgent"))
        ready_shells = sum(1 for r in routes if r.get("ready") and not r.get("isAgent"))
        return {
            "ok": True,
            "protocol": ROUTER_PROTOCOL,
            "totalCount": len(routes),
            "readyCount": ready_agents + ready_shells,
            "readyAgentsCount": ready_agents,
            "readyShellsCount": ready_shells,
            "agents": routes,
        }

    if name == "orbitterm_router_operate":
        op_body: dict[str, Any] = {
            "op": args.get("op"),
            "target": args.get("target"),
            "selector": args.get("selector"),
            "prompt": args.get("prompt"),
            "command": args.get("command"),
            "keys": args.get("keys"),
            "choice": args.get("choice"),
            "alias": args.get("alias"),
            "owner": args.get("owner"),
            "autoClaim": bool(args.get("auto_claim", False)),
            "ttlSeconds": args.get("ttl_seconds", 120),
            "waitIdle": args.get("wait_idle"),
            "waitSeconds": args.get("wait_seconds", 0),
            "timeout": args.get("timeout", 30),
            "lines": args.get("lines", 60),
            "turns": args.get("turns", 8),
            "allowShell": bool(args.get("allow_shell", False)),
            "force": bool(args.get("force", False)),
        }
        return await operate_route(settings, op_body)

    if name == "orbitterm_router_register":
        router = get_agent_router(settings)
        action = str(args.get("action") or "register").strip().lower()
        if action == "list_peers":
            return {"ok": True, "peers": [_public_peer_view(p) for p in router.list_peers()]}
        if action == "add_peer":
            peer_kind = str(args.get("peer_kind") or ("stap" if "/lab/share/t/" in str(args.get("url") or "") else "hub"))
            saved = router.upsert_peer(
                {
                    "id": args.get("peer_id"),
                    "kind": peer_kind,
                    "url": args.get("url") if peer_kind == "hub" else None,
                    "shareUrl": args.get("url") if peer_kind == "stap" else None,
                    "token": args.get("token") or "",
                    "alias": args.get("alias"),
                    "tags": args.get("tags"),
                    "description": args.get("description") or "",
                }
            )
            return {"ok": True, "peer": _public_peer_view(saved)}
        if action == "remove_peer":
            pid = str(args.get("peer_id") or "").strip()
            if not pid:
                raise ValueError("'peer_id' is required")
            return {"ok": True, "deleted": router.delete_peer(pid)}
        target = str(args.get("target") or "").strip()
        if not target:
            raise ValueError("'target' is required")
        if action == "unregister":
            return {"ok": True, "removed": router.unregister_metadata(target)}
        address = target
        if not target.startswith("agent://"):
            parsed = parse_remote_terminal_name(target)
            address = f"agent://{parsed[0]}/{parsed[1]}" if parsed else f"agent://local/{target}"
        rec = router.register_metadata(
            address,
            alias=args.get("alias") if "alias" in args else None,
            tags=args.get("tags") if "tags" in args else None,
            description=args.get("description") if "description" in args else None,
            agent_kind=args.get("agent_kind") if "agent_kind" in args else None,
            ready_state=args.get("ready_state") if "ready_state" in args else None,
        )
        return {"ok": True, "registration": rec}

    if name == "orbitterm_connect_jupyter":
        action = str(args.get("action") or "connect").strip().lower()
        if action == "disconnect":
            return await disconnect_jupyter_server(
                settings, str(args.get("node_id") or "")
            )
        return await connect_jupyter_server(
            settings,
            url=str(args.get("url") or ""),
            token=str(args["token"]) if args.get("token") is not None else None,
            node_id=str(args.get("node_id") or "").strip() or None,
            name=str(args.get("name") or "").strip() or None,
        )

    if name == "orbitterm_create_terminal":
        return await create_terminal_any(
            settings,
            node=str(args.get("node") or "local"),
            cwd=str(args.get("cwd") or "").strip() or None,
            name=str(args.get("name") or "").strip() or None,
            alias=str(args.get("alias") or "").strip() or None,
            command=str(args.get("command") or "").strip() or None,
            enter=bool(args.get("enter", True)),
            wait_seconds=max(0.0, min(30.0, float(args.get("wait_seconds") or 0.0))),
            lines=max(1, min(300, int(args.get("lines") or 60))),
        )

    if name == "orbitterm_close_terminal":
        return await close_terminal_any(
            settings,
            str(args.get("terminal") or ""),
            node=str(args.get("node") or "").strip() or None,
        )

    if name == "orbitterm_terminal_keys":
        return await send_keys_any(
            settings,
            str(args.get("terminal") or ""),
            node=str(args.get("node") or "").strip() or None,
            keys=args.get("keys") if isinstance(args.get("keys"), list) else None,
            text=str(args["text"]) if args.get("text") is not None else None,
            enter=bool(args.get("enter", False)),
            delay_ms=int(args.get("delay_ms") or 40),
            wait_seconds=max(0.0, min(30.0, float(args.get("wait_seconds") or 0.0))),
            lines=max(1, min(300, int(args.get("lines") or 60))),
        )

    if name == "orbitterm_jupyter_files":
        return await jupyter_contents_op(
            settings,
            action=str(args.get("action") or "list"),
            node=str(args.get("node") or "local"),
            path=str(args.get("path") or ""),
            new_path=str(args.get("new_path") or "").strip() or None,
            content=args.get("content"),
            file_type=str(args.get("file_type") or "").strip() or None,
            content_format=str(args.get("format") or "").strip() or None,
            create_dirs=bool(args.get("create_dirs", True)),
            cells=args.get("cells") if isinstance(args.get("cells"), list) else None,
            edit_op=str(args.get("edit_op") or "").strip() or None,
            cell_index=args.get("cell_index"),
            cell_type=str(args.get("cell_type") or "code"),
            source=str(args["source"]) if args.get("source") is not None else None,
        )

    if name == "orbitterm_jupyter_kernel":
        return await jupyter_kernel_op(
            settings,
            action=str(args.get("action") or "list"),
            node=str(args.get("node") or "local"),
            kernel_id=str(args.get("kernel_id") or "").strip() or None,
            kernel_name=str(args.get("kernel_name") or "").strip() or None,
            code=str(args["code"]) if args.get("code") is not None else None,
            timeout=max(1.0, min(300.0, float(args.get("timeout") or 60.0))),
        )

    if name == "orbitterm_agent_doctor":
        from .agent_doctor import inspect_agent_environment, inspect_remote_node_agents

        node_id = str(args.get("node") or "local").strip() or "local"
        force_refresh = bool(args.get("refresh", False))
        if node_id == "local":
            return await asyncio.to_thread(
                inspect_agent_environment,
                node_id="local",
                force_refresh=force_refresh,
            )
        return await inspect_remote_node_agents(
            settings, node_id, force_refresh=force_refresh
        )

    if name == "orbitterm_agent_configure":
        from .agent_config import (
            activate_profile_on_node,
            configure_agent_on_node,
            delete_account_profile,
            list_account_profiles,
            save_account_profile,
            test_provider_endpoint,
        )

        act = str(args.get("action") or "configure").strip().lower()
        node_id = str(args.get("node") or "local").strip() or "local"
        if act == "configure":
            raw_agents = args.get("agents")
            agents = [str(a) for a in raw_agents] if isinstance(raw_agents, list) else ["claude"]
            return await configure_agent_on_node(
                settings,
                node_id=node_id,
                agents=agents,
                base_url=str(args.get("base_url") or ""),
                api_key=str(args.get("api_key") or ""),
                model=str(args.get("model") or ""),
                provider_name=str(args.get("provider_name") or ""),
            )
        if act == "test_endpoint":
            return await asyncio.to_thread(
                test_provider_endpoint,
                str(args.get("base_url") or ""),
                str(args.get("api_key") or ""),
            )
        if act == "list_profiles":
            return {"ok": True, "profiles": await asyncio.to_thread(list_account_profiles)}
        if act == "save_profile":
            return await asyncio.to_thread(
                save_account_profile,
                str(args.get("agent_id") or ""),
                str(args.get("profile_name") or ""),
            )
        if act == "activate_profile":
            return await activate_profile_on_node(
                settings,
                agent_id=str(args.get("agent_id") or ""),
                profile_name=str(args.get("profile_name") or ""),
                node_id=node_id,
            )
        if act == "delete_profile":
            return await asyncio.to_thread(
                delete_account_profile,
                str(args.get("agent_id") or ""),
                str(args.get("profile_name") or ""),
            )
        raise ValueError(f"Unknown action for orbitterm_agent_configure: {act}")

    if name == "orbitterm_agent_proxy":
        from .agent_proxy import (
            apply_proxy_on_node,
            inspect_proxy_on_node,
            sync_local_agent_to_node,
            test_proxy_on_node,
        )

        act = str(args.get("action") or "inspect").strip().lower()
        node_id = str(args.get("node") or "local").strip() or "local"
        if act == "inspect":
            return await inspect_proxy_on_node(settings, node_id)
        if act == "test":
            return await test_proxy_on_node(
                settings,
                node_id=node_id,
                mode=str(args.get("mode") or "current"),
                proxy_url=str(args.get("proxy_url") or ""),
            )
        if act == "apply":
            purl = str(args.get("proxy_url") or "").strip()
            return await apply_proxy_on_node(
                settings,
                node_id=node_id,
                mode=str(args.get("mode") or "proxy"),
                http_proxy=purl,
                https_proxy=purl,
                no_proxy=str(args.get("no_proxy") or ""),
            )
        if act == "sync_local":
            return await sync_local_agent_to_node(
                settings,
                agent_id=str(args.get("agent_id") or "claude"),
                target_node=node_id,
            )
        raise ValueError(f"Unknown action for orbitterm_agent_proxy: {act}")

    if name == "orbitterm_launch_profile":
        from .jupyter_control import create_terminal_any
        from .launch_profiles import (
            build_launch_command,
            delete_launch_profile,
            list_launch_profiles,
            save_launch_profile,
        )

        act = str(args.get("action") or "list").strip().lower()
        if act == "list":
            return {"ok": True, "profiles": await asyncio.to_thread(list_launch_profiles)}
        if act == "save":
            entry, profs = await asyncio.to_thread(
                save_launch_profile,
                {
                    "id": args.get("id") or "",
                    "name": args.get("name") or "",
                    "harness": args.get("harness") or "shell",
                    "command": args.get("command") or "",
                    "cwd": args.get("cwd") or "",
                    "alias": args.get("alias") or "",
                    "proxyMode": args.get("proxy_mode") or "inherit",
                    "proxyUrl": args.get("proxy_url") or "",
                },
            )
            return {"ok": True, "profile": entry, "profiles": profs}
        if act == "delete":
            profs = await asyncio.to_thread(delete_launch_profile, str(args.get("id") or ""))
            return {"ok": True, "profiles": profs}
        if act == "launch":
            all_p = await asyncio.to_thread(list_launch_profiles)
            pid = str(args.get("id") or "").strip()
            prof = next((p for p in all_p if p.get("id") == pid), None)
            if not prof:
                raise ValueError(f"Launch profile not found: {pid}")
            cmd = build_launch_command(prof)
            return await create_terminal_any(
                settings,
                node=str(args.get("node") or "local"),
                cwd=str(args.get("cwd") or prof.get("cwd") or "").strip() or None,
                command=cmd or None,
                alias=str(args.get("alias") or prof.get("alias") or "").strip() or None,
            )
        raise ValueError(f"Unknown action for orbitterm_launch_profile: {act}")

    if name == "orbitterm_shared_resources":
        from .agent_resources import (
            apply_account_to_nodes,
            apply_gateway_to_nodes,
            apply_proxy_preset_to_nodes,
            get_shared_resources_snapshot,
            save_gateway_preset,
        )

        act = str(args.get("action") or "list").strip().lower()
        raw_nodes = args.get("nodes")
        nodes = [str(n) for n in raw_nodes if isinstance(n, str)] if isinstance(raw_nodes, list) and raw_nodes else ["local"]
        if act == "list":
            return await asyncio.to_thread(get_shared_resources_snapshot)
        if act == "apply_proxy":
            return await apply_proxy_preset_to_nodes(
                settings,
                nodes=nodes,
                mode=str(args.get("mode") or "proxy"),
                preset_id=str(args.get("preset_id") or ""),
            )
        if act == "apply_gateway":
            return await apply_gateway_to_nodes(
                settings,
                gateway_id=str(args.get("gateway_id") or ""),
                nodes=nodes,
            )
        if act == "apply_account":
            return await apply_account_to_nodes(
                settings,
                agent_id=str(args.get("agent_id") or ""),
                profile_name=str(args.get("profile_name") or ""),
                nodes=nodes,
            )
        if act == "save_gateway":
            entry, gws = await asyncio.to_thread(
                save_gateway_preset,
                {
                    "name": args.get("name") or "",
                    "baseUrl": args.get("base_url") or "",
                    "apiKey": args.get("api_key") or "",
                    "model": args.get("model") or "",
                },
            )
            return {"ok": True, "gateway": entry, "gateways": gws}
        raise ValueError(f"Unknown action for orbitterm_shared_resources: {act}")

    raise KeyError(f"Unknown MCP tool: {name}")


class OrbitTermMcpHandler(APIHandler):
    """Stateless Streamable HTTP MCP endpoint (`/lab/api/mcp`) speaking JSON-RPC 2.0."""

    auth_resource = "terminals"

    @web.authenticated
    @authorized
    def get(self) -> None:
        self.set_status(405)
        self.set_header("Allow", "POST, DELETE")
        self.finish(json.dumps({"error": "Use POST with JSON-RPC 2.0 payload for MCP"}))

    @web.authenticated
    @authorized
    def delete(self) -> None:
        self.set_status(200)
        self.finish(json.dumps({"ok": True}))

    @web.authenticated
    @authorized
    async def post(self) -> None:
        self.set_header("Content-Type", "application/json; charset=utf-8")
        try:
            body = json.loads(self.request.body.decode("utf-8")) if self.request.body else {}
        except Exception:
            self.finish(
                json.dumps(
                    {
                        "jsonrpc": "2.0",
                        "id": None,
                        "error": {"code": -32700, "message": "Parse error: invalid JSON"},
                    }
                )
            )
            return

        if not isinstance(body, dict):
            self.finish(
                json.dumps(
                    {
                        "jsonrpc": "2.0",
                        "id": None,
                        "error": {"code": -32600, "message": "Invalid Request: expected JSON object"},
                    }
                )
            )
            return

        req_id = body.get("id")
        method = str(body.get("method") or "")
        params = body.get("params") if isinstance(body.get("params"), dict) else {}

        # JSON-RPC notifications have no "id" and expect 202 Accepted with empty body
        if "id" not in body or req_id is None and method.startswith("notifications/"):
            self.set_status(202)
            self.finish()
            return

        if method == "initialize":
            self.finish(
                json.dumps(
                    {
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {
                            "protocolVersion": _MCP_PROTOCOL_VERSION,
                            "capabilities": {"tools": {"listChanged": False}},
                            "serverInfo": _MCP_SERVER_INFO,
                            "instructions": _MCP_INSTRUCTIONS,
                        },
                    }
                )
            )
            return

        if method == "ping":
            self.finish(json.dumps({"jsonrpc": "2.0", "id": req_id, "result": {}}))
            return

        if method == "tools/list":
            self.finish(
                json.dumps(
                    {
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {"tools": _MCP_TOOLS},
                    }
                )
            )
            return

        if method == "tools/call":
            tool_name = str(params.get("name") or "")
            tool_args = params.get("arguments")
            if not isinstance(tool_args, dict):
                tool_args = {}
            try:
                result = await _call_mcp_tool(self.settings, tool_name, tool_args)
                self.finish(
                    json.dumps(
                        {
                            "jsonrpc": "2.0",
                            "id": req_id,
                            "result": {
                                "content": [
                                    {
                                        "type": "text",
                                        "text": json.dumps(result, ensure_ascii=False, indent=2),
                                    }
                                ],
                                "structuredContent": result,
                                "isError": False,
                            },
                        },
                        ensure_ascii=False,
                    )
                )
            except KeyError as err:
                self.finish(
                    json.dumps(
                        {
                            "jsonrpc": "2.0",
                            "id": req_id,
                            "error": {"code": -32601, "message": str(err)},
                        }
                    )
                )
            except Exception as err:
                err_payload = {"ok": False, "error": str(err)}
                self.finish(
                    json.dumps(
                        {
                            "jsonrpc": "2.0",
                            "id": req_id,
                            "result": {
                                "content": [
                                    {
                                        "type": "text",
                                        "text": json.dumps(err_payload, ensure_ascii=False, indent=2),
                                    }
                                ],
                                "structuredContent": err_payload,
                                "isError": True,
                            },
                        },
                        ensure_ascii=False,
                    )
                )
            return

        self.finish(
            json.dumps(
                {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": {"code": -32601, "message": f"Method not found: {method}"},
                }
            )
        )
