#!/usr/bin/env sh
set -eu
ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
JOBS=${JOBS:-0}
cd "${ROOT_DIR}"
build_one() {
  platform=$1
  arch_dir=$2
  out="${ROOT_DIR}/artifacts/linux/${arch_dir}"
  mkdir -p "${out}"
  docker buildx build \
    --platform "${platform}" \
    -f docker/Dockerfile.linux-package \
    --build-arg "JOBS=${JOBS}" \
    --target export \
    --output "type=local,dest=${out}" \
    .
}
build_one linux/amd64 amd64
if [ "${BUILD_ARM64:-0}" = "1" ]; then
  build_one linux/arm64 arm64
fi
