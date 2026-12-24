#Requires -Version 7
param([switch]$SkipBuild)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$root = Split-Path $PSScriptRoot
Set-Location -LiteralPath $root
$out = Join-Path $root 'output/desktop'
$cache = Join-Path $out 'cache'
$stage = Join-Path $out ('package-' + [guid]::NewGuid())
$app = Join-Path $stage 'app'
$notices = Join-Path $app 'licenses'
$setup = Join-Path $out 'CordiSwarm-Setup-x64.exe'
$csc = "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
$node = (Get-Command node.exe).Source
$version = & $node -p 'process.version'
if ((& $node -p 'process.platform+"-"+process.arch') -ne 'win32-x64' -or $version -notlike 'v24.*') {
    throw '请使用 Windows x64 Node.js 24 构建。'
}
New-Item -ItemType Directory -Force -Path $cache,$notices,"$app/runtime","$app/web" | Out-Null
function Get-CordiBuildTool([string]$Uri, [string]$Name) {
    $file = Join-Path $cache $Name
    if (!(Test-Path -LiteralPath $file)) {
        Invoke-WebRequest -Uri $Uri -OutFile "$file.download" -TimeoutSec 180
        Move-Item -LiteralPath "$file.download" -Destination $file
    }
}
Get-CordiBuildTool "https://raw.githubusercontent.com/nodejs/node/$version/LICENSE" "node-$version.txt"
Get-CordiBuildTool 'https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/1.0.4258.31/microsoft.web.webview2.1.0.4258.31.nupkg' 'WebView2.zip'
Get-CordiBuildTool 'https://go.microsoft.com/fwlink/p/?LinkId=2124703' 'MicrosoftEdgeWebview2Setup.exe'
Get-CordiBuildTool 'https://registry.npmjs.org/7zip-bin/-/7zip-bin-5.2.0.tgz' '7zip.tgz'
Get-CordiBuildTool 'https://github.com/electron-userland/electron-builder-binaries/releases/download/nsis-3.0.5.0/nsis-3.0.5.0.7z' 'nsis.7z'
$bootstrapper = Join-Path $cache 'MicrosoftEdgeWebview2Setup.exe'
if ((Get-AuthenticodeSignature -LiteralPath $bootstrapper).Status -ne 'Valid') { throw 'WebView2 安装器签名验证失败' }
if (!(Test-Path "$cache/wv/lib/net462/Microsoft.Web.WebView2.Core.dll")) {
    Expand-Archive -LiteralPath "$cache/WebView2.zip" -DestinationPath "$cache/wv" -Force
}
if (!(Test-Path "$cache/nsis/makensis.exe")) {
    tar -xzf "$cache/7zip.tgz" -C $cache package/win/x64/7za.exe
    & "$cache/package/win/x64/7za.exe" x "$cache/nsis.7z" "-o$cache/nsis" -y | Out-Null
}

