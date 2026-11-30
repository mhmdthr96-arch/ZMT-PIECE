@echo off
setlocal EnableExtensions EnableDelayedExpansion
chcp 65001 >nul 2>&1
title ZMT PIECE - LocalDB diagnostic

echo ============================================================
echo  ZMT PIECE - SQL Server LocalDB diagnostic
echo  Run as Administrator. This does NOT touch your data or .bak
echo ============================================================
echo.

net session >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Please right-click this file and choose "Run as administrator".
  goto :end
)
echo [OK] Administrator rights detected.
echo.

echo --- Windows -------------------------------------------------
powershell -NoProfile -Command "$o = Get-CimInstance Win32_OperatingSystem; Write-Host ('Caption : ' + $o.Caption); Write-Host ('Version : ' + $o.Version); Write-Host ('Build   : ' + $o.BuildNumber); Write-Host ('Arch    : ' + $env:PROCESSOR_ARCHITECTURE)"
echo.

echo --- sqllocaldb ----------------------------------------------
where sqllocaldb >nul 2>&1
if errorlevel 1 (
  echo [WARN] sqllocaldb.exe is not on PATH.
) else (
  where sqllocaldb
)
powershell -NoProfile -Command "try { Write-Host '-- versions --'; sqllocaldb versions; Write-Host '-- instances --'; sqllocaldb info } catch { Write-Host ('sqllocaldb unavailable: ' + $_.Exception.Message) }"
echo.

echo --- Bundled SqlLocalDB.msi ----------------------------------
set "MSI1=%ProgramFiles%\ZMT PIECE\resources\mssql\SqlLocalDB.msi"
set "MSI2=%ProgramFiles(x86)%\ZMT PIECE\resources\mssql\SqlLocalDB.msi"
set "MSI3=%~dp0..\resources\mssql\SqlLocalDB.msi"
set "MSI="
for %%P in ("%MSI1%" "%MSI2%" "%MSI3%") do (
  if not defined MSI if exist "%%~P" (
    set "MSI=%%~P"
    echo Found: %%~P
    for %%F in ("%%~P") do echo Size: %%~zF bytes
  )
)
if not defined MSI (
  echo [ERROR] SqlLocalDB.msi was not found in the usual program folders.
  echo         Reinstall ZMT PIECE 3.4.1 with the x64 installer.
  goto :end
)
echo Expected size is about 63508480 bytes for SQL Server 2022 LocalDB x64.
echo.

echo --- Installing LocalDB with verbose MSI log ------------------
set "LOG=%TEMP%\zmt-localdb-manual.log"
set "MSIEXEC=%SystemRoot%\System32\msiexec.exe"
if not exist "%MSIEXEC%" set "MSIEXEC=msiexec.exe"
if exist "%LOG%" del /q "%LOG%" >nul 2>&1
echo Command: "%MSIEXEC%" /i "%MSI%" IACCEPTSQLLOCALDBLICENSETERMS=YES /L*V "%LOG%" /qn /norestart
"%MSIEXEC%" /i "%MSI%" IACCEPTSQLLOCALDBLICENSETERMS=YES /L*V "%LOG%" /qn /norestart
echo msiexec exit code: %ERRORLEVEL%
echo Log file: %LOG%
echo.

echo --- Last 60 lines of MSI log ---------------------------------
powershell -NoProfile -Command "if (Test-Path -LiteralPath '%LOG%') { Get-Content -LiteralPath '%LOG%' -Tail 60 } else { Write-Host 'No log file was created.' }"
echo.

echo --- Final LocalDB state -------------------------------------
powershell -NoProfile -Command "try { Write-Host '-- instance info --'; sqllocaldb info MSSQLLocalDB; Write-Host '-- start --'; sqllocaldb start MSSQLLocalDB } catch { Write-Host ('LocalDB state unavailable: ' + $_.Exception.Message) }"
echo.
echo Please copy the whole output above and send it for analysis.

:end
echo.
pause
endlocal
