@echo off
chcp 65001 >nul
setlocal
REM Indexa una UNIDAD completa (D:\) o una carpeta, sin elegir carpeta a carpeta, y crea un proyecto cifrado (.fbp).
REM Uso:  indexar-lote.bat "D:\" "D-indice.fbp" CLAVE [opciones]     (opciones: --simular --excluir=a,b --tipos=pdf,docx --max-mb=400 --originales --reiniciar)
REM Sin parametros: te pregunta unidad, salida y clave. Se puede interrumpir con Ctrl+C y volver a lanzar: continua donde lo dejo.
cd /d "%~dp0.."
if not exist node_modules\playwright-core (echo Instalando playwright-core una vez... & call npm i playwright-core --no-save)
if "%~3"=="" goto preguntar
set "SRC=%~1"
set "OUT=%~2"
set "KEY=%~3"
shift
shift
shift
goto lanzar
:preguntar
echo Indexado de unidad completa. Todo es local; nada sale de este equipo.
set /p SRC=Unidad o carpeta a analizar (ej. D:\ ): 
set /p OUT=Fichero de salida (ej. D-indice.fbp): 
set /p KEY=Contrasena para cifrar (minimo 6; se vera al escribirla): 
set /p SIM=Solo contar ficheros sin indexar? (s/n): 
if /i "%SIM%"=="s" set "EXTRA=--simular"
:lanzar
if "%SRC:~-1%"=="\" set "SRC=%SRC:~0,-1%"
if "%SRC:~-1%"==":" set "SRC=%SRC%\."
node cli\indexar-lote.mjs "%SRC%" "%OUT%" --clave=%KEY% %EXTRA% %1 %2 %3 %4 %5 %6 %7 %8
pause
