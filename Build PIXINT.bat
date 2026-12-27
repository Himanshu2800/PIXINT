@echo off
setlocal
cd /d "%~dp0"
set "PIXINT_PY=.venv-windows\Scripts\python.exe"
if not exist "%PIXINT_PY%" (
    echo Run Start PIXINT.bat once before building PIXINT.
    goto failed
)
"%PIXINT_PY%" -m pip install -r requirements.txt "pyinstaller>=6.18,<7"
if errorlevel 1 goto failed
"%PIXINT_PY%" -m compileall -q app.py ai_detector.py custody.py forensics.py windows_entry.py tests
if errorlevel 1 goto failed
"%PIXINT_PY%" -m unittest discover -s tests
if errorlevel 1 goto failed
"%PIXINT_PY%" -m tests.check_signed_c2pa %*
if errorlevel 1 goto failed
"%PIXINT_PY%" -m PyInstaller --onedir --name PIXINT --specpath build ^
    --add-data "templates:templates" --add-data "static:static" ^
    --add-data "forensics.py:." --add-data "ai_detector.py:." ^
    --collect-all c2pa --copy-metadata c2pa-python --copy-metadata opencv-python-headless ^
    windows_entry.py
if errorlevel 1 goto failed
"dist\PIXINT\PIXINT.exe" --help
if errorlevel 1 goto failed
echo Build complete. Open dist\PIXINT\PIXINT.exe. Keep its supporting files with it.
pause
exit /b 0

:failed
echo PIXINT compilation did not complete. See the error above.
pause
exit /b 1
