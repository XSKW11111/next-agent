"""Single-operation MCP stdio server, launched by the trusted local client."""

import json
import os
from pathlib import Path
import sqlite3
import sys

# Isolated (-I) interpreters omit the script directory from their import path.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from confinement import Failure, Workspace
from mutations import mutate

TOOLS = {"glob", "grep", "read_file", "read_image", "edit_file", "write_file"}
VERSIONS = {"2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"}


def catalog(config):
    if len(set(config["tools"])) != len(config["tools"]):
        raise Failure("denied")
    tools = {}
    for name in config["tools"]:
        if name not in TOOLS:
            raise Failure("denied")
        can_read = "read_file" in config["tools"]
        updating = "update" in config["operations"] and config.get("cooperativeWrites") is True
        if name == "edit_file" and (not updating or not can_read):
            continue
        if name == "write_file" and not updating and "create" not in config["operations"]:
            continue
        tools[name] = {"name": name, "inputSchema": config["schemas"][name]}
    return tools


def execute(config, tools, params):
    name = params.get("name")
    args = params.get("arguments")
    if not isinstance(name, str) or name not in tools or type(args) is not dict:
        raise Failure("denied")
    with Workspace(config) as workspace:
        if name in ("write_file", "edit_file"):
            return mutate(workspace, name, args)
        from workspace_io import execute as read_tool
        result = read_tool(workspace, name, args)
        workspace.check()
        return result


def call(config, tools, params):
    try:
        result = execute(config, tools, params)
    except Failure as error:
        result = {"error": str(error)}
    except (OSError, UnicodeError):
        result = {"error": "denied"}
    except (ValueError, TypeError, KeyError):
        result = {"error": "invalid_argument"}
    except sqlite3.Error:
        result = {"error": "outcome_unknown"}
    image = result.pop("image", None)
    content = [{"type": "text", "text": json.dumps(result, separators=(",", ":"))}]
    if image is not None:
        content.append({"type": "image", **image})
    return {"content": content, "isError": "error" in result}


def send(identifier, **reply):
    print(json.dumps(dict(jsonrpc="2.0", id=identifier, **reply)), flush=True)


def serve(config):
    tools = catalog(config)
    initialized = False
    called = False
    for line in sys.stdin.buffer:
        try:
            request = json.loads(line)
        except (ValueError, RecursionError):
            send(None, error={"code": -32700, "message": "Parse error"})
            continue
        if type(request) is not dict or request.get("jsonrpc") != "2.0":
            send(None, error={"code": -32600, "message": "Invalid request"})
            continue
        if "id" not in request:
            continue
        identifier = request["id"]
        method = request.get("method")
        params = request.get("params", {})
        if type(params) is not dict or type(identifier) not in (int, str):
            send(None, error={"code": -32600, "message": "Invalid request"})
        elif method == "initialize" and not initialized:
            version = params.get("protocolVersion")
            if not isinstance(version, str) or version not in VERSIONS:
                version = "2025-11-25"
            initialized = True
            send(identifier, result={
                "protocolVersion": version, "capabilities": {"tools": {}},
                "serverInfo": {"name": "next-agent-workspace", "version": "1.0.0"},
            })
        elif method == "ping":
            send(identifier, result={})
        elif initialized and method == "tools/list":
            send(identifier, result={"tools": list(tools.values())})
        elif initialized and method == "tools/call" and not called:
            # One trusted operation ID per process. A second request needs a
            # new connection with freshly resolved authority.
            called = True
            send(identifier, result=call(config, tools, params))
        else:
            send(identifier, error={"code": -32601, "message": "Method unavailable"})


if __name__ == "__main__":
    os.umask(0o077)
    try:
        serve(json.loads(os.environ.pop("WORKSPACE_MCP")))
    except (KeyError, ValueError, TypeError, Failure, OSError):
        sys.exit("workspace_mcp: unavailable")
