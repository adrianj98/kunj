#!/bin/sh
# Host half of the aws preset: runs on this computer, never in the container
# (docs/specs/preset-host-half.md). Mints role credentials from the profile's login (an SSO session
# included; never the SSO token itself) and leaves, under $KUNJ_HOST_OUT:
#   .aws/kunj/<profile>.json  the credentials, in credential_process format
#   .aws/kunj/config          [default] and [profile <profile>], each reading that file
#   .kunj-refresh             when they expire, so kunj runs this again before then
set -eu
p="${KUNJ_TOOL_VERSION:-}"
[ -n "$p" ] || p=default
case "$p" in *[!A-Za-z0-9._+=@-]*) echo "aws: invalid profile '$p'" >&2; exit 1 ;; esac
command -v aws >/dev/null 2>&1 || { echo "aws: the AWS CLI is not installed on this computer" >&2; exit 1; }
creds="$(aws configure export-credentials --profile "$p" --format process)" || {
  echo "aws: no credentials for profile $p; run: aws sso login --profile $p" >&2
  exit 1
}
region="$(aws configure get region --profile "$p" 2>/dev/null || true)"
mkdir -p "$KUNJ_HOST_OUT/.aws/kunj"
printf '%s\n' "$creds" > "$KUNJ_HOST_OUT/.aws/kunj/$p.json"
section() {
  printf '[%s]\n' "$1"
  [ -z "$region" ] || printf 'region = %s\n' "$region"
  printf 'credential_process = cat %s/.aws/kunj/%s.json\n\n' "$KUNJ_CONTAINER_HOME" "$p"
}
{
  section default
  [ "$p" = default ] || section "profile $p"
} > "$KUNJ_HOST_OUT/.aws/kunj/config"
printf '%s\n' "$creds" | sed -n 's/.*"Expiration"[^"]*"\([^"]*\)".*/\1/p' | head -n 1 > "$KUNJ_HOST_OUT/.kunj-refresh"
