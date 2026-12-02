#!/bin/sh
# kunj preset: aws — AWS CLI v2 into /usr/local, with credentials minted on this computer.
# tools: { "aws": "<profile>" } (a profile of this computer's AWS config; true means "default")
# The host half, aws.host.sh, runs on the laptop at every ct start, ct agent and before the
# credentials expire, and delivers ~/.aws/kunj/ (docs/specs/preset-host-half.md). This half only
# installs the CLI and points AWS_CONFIG_FILE there; it never holds a secret.
# Allowlist mode needs awscli.amazonaws.com here, and later the AWS services the code calls.
set -eu
. "$(dirname "$0")/_lib.sh"
kunj_check_words '[A-Za-z0-9._+=@-]*'
if ! aws --version 2>/dev/null | grep -q '^aws-cli/2'; then
  kunj_need curl; kunj_need_pkg unzip
  a="$(kunj_arch)"
  tmp="$(mktemp -d)"
  curl -fsSL "https://awscli.amazonaws.com/awscli-exe-linux-$a.zip" -o "$tmp/awscli.zip"
  unzip -q "$tmp/awscli.zip" -d "$tmp"
  "$tmp/aws/install" --install-dir /usr/local/aws-cli --bin-dir "$KUNJ_PREFIX/bin" --update
  rm -rf "$tmp"
fi
home="$(getent passwd "$KUNJ_TOOL_USER" 2>/dev/null | cut -d: -f6)"
[ -n "$home" ] || home="/home/$KUNJ_TOOL_USER"
kunj_env "AWS_CONFIG_FILE=$home/.aws/kunj/config"
kunj_done "$("$KUNJ_PREFIX/bin/aws" --version 2>&1 | sed 's#^aws-cli/\([^ ]*\).*#\1#')"
