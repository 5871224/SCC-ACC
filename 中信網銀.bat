@echo off
setlocal

cd /d "%~dp0"

if not exist ".env" (
  echo Missing .env file.
  echo Copy .env.example to .env and fill the CTBC and SQL settings first.
  echo.
  if not defined SCC_ACC_BATCH pause
  exit /b 1
)

rem Use the bundled Node.js (portable package) when present, otherwise the installed one.
set "NODE_EXE=%~dp0runtime\node.exe"
if not exist "%NODE_EXE%" (
  where node >nul 2>nul
  if errorlevel 1 (
    echo Node.js was not found.
    echo Install Node.js, or use the portable package, which includes it.
    echo.
    if not defined SCC_ACC_BATCH pause
    exit /b 1
  )
  set "NODE_EXE=node"
)

if not exist "node_modules\dotenv\package.json" (
  echo Installing Node.js dependencies...
  echo.
  if exist "package-lock.json" (
    call npm ci --no-fund --no-audit
  ) else (
    call npm install --no-fund --no-audit
  )
  if errorlevel 1 (
    echo.
    echo Failed to install dependencies.
    if not defined SCC_ACC_BATCH pause
    exit /b 1
  )
  echo.
)

if /i "%~1"=="--both" goto both
echo Running CTBC download and import flow...
echo.
"%NODE_EXE%" src/index.js --download --import
set EXIT_CODE=%ERRORLEVEL%

echo.
if not "%EXIT_CODE%"=="0" (
  echo Download and import flow failed with exit code %EXIT_CODE%.
) else (
  echo Download and import flow finished.
)
echo.
if not defined SCC_ACC_BATCH pause
exit /b %EXIT_CODE%

:both
"%NODE_EXE%" src/index.js --both
exit /b %ERRORLEVEL%
