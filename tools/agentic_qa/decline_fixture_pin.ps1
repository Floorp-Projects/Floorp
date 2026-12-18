# SPDX-License-Identifier: MPL-2.0
param([Parameter(Mandatory)][ValidateSet("QA Ocean", "QA Red App")][string]$Fixture)
$ErrorActionPreference = "Stop"
if ($env:GITHUB_ACTIONS -ne "true" -or $env:RUNNER_ENVIRONMENT -ne "github-hosted" -or
    $env:QA_OFFLINE -ne "Windows") { throw "Requires disposable offline guest" }
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$root = [System.Windows.Automation.AutomationElement]::RootElement
$children = [System.Windows.Automation.TreeScope]::Children
$tree = [System.Windows.Automation.TreeScope]::Descendants
$any = [System.Windows.Automation.Condition]::TrueCondition
$button = [System.Windows.Automation.ControlType]::Button
$invoke = [System.Windows.Automation.InvokePattern]::Pattern
$question = "Would you like to pin $Fixture to your taskbar?"
$end = [DateTime]::UtcNow.AddSeconds(19)
while ([DateTime]::UtcNow -lt $end) {
    foreach ($window in $root.FindAll($children, $any)) {
        try {
            $owner = Get-Process -Id $window.Current.ProcessId
            if ($owner.ProcessName -notin @("ShellExperienceHost","ShellHost","explorer","StartMenuExperienceHost") -or
                -not $owner.Path.StartsWith("$env:SystemRoot\", [StringComparison]::OrdinalIgnoreCase)) { continue }
            $items = $window.FindAll($tree, $any)
            $match = @($items | Where-Object { $_.Current.Name -ceq $question -and -not $_.Current.IsOffscreen })
            if ($match.Count -ne 1) { continue }
            $decline = @($items | Where-Object {
                $_.Current.ControlType -eq $button -and $_.Current.Name -ceq "No, thanks" -and
                $_.Current.IsEnabled -and -not $_.Current.IsOffscreen
            })
            if ($decline.Count -ne 1 -or $match[0].Current.Name -cne $question) { continue }
            $decline[0].GetCurrentPattern($invoke).Invoke()
            Write-Output "Declined disposable Web App pin request"
            exit 0
        } catch [System.Windows.Automation.ElementNotAvailableException] {
            continue
        } catch {
            # A disappearing notification is never proof of browser success.
            continue
        }
    }
    Start-Sleep -Milliseconds 180
}
