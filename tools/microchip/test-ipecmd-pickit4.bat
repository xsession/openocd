@echo off
rem Smoke-test Microchip IPECMD PICkit 4 connectivity for dsPIC33FJ128MC802.
rem Override MPLABX_HOME if MPLAB X is installed elsewhere or at another version.
if not defined MPLABX_HOME set "MPLABX_HOME=C:\Program Files\Microchip\MPLABX\v6.25"
"%MPLABX_HOME%\mplab_platform\mplab_ipe\ipecmd.exe" -TPPK4 -PdsPIC33FJ128MC802 -G
