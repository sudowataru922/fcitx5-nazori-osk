#!/bin/sh
set -eu
cd "$(dirname "$0")"
if [ ! -x build/kana-nazori ]; then
    printf '%s\n' "Build the app first: cmake -S . -B build && cmake --build build" >&2
    exit 1
fi
exec build/kana-nazori "$@"
