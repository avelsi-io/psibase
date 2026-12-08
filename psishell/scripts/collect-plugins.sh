#!/bin/sh
# Assemble a plugin directory from built psibase packages.
#
# A node serves each plugin at <service>.<root>/<plugin>.wasm. Until psishell
# fetches plugins from a chain, it reads the same components from disk in the
# matching layout: <out>/<service>/<plugin>.wasm.
#
# The input is a directory of .psi packages (zip archives), e.g.
# <psibase>/build/share/psibase/packages. From each package this takes
# data/<service>/<plugin>.wasm and meta.json; the latter is kept as
# <out>/_meta/<Package>.json because its "exports" list says which service
# provides a WIT namespace when the two names differ (on a chain, the dyn-ld
# service answers that).
#
# usage: collect-plugins.sh <package-dir> <out-dir>
set -eu

if [ "$#" -ne 2 ]; then
    echo "usage: $0 <package-dir> <out-dir>" >&2
    exit 2
fi

packages=$1
out=$2

if ! ls "$packages"/*.psi >/dev/null 2>&1; then
    echo "$0: no .psi packages in $packages" >&2
    exit 1
fi

mkdir -p "$out/_meta"
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

count=0
for package in "$packages"/*.psi; do
    name=$(basename "$package" .psi)
    unpacked="$scratch/$name"
    mkdir -p "$unpacked"
    # Packages without plugins make unzip report "filename not matched".
    unzip -q -o "$package" 'data/*.wasm' meta.json -d "$unpacked" 2>/dev/null || true

    if [ -f "$unpacked/meta.json" ]; then
        cp "$unpacked/meta.json" "$out/_meta/$name.json"
    fi
    for wasm in "$unpacked"/data/*/*.wasm; do
        [ -e "$wasm" ] || continue
        service=$(basename "$(dirname "$wasm")")
        mkdir -p "$out/$service"
        cp "$wasm" "$out/$service/"
        count=$((count + 1))
    done
done

echo "collected $count plugin component(s) into $out"
