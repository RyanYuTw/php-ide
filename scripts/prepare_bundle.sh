#!/bin/sh
# 打包前置：build release 版 phpls / phpls-lsp，
# 依 Tauri externalBin 慣例放到 app/src-tauri/binaries/<name>-<target-triple>。
set -eu

root="$(cd "$(dirname "$0")/.." && pwd)"
triple="$(rustc -vV | sed -n 's/^host: //p')"

cargo build --release -p phpls -p phpls-lsp
mkdir -p "$root/app/src-tauri/binaries"
cp "$root/target/release/phpls" "$root/app/src-tauri/binaries/phpls-$triple"
cp "$root/target/release/phpls-lsp" "$root/app/src-tauri/binaries/phpls-lsp-$triple"
echo "已準備 binaries（${triple}）"
