#!/usr/bin/env python3
"""OpenOCD Studio <-> pin_configurator helper (no pin_configurator changes needed).

Runs with pin_configurator's own Python modules on sys.path and prints JSON:

  pinconfig_bridge.py <pin_configurator home> catalog          board ids with SoC, package and pin count
  pinconfig_bridge.py <pin_configurator home> board <id>       the board as its web UI gets it (/api/board/<id>)
  pinconfig_bridge.py <pin_configurator home> check <file>     load a .zpinproj the way pin_configurator does
  pinconfig_bridge.py <pin_configurator home> fetch <part> <boards dir> [--url U] [--pdf P] [--soc NAME]
                                                               download (or take) the part's data sheet, parse it
                                                               with pin_configurator's parser and generate its
                                                               board packages into <boards dir>
  pinconfig_bridge.py <pin_configurator home> mplab <assignments.json> <part> <name> <scope>
                                                               MPLAB X (XC16/XC8) files from pin assignments with
                                                               pin_configurator's generator (src/mplab_codegen.py);
                                                               scope 'init' (MCC-style files) or 'project' (a .X)

With PIN_CONFIGURATOR_BOARDS_DIR set (to a <boards dir> made by `fetch`), the catalog is pin_configurator's own
boards plus the ones generated there; pin_configurator's checkout itself is never written to.

`check` normalizes the file with src/project_model.py (what /api/project-file/load returns), loads the board
and matches every saved pin function back to the board's functions the way the web UI's loadProjectFile does.
When Flask is importable it also loads the file through the real /api/project-file/load and /api/board routes.
"""

from __future__ import annotations

import json
import os
import sys


# __init__.py of a boards folder made by `fetch`: pin_configurator's own catalog plus the boards generated here.
# pin_configurator's package generator adds its import lines above `BOARDS = {` and entries inside it.
_USER_BOARDS_INIT = '''# Made by OpenOCD Studio: pin_configurator's own boards plus boards generated here from data sheets.
# The package generator (src/package_generator.py) adds the generated boards below.
import importlib.util as _util
import pathlib as _pathlib
import sys as _sys


def _home_boards():
    spec = _util.find_spec("src.runtime_paths")
    if spec is None or not spec.origin:
        raise ModuleNotFoundError("pin_configurator's src package is not importable (run from its folder)")
    folder = _pathlib.Path(spec.origin).resolve().parents[1] / "boards"
    name = "_pin_configurator_home_boards"
    module = _sys.modules.get(name)
    if module is None:
        home_spec = _util.spec_from_file_location(name, folder / "__init__.py", submodule_search_locations=[str(folder)])
        module = _util.module_from_spec(home_spec)
        _sys.modules[name] = module
        home_spec.loader.exec_module(module)
    return dict(module.BOARDS)


BOARDS = {
}

for _id, _builder in _home_boards().items():
    BOARDS.setdefault(_id, _builder)
'''


def _boards() -> dict:
    if os.environ.get("PIN_CONFIGURATOR_BOARDS_DIR"):
        from src.board_registry_runtime import load_boards
        return load_boards()
    from boards import BOARDS
    return BOARDS


def ensure_user_boards(folder: str) -> str:
    os.makedirs(folder, exist_ok=True)
    init = os.path.join(folder, "__init__.py")
    if not os.path.exists(init):
        with open(init, "w", encoding="utf-8", newline="\n") as f:
            f.write(_USER_BOARDS_INIT)
    os.makedirs(os.path.join(folder, "editor_json"), exist_ok=True)
    return folder


