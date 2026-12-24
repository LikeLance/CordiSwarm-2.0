#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
out="$PWD/output/macos"
mkdir -p "$out"
work="$(mktemp -d "${TMPDIR:-/tmp}/cordiswarm-build.XXXXXXXX")"
# macOS /var is a symlink. Keep npm's project root and the real package directory identical.
work="$(cd -P "$work" && pwd -P)"
image="$work/image"
bundle="$image/CordiSwarm.app"
bin="$bundle/Contents/MacOS"
resources="$bundle/Contents/Resources"
app="$resources/app"
mkdir -p "$bin" "$app"/{web,runtime,licenses}
cp desktop/macos/Info.plist "$bundle/Contents/"
version="$(tr -d '\r\n' < desktop/version.txt)"
plutil -insert CFBundleShortVersionString -string "$version" "$bundle/Contents/Info.plist"
plutil -insert CFBundleVersion -string "$version" "$bundle/Contents/Info.plist"
plutil -lint "$bundle/Contents/Info.plist"
xcrun swift desktop/macos/Icon.swift "$work/CordiSwarm.iconset"
iconutil -c icns -o "$resources/CordiSwarm.icns" "$work/CordiSwarm.iconset"

for arch in arm64 x86_64; do
    flags=(-swift-version 5 -O -target "$arch-apple-macos14.0")
    xcrun swiftc "${flags[@]}" desktop/macos/App.swift -o "$work/CordiSwarm-$arch"
    xcrun swiftc "${flags[@]}" desktop/macos/KeyStore.swift -o "$work/KeyStore-$arch"
done

# Bundle both official Node distributions. No architecture-specific npm addons are required.
version="$(node -p 'process.version')"
[[ "$version" == v24.* ]] || { echo "Use Node.js 24"; exit 1; }
for arch in arm64 x64; do
    dist="node-$version-darwin-$arch"
    curl -fsSL --retry 3 "https://nodejs.org/dist/$version/$dist.tar.gz" -o "$work/$dist.tar.gz"
    tar -xzf "$work/$dist.tar.gz" -C "$work" "$dist/bin/node" "$dist/LICENSE"
    cp "$work/$dist/LICENSE" "$app/licenses/Node.txt"
    cp "$work/$dist/bin/node" "$work/node-${arch/x64/x86_64}"
done
for name in CordiSwarm KeyStore node; do
    lipo -create "$work/$name-arm64" "$work/$name-x86_64" -output "$bin/$name"
    chmod +x "$bin/$name"
    lipo "$bin/$name" -verify_arch arm64 x86_64
    codesign --force --sign - --timestamp=none "$bin/$name"
done

for module in runtime web; do
    npm --prefix "$module" ci --no-fund --no-audit
    npm --prefix "$module" run build
done
cp runtime/package{,-lock}.json "$app/runtime/"
(cd -P "$app/runtime" && npm ci --omit=dev --ignore-scripts --no-fund --no-audit)
cp -R runtime/dist runtime/assets "$app/runtime/"
cp -R web/dist "$app/web/"
cp desktop/host.mjs desktop/version.txt "$app/"
git archive HEAD -- knowledge scripts/np_knowledge.py scripts/np_run.py | tar -xf - -C "$app"
for module in @fontsource-variable/{noto-sans-sc,jetbrains-mono} vue pinia @lucide/vue @vue-flow/{core,background,controls,minimap} pdfjs-dist; do
    for file in "web/node_modules/$module"/LICENSE*; do
        if [[ -f "$file" ]]; then cp "$file" "$app/licenses/${module//\//-}.txt"; fi
    done
done
codesign --force --sign - --timestamp=none "$bundle"
codesign --verify --strict --deep "$bundle"
ln -s /Applications "$image/Applications"
dmg="$out/CordiSwarm-macOS-universal.dmg"
hdiutil create -ov -format UDZO -fs HFS+ -volname 'CordiSwarm' -srcfolder "$image" "$dmg"
hdiutil verify "$dmg"
