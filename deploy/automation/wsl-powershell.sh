#!/usr/bin/env bash
# Use --no-stdin only with a self-contained PowerShell command. All other
# invocations retain the caller's argv, terminal and redirections.
set -eu
if [[ ${1-} != --no-stdin ]]; then
    exec powershell.exe "$@"
fi
if [[ $# != 2 || -z ${2-} || ${2-} == - ]]; then
    echo 'Expected --no-stdin and one inline PowerShell command' >&2
    exit 2
fi
# Stream-json tools have a PTY but no terminal emulator to answer ESC[6n.
exec powershell.exe -NoProfile -NonInteractive -Command "$2" </dev/null
