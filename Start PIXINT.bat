@echo off
setlocal
cd /d "%~dp0"
set "PIXINT_PY=.venv-windows\Scripts\python.exe"

if exist "%PIXINT_PY%" goto install
py -3.12 -m venv ".venv-windows"
if not errorlevel 1 goto install
python -m venv ".venv-windows"
if errorlevel 1 goto no_python

:install
if exist ".venv-windows\requirements-installed.txt" (
    fc /b "requirements.txt" ".venv-windows\requirements-installed.txt" >nul
    if not errorlevel 1 goto run
)
"%PIXINT_PY%" -m pip install -r "requirements.txt"
if errorlevel 1 goto failed
copy /y "requirements.txt" ".venv-windows\requirements-installed.txt" >nul
if errorlevel 1 goto failed

:run
"%PIXINT_PY%" -m flask --app app launch
if errorlevel 1 goto failed
exit /b 0

:no_python
echo Install 64-bit Python 3.12 with the Python launcher, then open this file again.
pause
exit /b 1

:failed
echo PIXINT could not start. Review the error above.
pause
exit /b 1
