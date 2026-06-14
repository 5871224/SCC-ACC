@echo off
REM upload_to_github.bat [public|private]
REM Usage: upload_to_github.bat public

SETLOCAL ENABLEDELAYEDEXPANSION
if "%1"=="" (
  set VISIBILITY=public
) else (
  set VISIBILITY=%1
)

REM Ensure git is available
where git >nul 2>&1
if errorlevel 1 (
  echo git not found in PATH. Please install Git.
  exit /b 1
)

REM Ensure gh is available
where gh >nul 2>&1
if errorlevel 1 (
  echo gh (GitHub CLI) not found in PATH. Please install and login with `gh auth login`.
  exit /b 1
)

REM Initialize git repo if needed
git rev-parse --is-inside-work-tree >nul 2>&1
if errorlevel 1 (
  echo Initializing git repository...
  git init
)

REM Create or update .gitignore and README already present
git add .
REM Commit if there are changes
git diff --cached --quiet
if not errorlevel 1 (
  echo No staged changes to commit.
) else (
  git commit -m "Initial commit"
)

REM Create GitHub repo and push
SET REPO=5871224/SCC-ACC
if /I "%VISIBILITY%"=="public" (
  set GHPARAM=--public
) else (
  set GHPARAM=--private
)

echo Creating GitHub repository %REPO% (%VISIBILITY%) and pushing...
gh repo create %REPO% %GHPARAM% --source=. --remote=origin --push
if errorlevel 1 (
  echo gh repo create failed. Check error messages above.
  exit /b 1
)

echo Done. Remote URL:
git remote get-url origin

ENDLOCAL