def fetch(part: str, folder: str, url: str | None = None, pdf: str | None = None, soc: str | None = None) -> dict:
    """Data sheet -> pin_configurator board packages in `folder` (see ensure_user_boards)."""
    from src.datasheet_fetcher import download_datasheet, identify_vendor
    from src.package_generator import generate_board_files
    from src.pdf_parser import parse_datasheet

    ensure_user_boards(folder)
    os.environ["PIN_CONFIGURATOR_BOARDS_DIR"] = folder
    vendor = identify_vendor(part)
    result: dict = {"part": part, "vendor": vendor.vendor_name if vendor else "", "folder": folder}
    if pdf:
        result["pdf"], result["message"] = pdf, f"used {pdf}"
    else:
        downloaded, message = download_datasheet(part, os.path.join(folder, "datasheets"), url)
        result["message"] = message
        if downloaded is None:
            result["error"] = f"no data sheet found for {part}: {message}"
            return result
        result["pdf"] = str(downloaded)
    info = parse_datasheet(result["pdf"], verbose=False)
    result["parsed"] = {"soc": info.device.soc, "packages": [{"name": p.name, "pins": len(p.pins)} for p in info.packages],
                        "muxPins": len(info.pin_mux)}
    if not info.packages or not any(len(p.pins) >= 8 for p in info.packages):
        result["error"] = f"pin_configurator's parser found no pin table in {os.path.basename(result['pdf'])}"
        return result
    # One data sheet covers a family; the board is named for the chip asked for: `soc` when given (the name the
    # caller matches boards by, e.g. STM32G071 for the ordering code STM32G071RBTx), else the part
    soc = (soc or part).upper()
    info.device.soc = soc
    files = generate_board_files(info, output_dir=folder, register_in_init=True)
    result["files"] = files
    result["boards"] = [{"id": e["id"], "package": e["package"], "pin_count": e["pin_count"]}
                        for e in catalog() if e.get("soc", "").upper() == soc]
    return result


def _setup(home: str) -> None:
    home = os.path.abspath(home)
    if home not in sys.path:
        sys.path.insert(0, home)
    os.chdir(home)


def catalog() -> list[dict]:
    out = []
    for board_id, builder in _boards().items():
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
    from src.board_schema import board_to_frontend

    builder = _boards().get(board_id)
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


def mplab(assignments_file: str, part: str, name: str, scope: str) -> dict:
    """pin_configurator's MPLAB generator for a list of PinAssignment fields (JSON)."""
    from src.dts_generator import PinAssignment
    from src.mplab_codegen import generate_mplab

    with open(assignments_file, encoding="utf-8") as handle:
        raw = json.load(handle)
    fields = set(PinAssignment.__dataclass_fields__)
    assignments = [PinAssignment(**{k: v for k, v in item.items() if k in fields}) for item in raw]
    result = generate_mplab(assignments, name, part.upper(), scope)
    if result is None:
        return {"error": f"pin_configurator has no Microchip device data for {part}"}
    files, warnings, sdk = result
    return {"files": files, "warnings": list(warnings), "sdk": sdk}


def main() -> None:
    if len(sys.argv) < 3:
        raise SystemExit(__doc__)
    home, command, *args = sys.argv[1:]
    if command in ("check", "mplab"):
        args = [os.path.abspath(a) if i == 0 else a for i, a in enumerate(args)]   # before chdir
    elif command == "fetch":
        args = [os.path.abspath(a) if i == 1 or (i >= 3 and args[i - 1] == "--pdf") else a for i, a in enumerate(args)]
    _setup(home)
    if command == "catalog":
        data = catalog()
    elif command == "board" and args:
        data = board(args[0])
    elif command == "check" and args:
        data = check(args[0])
    elif command == "mplab" and len(args) == 4:
        data = mplab(*args)
    elif command == "fetch" and len(args) >= 2:
        options = dict(zip(args[2::2], args[3::2]))
        import contextlib
        with contextlib.redirect_stdout(sys.stderr):        # the generator prints progress lines
            data = fetch(args[0], os.path.abspath(args[1]), options.get("--url"), options.get("--pdf"), options.get("--soc"))
    else:
        raise SystemExit(__doc__)
    json.dump(data, sys.stdout)


if __name__ == "__main__":
    main()
