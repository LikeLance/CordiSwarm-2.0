@echo off
setlocal EnableExtensions
cd /d "%~dp0"
echo CordiSwarm 2.0
where node >nul 2>&1
if errorlevel 1 goto :node
node -e "const [m,v]=process.versions.node.split('.').map(Number);process.exit(m>=24 || m===22 && v>=18 ? 0 : 1)"
if errorlevel 1 goto :node
if not exist "runtime\node_modules\@cordisjs\core\package.json" (
  echo Installing Runtime...
  call npm --prefix runtime ci --no-audit --no-fund
  if errorlevel 1 goto :fail
)
if not exist "web\node_modules\vite\package.json" (
  echo Installing Web...
  call npm --prefix web ci --no-audit --no-fund
  if errorlevel 1 goto :fail
)
if not exist "web\dist\index.html" (
  echo Building Web...
  call npm --prefix web run build
  if errorlevel 1 goto :fail
)
node "scripts\start-workbench.mjs" %1
if errorlevel 1 goto :fail
exit /b 0
:node
echo Please install Node.js 24 LTS or Node.js 22.18+.
:fail
echo Unable to start CordiSwarm. See errors above.
if /i not "%~1"=="--check" if not "%CORDISWARM_NO_BROWSER%"=="1" pause
exit /b 1
