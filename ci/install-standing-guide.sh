#!/usr/bin/env bash
set -euo pipefail

REPO="${1:-fgujhrejoanoiu-boop/advance-grok}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GUIDE_FILE="${SCRIPT_DIR}/standing-guide-issue.md"
LABEL="engineering-standards"
TITLE="Standing Engineering Guide: 4-Layer Production Rule & CI Verification Gate"

if ! command -v gh >/dev/null 2>&1; then
  echo "Error: GitHub CLI (gh) is required but not installed." >&2
  exit 1
fi

if [[ ! -f "${GUIDE_FILE}" ]]; then
  echo "Error: Standing guide file not found at ${GUIDE_FILE}." >&2
  exit 1
fi

gh auth status >/dev/null

echo "Ensuring label '${LABEL}' exists on ${REPO}..."
gh label create "${LABEL}" \
  --repo "${REPO}" \
  --color "0E8A16" \
  --description "Standing engineering standards and CI governance" \
  --force

echo "Publishing standing engineering guide issue to ${REPO}..."
gh issue create \
  --repo "${REPO}" \
  --title "${TITLE}" \
  --label "${LABEL}" \
  --body-file "${GUIDE_FILE}"
