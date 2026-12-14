@echo off
REM Double-click this file to start the proxy agent. No commands to type.
cd /d "%~dp0"

REM Everything below runs the venv's own python.exe directly, so nothing here
REM depends on "python" being on PATH once the venv exists.
if exist venv\Scripts\python.exe goto have_venv

REM Pick an interpreter to build the venv with. The pinned packages in
REM requirements.txt have ready-made Windows builds for Python 3.10-3.13 only; on a
REM newer Python, pip tries to compile them and fails without a C++ compiler. So
REM ask the "py" launcher for a supported version first (it finds installs that
REM aren't on PATH), then fall back to plain "python".
set "PY="
for %%V in (3.13 3.12 3.11 3.10) do (
    if not defined PY (
        py -%%V -c "import sys" >nul 2>nul && set "PY=py -%%V"
    )
)
if not defined PY (
    python -c "import sys; sys.exit(0 if (3, 10) <= sys.version_info[:2] <= (3, 13) else 1)" >nul 2>nul && set "PY=python"
)
if not defined PY (
    echo Couldn't find a Python between 3.10 and 3.13.
    echo Newer or older versions that are installed can't be used for this.
    echo Install Python 3.13 from https://www.python.org/downloads/ and run this again.
    echo It can sit alongside any other Python you already have.
    pause
    exit /b 1
)

echo Setting up with %PY% ^(first run only^)...
%PY% -m venv venv
if errorlevel 1 (
    echo Creating the venv folder failed.
    pause
    exit /b 1
)

:have_venv
venv\Scripts\python.exe -m pip install -q --upgrade pip
venv\Scripts\python.exe -m pip install -q -r requirements.txt
if errorlevel 1 (
    echo.
    echo Installing the required packages failed.
    echo If the venv folder was built with a Python newer than 3.13 or older than
    echo 3.10, delete the venv folder next to this file and run this again.
    pause
    exit /b 1
)

if not exist config.yaml (
    copy config.example.yaml config.yaml
)

echo Starting AOS8-10-Migrator proxy agent... look for its icon in the system tray.
venv\Scripts\python.exe tray.py
pause
