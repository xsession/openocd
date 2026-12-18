#!/usr/bin/env python3
"""OpenOCD Studio <-> pin_configurator helper (no pin_configurator changes needed).

Runs with pin_configurator's own Python modules on sys.path and prints JSON:

  pinconfig_bridge.py <pin_configurator home> catalog          board ids with SoC, package and pin count
  pinconfig_bridge.py <pin_configurator home> board <id>       the board as its web UI gets it (/api/board/<id>)
  pinconfig_bridge.py <pin_configurator home> check <file>     load a .zpinproj the way pin_configurator does

`check` normalizes the file with src/project_model.py (what /api/project-file/load returns), loads the board
and matches every saved pin function back to the board's functions the way the web UI's loadProjectFile does.
When Flask is importable it also loads the file through the real /api/project-file/load and /api/board routes.
"""

from __future__ import annotations

import json
import os
import sys


def _setup(home: str) -> None:
    home = os.path.abspath(home)
    if home not in sys.path:
        sys.path.insert(0, home)
    os.chdir(home)


def catalog() -> list[dict]:
    from boards import BOARDS

    out = []
    for board_id, builder in BOARDS.items():
        summary = getattr(builder, "summary", None)
        if summary is not None:
            out.append({"id": board_id, "soc": summary.get("name", ""), "package": summary.get("package", ""),
                        "pin_count": summary.get("pin_count", 0), "vendor": summary.get("vendor", "")})
            continue
        try:
            board = builder()
        except Exception as exc:  # a broken board module must not hide the others
            out.append({"id": board_id, "soc": "", "package": "", "pin_count": 0, "error": str(exc)})
            continue
        out.append({"id": board_id, "soc": board.soc, "package": board.package, "pin_count": board.pin_count,
                    "vendor": getattr(board, "vendor", "")})
    return out


def board(board_id: str) -> dict:
    from boards import BOARDS
    from src.board_schema import board_to_frontend

    builder = BOARDS.get(board_id)
    if builder is None:
        raise SystemExit(json.dumps({"error": f"unknown board {board_id}"}))
    return board_to_frontend(builder())


def _match_af(board_pin: dict, saved: dict) -> dict | None:
    """web/main.js loadProjectFile: name + function id + PINCM, then PINCM + function id, then peripheral + signal."""
    afs = board_pin.get("alt_functions", [])
    for test in (
        lambda a: a["pincm"] == saved.get("pincm") and a["function_id"] == saved.get("function_id") and a["name"] == saved.get("name"),
        lambda a: a["pincm"] == saved.get("pincm") and a["function_id"] == saved.get("function_id"),
        lambda a: a["peripheral"] == saved.get("peripheral") and a["signal"] == saved.get("signal"),
    ):
        hit = next((a for a in afs if test(a)), None)
        if hit is not None:
            return hit
    return None


def check(path: str) -> dict:
    from src.project_model import normalize_project_document

    with open(path, encoding="utf-8") as handle:
        raw = json.load(handle)
    project = normalize_project_document(raw)
    payload = board(project["board_id"])
    pins = {str(p["number"]): p for p in payload["pins"]}
    periph_names = {p["name"] for p in payload["peripherals"]}
    restored, mismatched, missing = {}, [], []
    for number, state in (project.get("pin_states") or {}).items():
        board_pin = pins.get(str(number))
        if board_pin is None:
            missing.append(number)
            continue
        entry = {"pin": board_pin["name"]}
        if state.get("af"):
            hit = _match_af(board_pin, state["af"])
            if hit is None or hit["name"] != state["af"].get("name"):
                mismatched.append({"pin": number, "saved": state["af"].get("name"), "loaded": hit and hit["name"]})
            entry["af"] = hit and hit["name"]
        if state.get("props"):
            entry["props"] = state["props"]
        if state.get("custom_name"):
            entry["custom_name"] = state["custom_name"]
        restored[str(number)] = entry
    result = {
        "board_id": project["board_id"],
        "soc": payload["soc"],
        "package": payload["package"],
        "pins": restored,
        "peripherals": sorted(k for k, v in (project.get("periph_states") or {}).items() if v and k in periph_names),
        "unknown_peripherals": sorted(k for k in (project.get("periph_states") or {}) if k not in periph_names),
        "mismatched": mismatched,
        "missing_pins": missing,
        "tabs_kept": "project_import" in (project.get("tabs") or {}),
    }
    try:
        from server import app  # Flask app; optional
    except Exception as exc:  # Flask or its extras missing
        result["flask"] = f"not checked: {type(exc).__name__}: {exc}"
        return result
    client = app.test_client()
    loaded = client.post("/api/project-file/load", json={"file_path": os.path.abspath(path)})
    api_board = client.get(f"/api/board/{project['board_id']}")
    result["flask"] = {
        "load_status": loaded.status_code,
        "board_status": api_board.status_code,
        "same_document": loaded.get_json() == project,
    }
    return result


def main() -> None:
    if len(sys.argv) < 3:
        raise SystemExit(__doc__)
    home, command, *args = sys.argv[1:]
    args = [os.path.abspath(a) if command == "check" else a for a in args]   # before chdir
    _setup(home)
    if command == "catalog":
        data = catalog()
    elif command == "board" and args:
        data = board(args[0])
    elif command == "check" and args:
        data = check(args[0])
    else:
        raise SystemExit(__doc__)
    json.dump(data, sys.stdout)


if __name__ == "__main__":
    main()
