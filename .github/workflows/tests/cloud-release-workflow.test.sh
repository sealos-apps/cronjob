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

assert_top_level_permissions() {
  local workflow="$1"
  local expected="$2"
  local actual

  actual="$(awk '
    /^permissions:$/ { capturing=1; next }
    capturing && /^[^[:space:]]/ { exit }
    capturing { print }
  ' "${workflow}")"
  [[ "${actual}" == "${expected}" ]] || {
    fail "top-level permissions in ${workflow#"${REPO_ROOT}/"} expected [${expected}], found [${actual}]"
  }
}

assert_job_permissions() {
  local workflow="$1"
  local job="$2"
  shift 2
  local job_block
  local permission

  job_block="$(awk -v job="${job}" '
    $0 == "  " job ":" { capturing=1; print; next }
    capturing && /^  [A-Za-z0-9_-]+:/ { exit }
    capturing { print }
  ' "${workflow}")"
  [[ -n "${job_block}" ]] || fail "job ${job} missing from ${workflow#"${REPO_ROOT}/"}"
  for permission in "$@"; do
    grep -Fq -- "      ${permission}" <<<"${job_block}" || {
      fail "job ${job} missing permission ${permission} in ${workflow#"${REPO_ROOT}/"}"
    }
  done
}

test -s "${BUILD_WORKFLOW}"
test -s "${RELEASE_WORKFLOW}"
test -s "${VALIDATION_WORKFLOW}"

assert_job_permissions "${BUILD_WORKFLOW}" sync-image-aliyun \
  "contents: read" \
  "actions: read"
assert_top_level_permissions "${RELEASE_WORKFLOW}" "  contents: read"
assert_job_permissions "${RELEASE_WORKFLOW}" runtime-build \
  "contents: read" \
  "packages: write"
assert_job_permissions "${RELEASE_WORKFLOW}" runtime-manifest "packages: write"
assert_job_permissions "${RELEASE_WORKFLOW}" cluster-build \
  "contents: read" \
  "packages: write"
assert_job_permissions "${RELEASE_WORKFLOW}" cluster-manifest "packages: write"
assert_job_permissions "${RELEASE_WORKFLOW}" ensure-github-release "contents: write"
assert_job_permissions "${RELEASE_WORKFLOW}" package-release-tar \
  "contents: read" \
  "packages: read"
assert_job_permissions "${RELEASE_WORKFLOW}" sync-image-aliyun \
  "contents: read" \
  "actions: read"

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
require_text "${BUILD_WORKFLOW}" 'GHCR_RUNTIME_IMAGE: ghcr.io/${{ github.repository }}/cronjob'
require_text "${BUILD_WORKFLOW}" 'GHCR_SEALOS_IMAGE: ghcr.io/${{ github.repository }}/cronjob-cluster'
require_text "${BUILD_WORKFLOW}" 'name: Build Runtime Image (${{ matrix.arch }})'
require_text "${BUILD_WORKFLOW}" 'name: Build Sealos Image (${{ matrix.arch }})'

extract_manifest_filter() {
  local workflow="$1"
  local occurrence="$2"
  awk -v occurrence="${occurrence}" '
    index($0, "actual_platforms=\"$(jq -r \047") {
      seen++
      if (seen == occurrence) { capturing=1; next }
    }
    capturing && index($0, "\047 \"${manifest_file}\"") { exit }
    capturing { sub(/^              /, ""); print }
  ' "${workflow}"
}

