# Repository layout

The repository separates upstream OpenOCD source, runtime scripts, project
feature tooling, documentation, Docker build infrastructure, and generated
artifacts. The paths below are the maintained interfaces for contributors;
build-critical upstream paths are intentionally kept stable.

```text
.
|-- .github/              CI workflows and contribution templates
|-- artifacts/            Generated packages; ignored except for .gitkeep
|-- contrib/              Upstream utilities and integration assets
|-- docker/               Dockerfiles, Compose/Bake files, scripts, and runtime data
|-- docs/                 MkDocs documentation, C4 model, design records, release notes
|-- examples/             Ready-made OpenOCD usage and programming examples
|-- externals/            Git submodules: jimtcl, libjaylink, open_microchip_tools, and the VS Code
|                         debug extensions cortex-debug, debug-tracker-vscode, memview,
|                         peripheral-viewer and rtos-views
|-- gens/                 Ignored staging area for generated/source-drop imports
|-- LICENSES/             License texts for REUSE compliance
|-- src/                  OpenOCD implementation
|-- support/              Curated hardware metadata, catalogs, and validators
|-- svd/                  Curated committed SVD files
|-- tcl/                  OpenOCD runtime scripts
|-- testing/              Test infrastructure
|-- tools/                Maintenance tools plus curated TI/Microchip feature tooling
`-- docs/deployment/docker_packaging.md   (Docker packaging guide)
```

## Ownership boundaries

- Product source changes belong in `src/`, `tcl/`, and the existing upstream
  build-system files. Do not move these paths: installed package layout,
  Zephyr/OpenOCD integrations, and external scripts depend on them.
- Packaging and release automation belongs in `docker/`, `.github/workflows/`,
  and `tools/release/`.
- Small, user-facing configuration examples belong in `examples/`; hardware
  support metadata belongs in `support/` and runtime configs belong in `tcl/`.
- User and operator documentation belongs in `docs/`.
- Runtime architecture and C4 views belong in `docs/architecture/`; source
  references in those pages must point to real implementation paths.
- Curated vendor/tooling support belongs under `tools/<vendor>/`; generated
  feature drops stay in ignored `gens/` until reviewed.
- Debugger data that is intentionally committed belongs in `svd/`; generator
  source belongs in `tools/`.
- Generated packages belong in `artifacts/` and must not be committed.
- Historical implementation notes belong in `docs/development/change_history.md`.
  The current CI handoff is retained in the root `docs/project/ci_issues_and_fixes.md`
  because it documents the repaired workflow failures.

See [Source catalog](source_catalog.md) for the detailed category map.
