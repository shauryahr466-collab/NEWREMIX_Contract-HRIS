@echo off
echo =========================================================================
echo   Starting SHRM HRIS - Local-First Mode (Port 3000)
echo   Application Folder: %~dp0
echo   Production Database: E:\SHRM_HRIS\Database.db
echo   Production Storage:  E:\SHRM_HRIS\
echo =========================================================================

:: Ensure Data Directories Exist in E:\SHRM_HRIS\
if not exist "E:\SHRM_HRIS" mkdir "E:\SHRM_HRIS"
if not exist "E:\SHRM_HRIS\Documents" mkdir "E:\SHRM_HRIS\Documents"
if not exist "E:\SHRM_HRIS\Documents\Employees" mkdir "E:\SHRM_HRIS\Documents\Employees"
if not exist "E:\SHRM_HRIS\Backups" mkdir "E:\SHRM_HRIS\Backups"
if not exist "E:\SHRM_HRIS\Imports" mkdir "E:\SHRM_HRIS\Imports"
if not exist "E:\SHRM_HRIS\Exports" mkdir "E:\SHRM_HRIS\Exports"
if not exist "E:\SHRM_HRIS\Logs" mkdir "E:\SHRM_HRIS\Logs"

:: Remove legacy PunchLogs.db sidecar if empty or deprecated backups remain
if exist "E:\SHRM_HRIS\Backups\PunchLogs_backup.db" del /q "E:\SHRM_HRIS\Backups\PunchLogs_backup.db"

:: Set Local Windows Environment Variables
set LOCAL_MODE=true
set LOCAL_DB_PATH=E:\SHRM_HRIS\Database.db
set LOCAL_STORAGE_PATH=E:\SHRM_HRIS
set FIREBASE_OPTIONAL=true
set DISABLE_HMR=true
set DOTENV_CONFIG_QUIET=true
set OPEN_BROWSER=true

echo Starting Node.js / Express HRIS Server (browser opens automatically when port 3000 is ready)...
npm run dev
