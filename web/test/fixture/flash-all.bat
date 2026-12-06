@echo off
rem DiamaneOS fixture for the Fairphone 6: a clean install from the bootloader.
rem This erases all data on the phone.
rem It writes Fairphone's FP6.QREL.16.111.0 firmware first. Do not run it on a phone that already runs a newer Fairphone release.
rem The phone restarts into fastbootd for the system partitions, then back into the bootloader.
rem This build is signed with public test keys: keep the bootloader unlocked while it is installed.
rem To lock it anyway, run the script with the argument lock. It warns and asks first.
setlocal
set "PSModulePath=%SystemRoot%\system32\WindowsPowerShell\v1.0\Modules"
cd /d "%~dp0"

where fastboot >nul 2>&1 || (echo fastboot is not installed ^(Android platform-tools^). & exit /b 1)
fastboot getvar product 2>&1 | findstr /r /c:"product: *FP6" | findstr /v /r /c:"product: *FP6[0-9A-Za-z_.]" /c:"product: *FP6-" >nul || fastboot getvar product 2>&1 | findstr /r /c:"product: *FP6_US" | findstr /v /r /c:"product: *FP6_US[0-9A-Za-z_.]" /c:"product: *FP6_US-" >nul || (echo This image set is for the Fairphone 6 ^(FP6 or FP6_US^). Connect that phone in fastboot mode. & exit /b 1)
fastboot getvar is-userspace 2>&1 | findstr /r /c:"is-userspace: *no" | findstr /v /r /c:"is-userspace: *no[0-9A-Za-z_.]" /c:"is-userspace: *no-" >nul || (echo The phone is in fastbootd. Run 'fastboot reboot bootloader' and start again. & exit /b 1)
fastboot getvar unlocked 2>&1 | findstr /r /c:"unlocked: *yes" | findstr /v /r /c:"unlocked: *yes[0-9A-Za-z_.]" /c:"unlocked: *yes-" >nul || (echo The bootloader is locked. Unlock it as https://diamaneos.de/install/cli/ describes, then start again. & exit /b 1)
fastboot oem device-info 2>&1 | findstr /c:"Device critical unlocked: true" >nul || (echo The critical partitions are locked, and the firmware is written to them. Run 'fastboot flashing unlock_critical' as https://diamaneos.de/install/cli/ describes ^(it erases the phone^), then start again. & exit /b 1)
if not "%~1"=="" if not "%~1"=="lock" (echo Run the script without arguments, or with lock to lock the bootloader after the install. & exit /b 1)
if not "%~2"=="" (echo Run the script without arguments, or with lock to lock the bootloader after the install. & exit /b 1)
set "lock="
if "%~1"=="lock" (call :confirm || exit /b 1)
if "%~1"=="lock" set "lock=yes"
where powershell >nul 2>&1 || (echo PowerShell is required to check SHA256SUMS. & exit /b 1)
powershell -NoProfile -NonInteractive -Command "$ErrorActionPreference='Stop'; $seen=@{}; Get-Content -LiteralPath 'SHA256SUMS' | ForEach-Object { if ($_ -notmatch '^([a-f0-9]{64})  ([A-Za-z0-9][A-Za-z0-9._-]*)$') { throw 'Malformed checksums' }; $digest=$Matches[1]; $name=$Matches[2]; if ($seen.ContainsKey($name)) { throw 'Duplicate checksum' }; $seen[$name]=$true; if ((Get-FileHash -Algorithm SHA256 -LiteralPath $name).Hash.ToLowerInvariant() -ne $digest) { throw 'Checksum mismatch' } }; if ($seen.Count -eq 0) { throw 'No checksums' }" || exit /b 1

echo DiamaneOS fixture for the Fairphone 6: a clean install from the bootloader.
echo This erases all data on the phone.
echo It writes Fairphone's FP6.QREL.16.111.0 firmware first. Do not run it on a phone that already runs a newer Fairphone release.
echo The phone restarts into fastbootd for the system partitions, then back into the bootloader.
echo This build is signed with public test keys: keep the bootloader unlocked while it is installed.
if not "%lock%"=="yes" echo To lock it anyway, run the script with the argument lock. It warns and asks first.
fastboot flash abl_a abl.elf || exit /b 1
fastboot flash abl_b abl.elf || exit /b 1
fastboot flash logfs logfs_ufs_8mb.bin || exit /b 1
fastboot flash storsec storsec.mbn || exit /b 1
fastboot flash modemst1 modemst1.img || exit /b 1
fastboot flash modemst2 modemst2.img || exit /b 1
fastboot getvar snapshot-update-status 2>&1 | findstr /r /c:"snapshot-update-status: *[a-z]" | findstr /v /r /c:"snapshot-update-status: *none" >nul || goto no_snapshot
fastboot snapshot-update cancel || exit /b 1
:no_snapshot
fastboot flash boot_a boot.img || exit /b 1
fastboot flash vbmeta_a vbmeta.img || exit /b 1
fastboot flash misc misc.img || exit /b 1
fastboot --set-active=a || exit /b 1
call :checkslot a || exit /b 1
fastboot reboot fastboot || exit /b 1
call :waitfor yes "fastbootd" || exit /b 1
fastboot wipe-super super_empty.img || exit /b 1
fastboot flash system_a system.img || exit /b 1
fastboot flash vendor_a vendor.img || exit /b 1
fastboot reboot-bootloader || exit /b 1
call :waitfor no "the bootloader" || exit /b 1
fastboot flash frp frp.img || exit /b 1
fastboot flash metadata metadata.img || exit /b 1
fastboot flash misc misc.img || exit /b 1
fastboot flash userdata userdata.img || exit /b 1
if not "%lock%"=="yes" goto unlocked
fastboot flash avb_custom_key avb_pkmd.bin || exit /b 1
fastboot --set-active=a || exit /b 1
call :checkslot a || exit /b 1
fastboot reboot-bootloader || exit /b 1
echo WARNING: this build is signed with the public test keys, which anyone can download. A phone locked with it accepts any image or update signed with them, so the lock does not protect it. Lock it only for a test. Then unlock it again. To keep the phone locked, install a release or a build signed with your own keys.
echo Keep OEM unlocking on in the setup, so that you can unlock the phone again.
echo To lock, first check that fastboot flashing get_unlock_ability reports 1, or stop there. Then run fastboot flashing lock_critical and confirm on the phone. It wipes the phone and comes back to the bootloader by itself. Then fastboot flashing get_unlock_ability must report 1 again, or stop there. Then run fastboot flashing lock and confirm on the phone. If Android starts after lock_critical instead, do not lock: start the bootloader and install again.
exit /b 0
:unlocked
fastboot --set-active=a || exit /b 1
call :checkslot a || exit /b 1
fastboot reboot || exit /b 1
exit /b 0

:checkslot
powershell -NoProfile -NonInteractive -Command "$reply=@(& fastboot getvar current-slot 2>&1); if ($LASTEXITCODE -ne 0) { exit 1 }; $slots=@($reply | ForEach-Object { $_.ToString().Trim() } | Where-Object { $_ -match '^(\(bootloader\)\s*)?current-slot:' }); if ($slots.Count -ne 1 -or $slots[0] -notmatch '^(\(bootloader\)\s*)?current-slot:\s*%1$') { exit 1 }" || exit /b 1
exit /b 0

:waitfor
echo Waiting for %~2.
set n=0
:waitfor_poll
fastboot getvar is-userspace 2>&1 | findstr /r /c:"is-userspace: *%1" >nul && exit /b 0
set /a n+=1
if %n% geq 90 (echo The phone did not reach %~2. Hold Power and Volume down until it restarts into the bootloader, then run this script again. & exit /b 1)
ping -n 3 127.0.0.1 >nul
goto waitfor_poll

:confirm
echo WARNING: this build is signed with the public test keys, which anyone can download. A phone locked with it accepts any image or update signed with them, so the lock does not protect it. Lock it only for a test. Then unlock it again. To keep the phone locked, install a release or a build signed with your own keys.
echo If the phone ran a locked build before, answer no, run fastboot oem reset-rollback, then run the script again. Otherwise the test build will not start once locked.
setlocal EnableDelayedExpansion
set "answer="
set /p "answer=Type yes to install the public test key, so that you can lock the bootloader after the install: "
if "!answer!"=="yes" (endlocal & exit /b 0)
endlocal
echo Not confirmed. Nothing was written.
exit /b 1
