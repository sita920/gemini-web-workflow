$ErrorActionPreference='Continue'
try { Get-WmiObject Win32_Process -Filter "ProcessId=14764" | Select-Object ProcessId,Name,CommandLine | Format-List } catch { "GWMI FAIL: $($_.Exception.Message)" }
try { $r = Invoke-WmiMethod -Class Win32_Process -Name Create -ArgumentList 'cmd /c exit 0'; "IWM: " + ($r | Out-String) } catch { "IWM FAIL: $($_.Exception.Message)" }
