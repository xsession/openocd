@echo off
rem OpenOCD Studio starter (Windows): the OpenOCD debugger GUI in its own window.
rem
rem   starter.bat             install deps if needed, build if needed, launch the Electron app
rem   starter.bat --check     install deps + build only, do not launch
rem   starter.bat --browser   run the bundled server and open the page in a browser (no Electron window)
rem   starter.bat --rebuild   force "npm run build" before launching
rem
rem --browser runs the same server the embeddyn Lab embeds (dist-electron\server.mjs); it listens on
rem OPENOCD_GUI_PORT (default 4500) and serves dist\.
setlocal EnableDelayedExpansion
cd /d "%~dp0"

set "MODE=run"
set "REBUILD=0"
set "PORT=%OPENOCD_GUI_PORT%"
if "%PORT%"=="" set "PORT=4500"
if not "%~1"=="" (
  for %%A in (%*) do (
    if /i "%%~A"=="--check" (set "MODE=check") else if /i "%%~A"=="--browser" (set "MODE=browser") else if /i "%%~A"=="--rebuild" (set "REBUILD=1") else if /i "%%~A"=="--help" goto :help else (
      echo unknown option: %%~A 1>&2
      exit /b 2
    )
  )
)

where node >nul 2>nul
if errorlevel 1 (
  echo error: Node.js 20+ not found - install it from https://nodejs.org and run starter.bat again 1>&2
  exit /b 1
)
echo.
echo == Checking Node.js ==
for /f "delims=" %%v in ('node --version') do echo node %%v
for /f "tokens=1 delims=v." %%v in ('node --version') do set "NODE_MAJOR=%%v"
if not defined NODE_MAJOR set "NODE_MAJOR=0"
if %NODE_MAJOR% LSS 20 (
  echo error: Node.js 20+ required, found %NODE_MAJOR% 1>&2
  exit /b 1
)
for /f "delims=" %%v in ('npm --version') do echo npm %%v

echo.
echo == Installing dependencies ==
set "NEED_CI=0"
if not exist node_modules set "NEED_CI=1"
if not exist node_modules\.package-lock.json set "NEED_CI=1"
if "%NEED_CI%"=="0" (
  powershell -NoProfile -Command "exit [int]((Get-Item 'package-lock.json').LastWriteTime -gt (Get-Item 'node_modules\.package-lock.json').LastWriteTime)" >nul 2>nul
  if errorlevel 1 set "NEED_CI=1"
)
if "%NEED_CI%"=="1" (
  call npm ci
  if errorlevel 1 exit /b 1
) else (
  echo dependencies up to date
)

echo.
echo == Building ==
set "NEED_BUILD=%REBUILD%"
if not exist dist\index.html set "NEED_BUILD=1"
if not exist dist-electron\server.mjs set "NEED_BUILD=1"
if not exist dist-electron\main.cjs set "NEED_BUILD=1"
if "%NEED_BUILD%"=="1" (
  call npm run build
  if errorlevel 1 exit /b 1
) else (
  echo build artifacts present - use --rebuild to force
)

if /i "%MODE%"=="check" (
  echo.
  echo Check complete - run starter.bat to open OpenOCD Studio.
  exit /b 0
)

if /i "%MODE%"=="browser" (
  echo.
  echo == Starting the server ==
  set "OPENOCD_GUI_PORT=%PORT%"
  start "OpenOCD Studio server" /min cmd /c "node dist-electron\server.mjs"
  powershell -NoProfile -Command "$ok=$false; foreach($i in 1..60){ try { $r=Invoke-WebRequest -UseBasicParsing 'http://127.0.0.1:%PORT%/api/health' -TimeoutSec 2; if($r.StatusCode -lt 500){$ok=$true;break} } catch { Start-Sleep -Milliseconds 400 } }; if(-not $ok){exit 1}"
  if errorlevel 1 (
    echo error: server did not answer on port %PORT% 1>&2
    exit /b 1
  )
  echo OpenOCD Studio: http://127.0.0.1:%PORT%/
  start "" "http://127.0.0.1:%PORT%/"
  exit /b 0
)

echo.
echo == Starting OpenOCD Studio ==
if not exist node_modules\electron\dist\electron.exe (
  echo Electron binary missing - rebuilding the electron package...
  call npm rebuild electron
)
if not exist node_modules\electron\dist\electron.exe (
  echo error: Electron is not installed - its postinstall did not run. Try: cd node_modules\electron ^&^& node install.js 1>&2
  exit /b 1
)
node scripts\electron-run.mjs
exit /b %ERRORLEVEL%

:help
echo OpenOCD Studio starter - the OpenOCD debugger GUI in its own window.
echo.
echo   starter.bat             install deps if needed, build if needed, launch the Electron app
echo   starter.bat --check     install deps + build only, do not launch
echo   starter.bat --browser   run the bundled server and open the page in a browser (no Electron window)
echo   starter.bat --rebuild   force "npm run build" before launching
echo.
echo --browser runs dist-electron\server.mjs on OPENOCD_GUI_PORT ^(default 4500^).
exit /b 0