# The portable NSIS bundle stores these UTF-8 files without an encoding marker.
foreach ($language in Get-ChildItem -LiteralPath "$cache/nsis/Contrib/Language files" -Filter "SimpChinese.*") {
    $text = Get-Content -LiteralPath $language.FullName -Raw -Encoding utf8
    Set-Content -LiteralPath $language.FullName -Value $text -Encoding utf8BOM -NoNewline
}
if (!$SkipBuild) {
    foreach ($component in 'runtime','web') {
        npm.cmd --prefix $component ci --no-audit --no-fund
        npm.cmd --prefix $component run build
    }
}
# Only ship runtime dependencies, compiled UI, and tracked knowledge files.
Copy-Item -LiteralPath $node -Destination "$app/node.exe"
Copy-Item -LiteralPath "$PSScriptRoot/host.mjs", "$PSScriptRoot/version.txt" -Destination $app
$appVersion = (Get-Content -LiteralPath "$app/version.txt" -Raw).Trim()
if ($appVersion -notmatch '^\d+\.\d+\.\d+$') { throw 'desktop/version.txt 需要使用 x.y.z 版本号。' }
(Get-Content -LiteralPath "$PSScriptRoot/app.manifest" -Raw).Replace('__VERSION__', $appVersion) | Set-Content "$out/app.manifest"
'[assembly: System.Reflection.AssemblyVersion("' + $appVersion + '.0")]' | Set-Content "$out/version.cs"
Copy-Item -LiteralPath runtime/package.json,runtime/package-lock.json -Destination "$app/runtime"
npm.cmd --prefix "$app/runtime" ci --prefer-offline --omit=dev --no-audit --no-fund --ignore-scripts
Copy-Item -LiteralPath runtime/dist -Destination "$app/runtime" -Recurse
Copy-Item -LiteralPath runtime/assets -Destination "$app/runtime" -Recurse
Copy-Item -LiteralPath web/dist -Destination "$app/web" -Recurse
git archive --format=tar "--output=$out/content.tar" HEAD -- knowledge scripts/np_knowledge.py scripts/np_run.py
tar -xf "$out/content.tar" -C $app
Copy-Item -LiteralPath "$cache/node-$version.txt" -Destination "$notices/Node.txt"
Copy-Item -LiteralPath "$cache/wv/LICENSE.txt" -Destination "$notices/WebView2.txt"
Copy-Item -LiteralPath "$cache/wv/NOTICE.txt" -Destination "$notices/WebView2-NOTICE.txt"
foreach ($module in '@fontsource-variable/noto-sans-sc','@fontsource-variable/jetbrains-mono','vue','pinia','@lucide/vue','@vue-flow/core','@vue-flow/background','@vue-flow/controls','@vue-flow/minimap','pdfjs-dist') {
    $license = Get-ChildItem "web/node_modules/$module" -File -Filter 'LICENSE*' | Select-Object -First 1
    if ($license) { Copy-Item -LiteralPath $license.FullName -Destination "$notices/$($module.Replace('/','-')).txt" }
}
$net = "$cache/wv/lib/net462"
Copy-Item -LiteralPath "$net/Microsoft.Web.WebView2.Core.dll","$net/Microsoft.Web.WebView2.WinForms.dll","$cache/wv/runtimes/win-x64/native/WebView2Loader.dll" -Destination $stage
& $csc /nologo /optimize+ /target:exe /platform:x64 "/out:$app\KeyStore.exe" /r:System.Security.dll "$PSScriptRoot\KeyStore.cs"
& $csc /nologo /optimize+ /target:winexe /platform:x64 /codepage:65001 "/win32icon:$PSScriptRoot\CordiSwarm.ico" "/win32manifest:$out\app.manifest" "/out:$stage\CordiSwarm.exe" /r:System.Windows.Forms.dll /r:System.Drawing.dll "/r:$stage\Microsoft.Web.WebView2.Core.dll" "/r:$stage\Microsoft.Web.WebView2.WinForms.dll" "$PSScriptRoot\CordiSwarm.cs" "$out\version.cs"

# Generate uninstall commands strictly from the staged files. User data lives elsewhere.
$items = Get-ChildItem -LiteralPath $stage -Recurse -Force
$commands = foreach ($item in ($items | Sort-Object { $_.FullName.Length } -Descending)) {
    $verb = if ($item.PSIsContainer) { 'RMDir' } else { 'Delete' }
    $verb + ' "$INSTDIR\' + [IO.Path]::GetRelativePath($stage, $item.FullName).Replace('$','$$') + '"'
}
$commands | Set-Content -LiteralPath "$out\cleanup.nsh" -Encoding utf8BOM
& "$cache/nsis/makensis.exe" /V2 "/DAPP_VERSION=$appVersion" "/DSTAGE=$stage" "/DOUTPUT=$setup" "/DBOOTSTRAPPER=$bootstrapper" "/DCLEANUP=$out\cleanup.nsh" "$PSScriptRoot\installer.nsi"
Get-Item -LiteralPath $setup | Select-Object FullName,Length
