@echo off
setlocal
cd /d "%~dp0" || exit /b 1
chcp 65001 >nul
set "SCC_ACC_BATCH=1"
if not exist "work" mkdir "work"
set "LOG=work\import.log"
>>"%LOG%" echo [%date% %time%] CTBC + SHOPLINE start
call "中信網銀.bat" --both 2>>"%LOG%"
set "RESULT=%ERRORLEVEL%"
>>"%LOG%" echo [%date% %time%] complete exit=%RESULT%
exit /b %RESULT%
