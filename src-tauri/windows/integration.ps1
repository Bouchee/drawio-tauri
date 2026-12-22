param(
    [Parameter(Mandatory)][string]$InstallDir,
    [Parameter(Mandatory)][ValidateSet('CurrentUser', 'AllUsers')][string]$Scope,
    [Parameter(Mandatory)][ValidateSet('0', '1')][int]$AddPath,
    [Parameter(Mandatory)][ValidateSet('0', '1')][int]$Associate
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$machine = $Scope -eq 'AllUsers'
$hive = if ($machine) { 'LocalMachine' } else { 'CurrentUser' }
$root = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, 'Registry64')
$state = 'Software\DrawioTauri'
$bin = [IO.Path]::Combine($InstallDir, 'bin')
$exe = [IO.Path]::Combine($InstallDir, 'drawio-tauri.exe')

function Read-Entry($Key, $Name) {
    $item = $root.OpenSubKey($Key)
    if ($null -ne $item) {
        try { return $item.GetValue($Name, $null, 'DoNotExpandEnvironmentNames') }
        finally { $item.Dispose() }
    }
}

function Write-Entry($Key, $Name, $Value) {
    $item = $root.CreateSubKey($Key)
    try { $item.SetValue($Name, $Value, 'String') }
    finally { $item.Dispose() }
}

function Remove-Entry($Key, $Name, $Expected) {
    $item = $root.OpenSubKey($Key, $true)
    if ($null -eq $item) { return }
    try {
        if ($item.GetValue($Name, $null, 'DoNotExpandEnvironmentNames') -eq $Expected) {
            $item.DeleteValue($Name, $false)
        }
    } finally { $item.Dispose() }
}

function Remove-EmptyKey($Key) {
    $item = $root.OpenSubKey($Key)
    if ($null -eq $item) { return }
    try { $empty = $item.ValueCount -eq 0 -and $item.SubKeyCount -eq 0 }
    finally { $item.Dispose() }
    if ($empty) { $root.DeleteSubKey($Key, $false) }
}

function Update-PathEntry {
    $owned = Read-Entry $state 'AddedPath'
    if (!$AddPath -and $owned -ne $bin) { return }
    if ($bin.Contains(';')) { throw 'Installation path contains a semicolon.' }
    if ($owned -and $owned -ne $bin) { throw 'Another installation owns this PATH entry.' }
    $key = if ($machine) { 'SYSTEM\CurrentControlSet\Control\Session Manager\Environment' } else { 'Environment' }
    $envKey = $root.CreateSubKey($key)
    try {
        # Preserve unexpanded variables, order, unrelated empty entries and registry type.
        $raw = $envKey.GetValue('Path', $null, 'DoNotExpandEnvironmentNames')
        $kind = if ($null -eq $raw) { 'ExpandString' } else { $envKey.GetValueKind('Path') }
        if ($kind -notin 'String', 'ExpandString') { throw 'Unexpected PATH registry type.' }
        $parts = [Collections.Generic.List[string]]::new()
        if ($raw) { $parts.AddRange([string[]]($raw -split ';')) }
        if ($AddPath) {
            foreach ($part in $parts) {
                if ($part.Trim().Trim('"').TrimEnd('\') -eq $bin) { return }
            }
            $parts.Add($bin)
            $next = $parts -join ';'
            if ($next.Length -ge 32767) { throw 'PATH exceeds the Windows limit.' }
            if ($null -eq $raw) { Write-Entry $state 'CreatedPath' $bin }
            $envKey.SetValue('Path', $next, $kind)
            Write-Entry $state 'AddedPath' $bin
        } else {
            # Remove one exact entry only when this installation originally appended it.
            $index = $parts.LastIndexOf($bin)
            if ($index -ge 0) {
                $parts.RemoveAt($index)
                if ($parts.Count -eq 0 -and (Read-Entry $state 'CreatedPath') -eq $bin) {
                    $envKey.DeleteValue('Path', $false)
                } else {
                    $envKey.SetValue('Path', ($parts -join ';'), $kind)
                }
            }
            Remove-Entry $state 'CreatedPath' $bin
            Remove-Entry $state 'AddedPath' $bin
        }
    } finally { $envKey.Dispose() }
}

function Update-Association {
    $name = 'DrawioTauri'
    $id = 'DrawioTauri.Diagram'
    $prog = "Software\Classes\$id"
    $caps = "$state\Capabilities"
    $openWith = 'Software\Classes\.drawio\OpenWithProgids'
    $registered = 'Software\RegisteredApplications'
    $command = '"{0}" "%1"' -f $exe
    $icon = '"{0}",0' -f $exe
    $owner = Read-Entry $state 'AssociationOwner'
    if (!$Associate -and $owner -ne $exe) { return }
    if ($owner -and $owner -ne $exe) { throw 'Another installation owns this registration.' }
    # Do not touch the extension default or the Windows UserChoice key.
    $entries = @(
        @("$prog\shell\open\command", '', $command),
        @("$prog\DefaultIcon", '', $icon),
        @($prog, '', 'draw.io Diagram'),
        @("$caps\FileAssociations", '.drawio', $id),
        @($caps, 'ApplicationName', 'draw.io Tauri'),
        @($caps, 'ApplicationDescription', 'Create and edit draw.io diagrams.'),
        @($caps, 'ApplicationIcon', $icon),
        @($registered, $name, $caps),
        @($openWith, $id, '')
    )
    if ($Associate) {
        foreach ($entry in $entries) {
            $value = Read-Entry $entry[0] $entry[1]
            if ($null -ne $value -and (!$owner -or $value -ne $entry[2])) {
                throw 'A conflicting draw.io registration already exists.'
            }
        }
        Write-Entry $state 'AssociationOwner' $exe
        foreach ($entry in $entries) { Write-Entry @entry }
    } else {
        foreach ($entry in $entries) { Remove-Entry @entry }
        foreach ($key in "$prog\shell\open\command", "$prog\shell\open", "$prog\shell", "$prog\DefaultIcon", $prog, "$caps\FileAssociations", $caps) {
            Remove-EmptyKey $key
        }
        Remove-Entry $state 'AssociationOwner' $exe
    }
}

try {
    Update-PathEntry
    Update-Association
    Remove-EmptyKey $state
} finally { $root.Dispose() }
