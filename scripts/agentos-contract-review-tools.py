#!/usr/bin/env python3
"""Enable contract-review tools in one explicitly selected AgentOS container."""
import argparse
import copy
import json
import os
from pathlib import Path
import re
import shutil
import tempfile
import time
from urllib.parse import urlencode
from urllib.request import ProxyHandler, build_opener

import yaml
from websockets.sync.client import connect

CONFIG = Path("/opt/data/config.yaml")
OWNER = Path("/opt/data/plugin-hub/ownership.json")
PLUGIN = "investment-contract-review"
TOOLSETS = ("terminal", "delegation")
TOOLS = {"terminal", "delegate_task", "read_file", "write_file"}


def toolset_plan(config):
    updated = copy.deepcopy(config)
    platforms = updated.get("platform_toolsets")
    if not isinstance(platforms, dict):
        raise ValueError("No explicit platform_toolsets mapping")
    disabled = updated.get("disabled_toolsets") or []
    if set(TOOLSETS) & set(disabled):
        raise ValueError("Required toolset explicitly disabled by instance policy")
    additions = {}
    for platform in ("cli", "desktop"):
        current = platforms.get(platform)
        if platform == "desktop" and platform not in platforms:
            continue
        if not isinstance(current, list) or not current or any(not isinstance(name, str) for name in current):
            raise ValueError(f"No explicit {platform} toolset list")
        additions[platform] = [name for name in TOOLSETS if name not in current]
        current.extend(additions[platform])
    return updated, additions


def mapping_value(node, name):
    return next(value for key, value in node.value if key.value == name)


def patch_config(source, desired, additions):
    root = mapping_value(yaml.compose(source), "platform_toolsets")
    insertions = []
    for platform, names in additions.items():
        if not names:
            continue
        sequence = mapping_value(root, platform)
        if sequence.flow_style:
            insertions.append((sequence.end_mark.index - 1, ", " + ", ".join(names)))
            continue
        last = sequence.value[-1]
        line_start = source.rfind("\n", 0, last.start_mark.index) + 1
        indent = re.match(r"^([ ]*)-\s", source[line_start:last.end_mark.index])
        line_end = source.find("\n", last.end_mark.index)
        if indent is None or line_end < 0 or last.start_mark.line != last.end_mark.line:
            raise ValueError("Unexpected block toolset list formatting")
        insertions.append((line_end, "".join(f"\n{indent[1]}- {name}" for name in names)))
    for index, extra in sorted(insertions, reverse=True):
        source = source[:index] + extra + source[index:]
    if yaml.safe_load(source) != desired:
        raise ValueError("Toolset patch changed unexpected configuration")
    return source


def atomic_replace(path, data):
    info = path.stat()
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".contract-tools-", delete=False) as fp:
        temp = Path(fp.name)
        try:
            os.fchmod(fp.fileno(), info.st_mode & 0o777)
            os.fchown(fp.fileno(), info.st_uid, info.st_gid)
            fp.write(data)
            fp.flush()
            os.fsync(fp.fileno())
            os.replace(temp, path)
            fd = os.open(path.parent, os.O_RDONLY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        finally:
            temp.unlink(missing_ok=True)


def discover():
    with build_opener(ProxyHandler({})).open("http://127.0.0.1:9119/", timeout=6) as response:
        page = response.read(2 * 1024 * 1024).decode()
    match = re.search(r'window\.__HERMES_SESSION_TOKEN__\s*=\s*("(?:\\.|[^"\\])*")', page)
    if not match:
        raise RuntimeError("Dashboard session token unavailable")
    url = "ws://127.0.0.1:9119/api/ws?" + urlencode({"token": json.loads(match[1])})
    with connect(url, open_timeout=6, close_timeout=2, max_size=8 * 1024 * 1024) as ws:
        sequence = 0
        inventories = {}

        def receive(timeout):
            frame = json.loads(ws.recv(timeout=timeout))
            event = frame.get("params") or {}
            tools = (event.get("payload") or {}).get("tools")
            if event.get("type") == "session.info" and tools and event.get("session_id"):
                inventories[event["session_id"]] = tools
            return frame

        def rpc(method, params, timeout=8):
            nonlocal sequence
            sequence += 1
            ws.send(json.dumps({"jsonrpc": "2.0", "id": sequence, "method": method, "params": params}))
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline:
                message = receive(deadline - time.monotonic())
                if message.get("id") == sequence:
                    if "error" in message:
                        raise RuntimeError(f"{method} RPC error {message['error'].get('code')}")
                    return message["result"]
            raise TimeoutError(method)

        session = rpc("session.create", {"source": "desktop", "hidden": True, "close_on_disconnect": True})
        sid = session["session_id"]
        params = {"session_id": sid}
        try:
            if tools := (session.get("info") or {}).get("tools"):
                inventories[sid] = tools
            deadline = time.monotonic() + 20
            while sid not in inventories:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError("Desktop session did not report model tools")
                receive(remaining)
            return {name for group in inventories[sid].values() for name in group}
        finally:
            rpc("session.close", params)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true", help="Persist and verify selected instance changes")
    args = parser.parse_args()
    if not OWNER.is_file() or PLUGIN not in json.loads(OWNER.read_text()).get("names", []):
        raise SystemExit("Managed investment-contract-review plugin is not installed in this instance")
    if not CONFIG.is_file() or CONFIG.is_symlink() or CONFIG.stat().st_uid != os.getuid():
        raise SystemExit("Run as the selected instance config file owner")
    before = CONFIG.read_bytes()
    source = before.decode()
    desired, additions = toolset_plan(yaml.safe_load(source))
    programs = [program for program in ("bash", "python3", "curl", "jq") if not shutil.which(program)]
    found = discover()
    print(json.dumps({"before": sorted(found & TOOLS), "missing": sorted(TOOLS - found),
                      "plannedAdditions": additions, "missingPrograms": programs}), flush=True)
    if not args.apply:
        return
    if programs:
        raise RuntimeError("Required contract script runtime is unavailable")
    updated = patch_config(source, desired, additions).encode()
    backup = None
    if updated != before:
        if CONFIG.read_bytes() != before:
            raise RuntimeError("Config changed during preflight")
        backup_dir = Path(tempfile.mkdtemp(prefix="contract-review-tools-", dir=CONFIG.parent / "backups"))
        backup = backup_dir / CONFIG.name
        fd = os.open(backup, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "wb") as fp:
            fp.write(before)
            fp.flush()
            os.fsync(fp.fileno())
    try:
        if backup:
            atomic_replace(CONFIG, updated)
        after = discover()
        if not TOOLS <= after or found - after:
            raise RuntimeError(f"Tool discovery mismatch: missing={sorted(TOOLS - after)}, removedCount={len(found - after)}")
    except Exception:
        if backup and CONFIG.read_bytes() == updated:
            atomic_replace(CONFIG, before)
        raise
    print(json.dumps({"verified": sorted(after & TOOLS), "existingToolsPreserved": True,
                      "configChanged": bool(backup), "backup": str(backup) if backup else None}), flush=True)


if __name__ == "__main__":
    main()
