#!/usr/bin/env bash
set -euo pipefail

REPO="${1:-fgujhrejoanoiu-boop/advance-grok}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RULES_FILE="${SCRIPT_DIR}/main-rules.json"
RULESET_NAME="main-branch-protection"

if ! command -v gh >/dev/null 2>&1; then
  echo "Error: GitHub CLI (gh) is required but not installed." >&2
  exit 1
fi

if [[ ! -f "${RULES_FILE}" ]]; then
  echo "Error: Ruleset file not found at ${RULES_FILE}." >&2
  exit 1
fi

gh auth status >/dev/null

EXISTING_ID="$(
  gh api \
    -H "Accept: application/vnd.github+json" \
    -H "X-GitHub-Api-Version: 2022-11-28" \
    "repos/${REPO}/rulesets" \
    --jq ".[] | select(.name == \"${RULESET_NAME}\") | .id" \
    | head -n 1
)"

if [[ -n "${EXISTING_ID}" ]]; then
  echo "Updating existing ruleset '${RULESET_NAME}' (ID: ${EXISTING_ID}) on ${REPO}..."
  gh api \
    --method PUT \
    -H "Accept: application/vnd.github+json" \
    -H "X-GitHub-Api-Version: 2022-11-28" \
    "repos/${REPO}/rulesets/${EXISTING_ID}" \
    --input "${RULES_FILE}" \
    --jq '{id, name, enforcement, target}'
else
  echo "Creating ruleset '${RULESET_NAME}' on ${REPO}..."
  gh api \
    --method POST \
    -H "Accept: application/vnd.github+json" \
    -H "X-GitHub-Api-Version: 2022-11-28" \
    "repos/${REPO}/rulesets" \
    --input "${RULES_FILE}" \
    --jq '{id, name, enforcement, target}'
fi

echo "Main branch ruleset successfully applied to ${REPO}."
