@echo off
REM 启动本地 LLM 统一服务（OpenAI 兼容，默认模型 Spark-X2.5-4B）
REM 用法: 双击本文件,或命令行 start-serve.bat
chcp 65001 >nul
if "%LOCAL_LLM_DIR%"=="" set "LOCAL_LLM_DIR=%USERPROFILE%\models\local-llm"
if "%PYTHON_BIN%"=="" set "PYTHON_BIN=python"
if "%LOCAL_LLM_PORT%"=="" set "LOCAL_LLM_PORT=30000"
if "%LOCAL_LLM_DEFAULT_MODEL%"=="" set "LOCAL_LLM_DEFAULT_MODEL=Spark-X2.5-4B"
echo [start] 本地 LLM 服务 http://127.0.0.1:%LOCAL_LLM_PORT%/v1  (models: %LOCAL_LLM_DIR%)
"%PYTHON_BIN%" "%~dp0serve.py" --port %LOCAL_LLM_PORT% --default-model "%LOCAL_LLM_DEFAULT_MODEL%" --model-dir "%LOCAL_LLM_DIR%"
