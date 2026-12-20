#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
testdir="$(mktemp -d "${TMPDIR:-/tmp}/cordi-mac-check.XXXXXXXX")"
mount="$testdir/mounted"
dmg="$PWD/output/macos/CordiSwarm-macOS-universal.dmg"
hdiutil attach "$dmg" -readonly -nobrowse -mountpoint "$mount"
test "$(readlink "$mount/Applications")" = /Applications
bundle="$testdir/安装测试 CordiSwarm.app"
ditto "$mount/CordiSwarm.app" "$bundle"
hdiutil detach "$mount"
codesign --verify --strict --deep "$bundle"
for binary in CordiSwarm KeyStore node; do
    lipo "$bundle/Contents/MacOS/$binary" -verify_arch arm64 x86_64
done
echo "Testing on $(uname -m)"
"$bundle/Contents/MacOS/node" -p 'process.arch + " " + process.version'
test ! -d "$bundle/Contents/Resources/app/runtime/store"
if [[ "${GITHUB_ACTIONS:-}" == true ]]; then
    # Use a disposable keychain on the ephemeral macOS runner.
    keychain="$testdir/ci.keychain-db"
    password="$(uuidgen)"
    security create-keychain -p "$password" "$keychain"
    security unlock-keychain -p "$password" "$keychain"
    security default-keychain -s "$keychain"
    security list-keychains -d user -s "$keychain"
fi
"$bundle/Contents/MacOS/CordiSwarm" --smoke-test
node desktop/smoke.mjs "$bundle"