assert_manifest_fixtures() {
  local workflow="$1"
  local filter_count
  local first_filter
  local filter
  filter_count="$(grep -F -c 'actual_platforms="$(jq -r ' "${workflow}" || true)"
  [[ "${filter_count}" -gt 0 ]] || fail "manifest jq filter missing from ${workflow#"${REPO_ROOT}/"}"
  first_filter="$(extract_manifest_filter "${workflow}" 1)"
  [[ -n "${first_filter}" ]] || fail "manifest jq filter could not be extracted from ${workflow#"${REPO_ROOT}/"}"
  for occurrence in $(seq 1 "${filter_count}"); do
    filter="$(extract_manifest_filter "${workflow}" "${occurrence}")"
    [[ "${filter}" == "${first_filter}" ]] || fail "manifest filters differ in ${workflow#"${REPO_ROOT}/"}"
  done

  local expected_platforms=$'linux/amd64\nlinux/arm64'
  assert_fixture() {
    local name="$1"
    local expected_result="$2"
    local fixture="$3"
    local actual_platforms
    actual_platforms="$(jq -r "${first_filter}" <<<"${fixture}")"
    if [[ "${expected_result}" == accepted ]]; then
      [[ "${actual_platforms}" == "${expected_platforms}" ]] || {
        fail "${workflow#"${REPO_ROOT}/"}: ${name} expected acceptance, found: ${actual_platforms:-<none>}"
      }
    else
      [[ "${actual_platforms}" != "${expected_platforms}" ]] || fail "${workflow#"${REPO_ROOT}/"}: ${name} expected rejection"
    fi
  }

  assert_fixture valid accepted \
    '{"manifests":[{"platform":{"os":"linux","architecture":"amd64"}},{"platform":{"os":"linux","architecture":"arm64"}}]}'
  assert_fixture attestation-without-platform accepted \
    '{"manifests":[{"platform":{"os":"linux","architecture":"amd64"}},{"platform":{"os":"linux","architecture":"arm64"}},{"annotations":{"vnd.docker.reference.type":"attestation-manifest"}}]}'
  assert_fixture attestation-with-valid-platform accepted \
    '{"manifests":[{"platform":{"os":"linux","architecture":"amd64"}},{"platform":{"os":"linux","architecture":"arm64"}},{"platform":{"os":"linux","architecture":"amd64"},"annotations":{"vnd.docker.reference.type":"attestation-manifest"}}]}'
  assert_fixture duplicate-linux-amd64 rejected \
    '{"manifests":[{"platform":{"os":"linux","architecture":"amd64"}},{"platform":{"os":"linux","architecture":"amd64"}},{"platform":{"os":"linux","architecture":"arm64"}}]}'
  assert_fixture unknown-non-attestation rejected \
    '{"manifests":[{"platform":{"os":"linux","architecture":"amd64"}},{"platform":{"os":"linux","architecture":"arm64"}},{"platform":{"os":"unknown","architecture":"unknown"}}]}'
  assert_fixture extra-platform rejected \
    '{"manifests":[{"platform":{"os":"linux","architecture":"amd64"}},{"platform":{"os":"linux","architecture":"arm64"}},{"platform":{"os":"linux","architecture":"ppc64le"}}]}'
  assert_fixture missing-platform rejected \
    '{"manifests":[{"platform":{"os":"linux","architecture":"amd64"}},{"platform":{"os":"linux","architecture":"arm64"}},{"digest":"sha256:missing-platform"}]}'
  assert_fixture malformed-manifests rejected \
    '{"manifests":{}}'
}

for workflow in "${BUILD_WORKFLOW}" "${RELEASE_WORKFLOW}"; do
  require_text "${workflow}" "docker buildx imagetools inspect --raw"
  require_text "${workflow}" "select(is_attestation | not)"
  require_text "${workflow}" "<invalid-platform>"
  require_text "${workflow}" "<invalid-manifests>"
  if grep -Fq -- "--format '{{range .Manifest.Manifests}}" "${workflow}"; then
    fail "legacy formatted platform check must not be used in ${workflow#"${REPO_ROOT}/"}"
  fi
  assert_manifest_fixtures "${workflow}"
  require_text "${workflow}" "ossutil64 stat"
  require_text "${workflow}" "cmp -s"
  require_text "${workflow}" "wc -c"
  require_text "${workflow}" "REMOTE_SIZE="
  require_text "${workflow}" "REMOTE_MD5="
  require_text "${workflow}" "test -s \"\${VERIFY_DIR}/package\""
done

assert_sync_local_integrity_is_bound_before_upload() {
  local sync_block
  local first_upload_line
  local variable
  local definition_line

  sync_block="$(sed -n '/      - name: Sync to OSS/,$p' "${RELEASE_WORKFLOW}")"
  first_upload_line="$(awk '/ossutil64 cp/ { print NR; exit }' <<<"${sync_block}")"
  [[ -n "${first_upload_line}" ]] || fail "Sync to OSS has no upload command"
  for variable in LOCAL_SIZE LOCAL_MD5; do
    definition_line="$(awk -v variable="${variable}" '$0 ~ variable "=" { print NR; exit }' <<<"${sync_block}")"
    [[ -n "${definition_line}" && "${definition_line}" -lt "${first_upload_line}" ]] || {
      fail "${variable} is not defined before the first OSS upload"
    }
  done
}

assert_sync_local_integrity_is_bound_before_upload

verify_oss_fixture() {
  local local_archive="$1"
  local remote_archive="$2"
  local remote_checksum="$3"
  local local_checksum="${local_archive}.md5"
  local local_size
  local remote_size
  local local_md5
  local remote_md5
  local sidecar_md5

  test -f "${local_archive}" && test -s "${local_archive}" || return 1
  test -f "${local_checksum}" && test -s "${local_checksum}" || return 1
  local_size="$(wc -c < "${local_archive}" | tr -d '[:space:]')"
  local_md5="$(md5sum "${local_archive}" | awk '{ print $1 }')"
  sidecar_md5="$(awk 'NF { print $1; exit }' "${local_checksum}")"
  [[ "${sidecar_md5}" =~ ^[[:xdigit:]]{32}$ && "${local_md5}" == "${sidecar_md5}" ]] || return 1
  test -f "${remote_archive}" && test -s "${remote_archive}" || return 1
  test -f "${remote_checksum}" && test -s "${remote_checksum}" || return 1
  remote_size="$(wc -c < "${remote_archive}" | tr -d '[:space:]')"
  [[ "${local_size}" == "${remote_size}" ]] || return 1
  cmp -s "${local_checksum}" "${remote_checksum}" || return 1
  remote_md5="$(md5sum "${remote_archive}" | awk '{ print $1 }')"
  [[ "${local_md5}" == "${remote_md5}" ]]
}

fixture_dir="$(mktemp -d)"
printf 'payload\n' > "${fixture_dir}/local.tar"
md5sum "${fixture_dir}/local.tar" > "${fixture_dir}/local.tar.md5"
cp "${fixture_dir}/local.tar" "${fixture_dir}/remote.tar"
cp "${fixture_dir}/local.tar.md5" "${fixture_dir}/remote.tar.md5"
verify_oss_fixture "${fixture_dir}/local.tar" "${fixture_dir}/remote.tar" "${fixture_dir}/remote.tar.md5" || fail "valid OSS round-trip fixture rejected"
printf 'PAYLOAD\n' > "${fixture_dir}/remote.tar"
if verify_oss_fixture "${fixture_dir}/local.tar" "${fixture_dir}/remote.tar" "${fixture_dir}/remote.tar.md5"; then
  fail "remote checksum mismatch fixture accepted"
fi
cp "${fixture_dir}/local.tar" "${fixture_dir}/remote.tar"
printf 'bad\n' > "${fixture_dir}/remote.tar.md5"
if verify_oss_fixture "${fixture_dir}/local.tar" "${fixture_dir}/remote.tar" "${fixture_dir}/remote.tar.md5"; then
  fail "remote sidecar mismatch fixture accepted"
fi
rm "${fixture_dir}/remote.tar"
if verify_oss_fixture "${fixture_dir}/local.tar" "${fixture_dir}/remote.tar" "${fixture_dir}/remote.tar.md5"; then
  fail "missing remote archive fixture accepted"
fi
cp "${fixture_dir}/local.tar" "${fixture_dir}/remote.tar"
rm "${fixture_dir}/remote.tar.md5"
if verify_oss_fixture "${fixture_dir}/local.tar" "${fixture_dir}/remote.tar" "${fixture_dir}/remote.tar.md5"; then
  fail "missing remote sidecar fixture accepted"
fi
rm -rf "${fixture_dir}"

require_text "${RELEASE_WORKFLOW}" "fetch-depth: 0"
require_text "${RELEASE_WORKFLOW}" "git fetch --no-tags origin main:refs/remotes/origin/main"
require_text "${RELEASE_WORKFLOW}" "git merge-base --is-ancestor"
require_text "${RELEASE_WORKFLOW}" 'cronjob-cluster-${{ needs.prepare.outputs.release_tag }}-${{ matrix.arch }}.tar'
require_text "${RELEASE_WORKFLOW}" 'cronjob-cluster-${{ needs.prepare.outputs.release_tag }}-${{ matrix.arch }}.tar.md5'

echo "cloud release workflow contract checks passed"
