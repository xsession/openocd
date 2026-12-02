# Contributing

Thank you for improving this OpenOCD fork.

## Before submitting a change

1. Keep OpenOCD implementation changes separate from packaging/documentation changes.
2. Run the relevant native or containerized build.
3. Update tests and documentation when behavior changes.
4. Avoid committing generated files from `artifacts/`, `.build/`, or `docs/_build/`.
5. Keep platform-specific compatibility changes isolated under `docker/scripts/`.

For upstream coding conventions and patch guidance, see [`docs/project/hacking.md`](../project/hacking.md).
For packaging architecture, see
[`docs/development/build_system.md`](../development/build_system.md).
For the source-grounded C4 architecture and runtime call flow, see
[`docs/architecture/index.md`](../architecture/index.md).
For the repository ownership map, see
[`docs/development/repository_layout.md`](../development/repository_layout.md).
