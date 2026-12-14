#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
if command -v node >/dev/null 2>&1; then
    node --test tests/*.test.cjs
fi
# Rough-trace dictionary: generate the full Mozc dictionary once
# (downloads ~60 MB, cached under tools/generated/cache). Failure is
# non-fatal: the app then uses the bundled seed dictionary.
# Opt out with KANA_NAZORI_NO_DICT_DOWNLOAD=1.
if [ ! -f tools/generated/RoughDictionary.js ] \
        && [ -z "${KANA_NAZORI_NO_DICT_DOWNLOAD:-}" ] \
        && command -v python3 >/dev/null 2>&1; then
    python3 tools/generate-dictionary.py || \
        echo "warning: dictionary generation failed; using seed dictionary" >&2
fi
# Qt discovery: honor CMAKE_PREFIX_PATH / QT_PREFIX, otherwise look for an
# aqtinstall tree (used in Muse's build environment). On the surface the
# system Qt is found without any of this.
if [ -z "${CMAKE_PREFIX_PATH:-}" ]; then
    if [ -n "${QT_PREFIX:-}" ]; then
        CMAKE_PREFIX_PATH=$QT_PREFIX
    else
        for cand in "$HOME"/workspace/.qt/*/gcc_64 "$HOME"/Qt/*/gcc_64; do
            if [ -d "$cand/lib/cmake/Qt6" ]; then
                CMAKE_PREFIX_PATH=$cand
                # Muse's build VM has no GL dev package; a stub prefix
                # provides the headers/symlinks Qt's CMake config needs.
                if [ -d "$HOME/workspace/.glstub/lib" ]; then
                    CMAKE_PREFIX_PATH="$CMAKE_PREFIX_PATH:$HOME/workspace/.glstub"
                fi
                break
            fi
        done
    fi
    if [ -n "${CMAKE_PREFIX_PATH:-}" ]; then
        export CMAKE_PREFIX_PATH
    fi
fi
cmake -S . -B build -DCMAKE_BUILD_TYPE=RelWithDebInfo
cmake --build build
if [ -f build/CTestTestfile.cmake ]; then
    ctest --test-dir build --output-on-failure
fi
cmake --build build --target all_qmllint
# Smoke run in a throwaway HOME/config so it never touches the real
# kwinrulesrc or settings; auto KWin rule registration is opted out.
smoke_home=$(mktemp -d)
trap 'rm -rf "$smoke_home"' EXIT
# The aqt Qt in Muse's build VM needs the GL stub on the loader path.
if [ -d "$HOME/workspace/.glstub/lib" ]; then
    LD_LIBRARY_PATH="$HOME/workspace/.glstub/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
    export LD_LIBRARY_PATH
fi
status=0
timeout 5 env QT_QPA_PLATFORM=offscreen HOME="$smoke_home" \
    XDG_CONFIG_HOME="$smoke_home/.config" \
    XDG_RUNTIME_DIR="$smoke_home" KANA_NAZORI_NO_KWIN_RULE=1 \
    ./build/kana-nazori >/tmp/kana-nazori-smoke.log 2>&1 || status=$?
if [ "$status" -ne 0 ] && [ "$status" -ne 124 ]; then
    cat /tmp/kana-nazori-smoke.log >&2
    exit 1
fi
cat /tmp/kana-nazori-smoke.log >&2
