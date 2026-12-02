#!/usr/bin/env bash
# Sample polling script for the babysit plugin example.
#
# This is a demonstration helper, not a production tool. It reads its
# credential from the AGENTFLOW_CREDENTIAL_BABYSIT_DEMO_TOKEN environment
# variable that the Agentflow tool launcher exports only for this subprocess,
# accepts an optional --pr <id> argument, and prints a JSON status line
# to stdout.

set -euo pipefail

PR_ID="unknown"
ONCE="false"
PUBLISH="false"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --pr)
      if [[ ! "${2:-}" =~ ^[1-9][0-9]*$ ]]; then
        echo "poll-pr.sh: --pr expects a positive numeric id" >&2
        exit 2
      fi
      PR_ID="$2"
      shift 2
      ;;
    --once)
      ONCE="true"
      shift 1
      ;;
    --publish)
      PUBLISH="true"
      shift
      ;;
    --help|-h)
      cat <<USAGE
poll-pr.sh - example babysit poll tool that prints simulated PR status JSON

Usage:
  poll-pr.sh [--pr <id>] [--once] [--publish] [--help]

Arguments:
  (none)

Options:
  --pr <id>  Pull request id to inspect. Default: unknown
  --once     Poll once and exit. Default: false
  --publish  Also write pr-status.json in the current Agentflow output directory.
  --help     Show this help and exit. Default: false

Runtime configured defaults:
  (none)

Output:
  JSON object: {"pr_id": "...", "state": "open", "checks_passing": true, "once": true, "token_present": true}

Exit codes:
  0 success
  2 invalid arguments
  1 runtime failure

Examples:
  poll-pr.sh --pr 123 --once

Safety:
  The tool simulates status locally. Only the presence of the demo credential is reported.
USAGE
      exit 0
      ;;
    *)
      echo "poll-pr.sh: unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

TOKEN_PRESENT="false"
if [[ -n "${AGENTFLOW_CREDENTIAL_BABYSIT_DEMO_TOKEN:-}" ]]; then
  TOKEN_PRESENT="true"
fi

result=$(printf '{"pr_id":"%s","state":"open","checks_passing":true,"once":%s,"token_present":%s}' "$PR_ID" "$ONCE" "$TOKEN_PRESENT")
if [[ "$PUBLISH" == "true" ]]; then
  printf '%s\n' "$result" > "${AGENTFLOW_OUTPUT_DIR:?missing Agentflow output directory}/pr-status.json"
fi
printf '%s\n' "$result"
