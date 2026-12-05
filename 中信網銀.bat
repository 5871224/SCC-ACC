@echo off
setlocal

cd /d "%~dp0"

if not exist ".env" (
  echo Missing .env file.
  echo Copy .env.example to .env and fill the CTBC and SQL settings first.
  echo.
  pause
  exit /b 1
)

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found in PATH.
  echo Install Node.js or open a terminal where node is available.
  echo.
  pause
  exit /b 1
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
    pause
    exit /b 1
  )
  echo.
)

echo Running CTBC download and import flow...
echo.
node src/index.js --download --import
set EXIT_CODE=%ERRORLEVEL%

echo.
if not "%EXIT_CODE%"=="0" (
  echo Download and import flow failed with exit code %EXIT_CODE%.
) else (
  echo Download and import flow finished.
)
echo.
pause
exit /b %EXIT_CODE%
