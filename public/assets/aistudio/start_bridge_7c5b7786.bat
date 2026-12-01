@echo off
setlocal
cd /d "%~dp0"
if not exist ".env" (
  echo ERROR: .env file not found. Copy .env.example to .env and configure it.
  pause
  exit /b 1
)
if not exist "devices.json" (
  echo ERROR: devices.json not found. Copy devices.example.json to devices.json.
  pause
  exit /b 1
)
py -m pip install -r requirements.txt
if errorlevel 1 (
  echo ERROR: Python dependencies could not be installed.
  pause
  exit /b 1
)
py zk_bridge.py
pause
