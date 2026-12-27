@echo off
setlocal
cd /d "%~dp0"
set "PIXINT_PY=.venv-windows\Scripts\python.exe"
if not exist "%PIXINT_PY%" (
    echo Start PIXINT once to create its Python environment, then run this setup.
    goto failed
)
"%PIXINT_PY%" -m pip install "torch>=2.7,<3" "torchvision>=0.22,<1" --index-url https://download.pytorch.org/whl/cpu
if errorlevel 1 goto failed
"%PIXINT_PY%" -m pip install "timm>=1.0,<2" "safetensors>=0.5,<1"
if errorlevel 1 goto failed
"%PIXINT_PY%" -m flask --app app setup-ai-detector
if errorlevel 1 goto failed
echo Setup complete. Open the evidence page and choose Run pixel detector.
pause
exit /b 0

:failed
echo AI detector setup did not complete. See the message above.
pause
exit /b 1
