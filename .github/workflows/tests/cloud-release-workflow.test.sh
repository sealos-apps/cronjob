#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
WORKFLOW_DIR="$(cd -- "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd -- "${WORKFLOW_DIR}/../.." && pwd)"
BUILD_WORKFLOW="${WORKFLOW_DIR}/build-images.yml"
RELEASE_WORKFLOW="${WORKFLOW_DIR}/release.yml"
VALIDATION_WORKFLOW="${WORKFLOW_DIR}/release-validation.yml"

fail() {
  echo "cloud release workflow contract failed: $*" >&2
  exit 1
}

require_text() {
  local file="$1"
  local text="$2"
  grep -Fq -- "${text}" "${file}" || fail "${text} missing from ${file#"${REPO_ROOT}/"}"
}

test -s "${BUILD_WORKFLOW}"
test -s "${RELEASE_WORKFLOW}"
test -s "${VALIDATION_WORKFLOW}"

require_text "${VALIDATION_WORKFLOW}" "  pull_request:"
require_text "${VALIDATION_WORKFLOW}" "  push:"
require_text "${VALIDATION_WORKFLOW}" "      - main"
require_text "${VALIDATION_WORKFLOW}" "bash .github/workflows/tests/cloud-release-workflow.test.sh"
if grep -Eq 'docker/build-push-action|docker buildx imagetools|ossutil64|upload-artifact' "${VALIDATION_WORKFLOW}"; then
  fail "PR/main validation workflow must not publish"
fi

require_text "${BUILD_WORKFLOW}" "Reject manual builds outside main"
require_text "${BUILD_WORKFLOW}" "github.event_name == 'workflow_dispatch' && github.ref != 'refs/heads/main'"
require_text "${BUILD_WORKFLOW}" "  push:"
require_text "${BUILD_WORKFLOW}" "      - main"
require_text "${BUILD_WORKFLOW}" "  workflow_dispatch:"
require_text "${BUILD_WORKFLOW}" "supports sha-* or v* only from refs/heads/main"
require_text "${BUILD_WORKFLOW}" "RAW_VERSION=\"\${{ github.event.inputs.version || '' }}\""
require_text "${BUILD_WORKFLOW}" 'RAW_VERSION="sha-$(echo "${GITHUB_SHA}" | cut -c1-7)"'
require_text "${BUILD_WORKFLOW}" 'OSS_TAG="main-${INPUT_SHA}"'
require_text "${BUILD_WORKFLOW}" 'OSS_PREFIX="ci/main/${INPUT_SHA}"'

for workflow in "${BUILD_WORKFLOW}" "${RELEASE_WORKFLOW}"; do
  require_text "${workflow}" "docker buildx imagetools inspect"
  require_text "${workflow}" "--format '{{range .Manifest.Manifests}}{{printf \"%s/%s\\n\" .Platform.OS .Platform.Architecture}}{{end}}'"
  require_text "${workflow}" "for PLATFORM in linux/amd64 linux/arm64"
  require_text "${workflow}" 'grep -Fxq "${PLATFORM}" <<<"${PLATFORM_OUTPUT}"'
  if grep -Fq 'Platform: ${PLATFORM}' "${workflow}"; then
    fail "legacy human-format platform check must not be used in ${workflow#"${REPO_ROOT}/"}"
  fi
  require_text "${workflow}" "ossutil64 stat"
  require_text "${workflow}" "cmp -s"
done

require_text "${RELEASE_WORKFLOW}" "fetch-depth: 0"
require_text "${RELEASE_WORKFLOW}" "git fetch --no-tags origin main:refs/remotes/origin/main"
require_text "${RELEASE_WORKFLOW}" "git merge-base --is-ancestor"
require_text "${RELEASE_WORKFLOW}" 'cronjob-cluster-${{ needs.prepare.outputs.release_tag }}-${{ matrix.arch }}.tar'
require_text "${RELEASE_WORKFLOW}" 'cronjob-cluster-${{ needs.prepare.outputs.release_tag }}-${{ matrix.arch }}.tar.md5'

echo "cloud release workflow contract checks passed"
