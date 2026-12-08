$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework, Microsoft.VisualBasic

$root = $PSScriptRoot
$python = Join-Path $root 'runtime\python\python.exe'
$node = Join-Path $root 'runtime\node\node.exe'
$excelScript = Join-Path $root 'excel-translate.py'
$profileFile = Join-Path $env:LOCALAPPDATA 'AndroidServices\windows-translate\excel-profiles.json'

[xml]$layout = @'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        Title="Excel 批量翻译" Width="850" Height="780" MinWidth="700" MinHeight="670"
        WindowStartupLocation="CenterScreen" FontFamily="Microsoft YaHei UI" FontSize="14"
        Background="#F3F6FA" Foreground="#203043" UseLayoutRounding="True">
  <Window.Resources>
    <Style TargetType="Button">
      <Setter Property="Padding" Value="14,5"/>
      <Setter Property="MinHeight" Value="31"/>
    </Style>
    <Style TargetType="TextBox">
      <Setter Property="VerticalContentAlignment" Value="Center"/>
      <Setter Property="Padding" Value="5,3"/>
    </Style>
    <Style TargetType="ComboBox">
      <Setter Property="MinHeight" Value="29"/>
      <Setter Property="VerticalContentAlignment" Value="Center"/>
    </Style>
  </Window.Resources>
  <Grid Margin="24,20">
    <Grid.RowDefinitions>
      <RowDefinition Height="Auto"/>
      <RowDefinition Height="Auto"/>
      <RowDefinition Height="*"/>
      <RowDefinition Height="Auto"/>
      <RowDefinition Height="112"/>
      <RowDefinition Height="Auto"/>
    </Grid.RowDefinitions>
    <TextBlock Text="Excel 批量翻译" FontWeight="SemiBold" FontSize="25" Margin="0,0,0,13"/>
    <Border Name="SettingsPanel" Grid.Row="1" Background="White" BorderBrush="#DCE4EE" BorderThickness="1"
            CornerRadius="8" Padding="15" Margin="0,0,0,12">
      <Grid>
        <Grid.ColumnDefinitions>
          <ColumnDefinition Width="90"/>
          <ColumnDefinition Width="*"/>
          <ColumnDefinition Width="Auto"/>
        </Grid.ColumnDefinitions>
        <Grid.RowDefinitions>
          <RowDefinition Height="38"/>
          <RowDefinition Height="38"/>
          <RowDefinition Height="38"/>
          <RowDefinition Height="36"/>
          <RowDefinition Height="36"/>
        </Grid.RowDefinitions>
        <Label Target="{Binding ElementName=Profile}" Content="翻译配置" VerticalAlignment="Center"/>
        <ComboBox Name="Profile" Grid.Column="1" Margin="0,3,10,3" DisplayMemberPath="Name"/>
        <StackPanel Grid.Column="2" Orientation="Horizontal" Margin="0,3">
          <Button Name="SaveProfile" Content="保存为配置…" Margin="0,0,7,0"/>
          <Button Name="DeleteProfile" Content="删除配置…" IsEnabled="False"/>
        </StackPanel>
        <Label Grid.Row="1" Target="{Binding ElementName=InputFile}" Content="源文件" VerticalAlignment="Center"/>
        <TextBox Name="InputFile" Grid.Row="1" Grid.Column="1" IsReadOnly="True" Margin="0,3,10,3"
                 ToolTip="{Binding Text, RelativeSource={RelativeSource Self}}"/>
        <Button Name="BrowseInput" Grid.Row="1" Grid.Column="2" Content="选择文件…" Margin="0,3"/>
        <Label Grid.Row="2" Target="{Binding ElementName=OutputFile}" Content="输出文件" VerticalAlignment="Center"/>
        <TextBox Name="OutputFile" Grid.Row="2" Grid.Column="1" Margin="0,3,10,3"
                 ToolTip="{Binding Text, RelativeSource={RelativeSource Self}}"/>
        <Button Name="BrowseOutput" Grid.Row="2" Grid.Column="2" Content="另存为…" Margin="0,3"/>
        <Label Grid.Row="3" Target="{Binding ElementName=Sheet}" Content="工作表" VerticalAlignment="Center"/>
        <ComboBox Name="Sheet" Grid.Row="3" Grid.Column="1" Grid.ColumnSpan="2" IsEditable="True" Margin="0,3"/>
        <Label Grid.Row="4" Target="{Binding ElementName=SourceColumn}" Content="源列" VerticalAlignment="Center"/>
        <StackPanel Grid.Row="4" Grid.Column="1" Grid.ColumnSpan="2" Orientation="Horizontal">
          <TextBox Name="SourceColumn" Width="62" MaxLength="3" Margin="0,3,17,3"/>
          <Label Target="{Binding ElementName=StartRow}" Content="起始行" VerticalAlignment="Center"/>
          <TextBox Name="StartRow" Width="78" MaxLength="7" Margin="0,3,13,3"/>
          <Label Target="{Binding ElementName=EndRow}" Content="结束行" VerticalAlignment="Center"/>
          <TextBox Name="EndRow" Width="78" MaxLength="7" Margin="0,3,8,3"/>
          <TextBlock Text="留空至表尾" Foreground="#52657A" VerticalAlignment="Center"/>
        </StackPanel>
      </Grid>
    </Border>
    <Grid Name="TargetPanel" Grid.Row="2" Margin="0,0,0,11">
      <Grid.RowDefinitions>
        <RowDefinition Height="Auto"/>
        <RowDefinition Height="*"/>
      </Grid.RowDefinitions>
      <DockPanel Margin="0,0,0,7">
        <StackPanel DockPanel.Dock="Right" Orientation="Horizontal">
          <Button Name="AddTarget" Content="添加目标列" Margin="0,0,7,0"/>
          <Button Name="RemoveTarget" Content="移除所选列"/>
        </StackPanel>
        <TextBlock Text="目标语言列" FontWeight="SemiBold" FontSize="16" VerticalAlignment="Center"/>
      </DockPanel>
      <DataGrid Name="TargetGrid" Grid.Row="1" AutoGenerateColumns="False" CanUserAddRows="False"
                CanUserDeleteRows="False" CanUserSortColumns="False" SelectionMode="Single"
                HeadersVisibility="Column" GridLinesVisibility="Horizontal" RowHeight="28"
                Background="White" BorderBrush="#CCD7E4" HorizontalGridLinesBrush="#E4EAF1">
        <DataGrid.Columns>
          <DataGridTextColumn Header="Excel 列" Width="110" Binding="{Binding Column, UpdateSourceTrigger=PropertyChanged}"/>
          <DataGridComboBoxColumn Header="目标语言" Width="*" DisplayMemberPath="Label" SelectedValuePath="Id"
                                  SelectedValueBinding="{Binding Language, UpdateSourceTrigger=PropertyChanged}"/>
          <DataGridCheckBoxColumn Header="覆盖已有文本" Width="145" Binding="{Binding Overwrite, UpdateSourceTrigger=PropertyChanged}"/>
        </DataGrid.Columns>
      </DataGrid>
    </Grid>
    <TextBlock Grid.Row="3" Text="运行记录" FontWeight="SemiBold" Margin="0,0,0,5"/>
    <TextBox Name="Log" Grid.Row="4" IsReadOnly="True" TextWrapping="Wrap" AcceptsReturn="True"
             VerticalContentAlignment="Top" VerticalScrollBarVisibility="Auto" BorderBrush="#CCD7E4"/>
    <DockPanel Grid.Row="5" Margin="0,12,0,0" LastChildFill="True">
      <StackPanel DockPanel.Dock="Right" Orientation="Horizontal">
        <Button Name="CancelJob" Content="停止" Margin="0,0,8,0" IsEnabled="False"/>
        <Button Name="Preview" Content="预览待翻译数量" Margin="0,0,8,0"/>
        <Button Name="Translate" Content="开始翻译" Background="#175C9E" Foreground="White" BorderBrush="#175C9E"/>
      </StackPanel>
      <Grid VerticalAlignment="Center" Margin="0,0,10,0">
        <Grid.ColumnDefinitions>
          <ColumnDefinition Width="Auto"/>
          <ColumnDefinition Width="*"/>
        </Grid.ColumnDefinitions>
        <CheckBox Name="UseGpu" Content="GPU 加速" Visibility="Collapsed" VerticalAlignment="Center"
                  Margin="0,0,14,0"/>
        <TextBlock Name="Status" Grid.Column="1" Text="就绪" VerticalAlignment="Center" TextWrapping="Wrap"/>
      </Grid>
    </DockPanel>
  </Grid>
</Window>
'@

$reader = [System.Xml.XmlNodeReader]::new($layout)
$window = [Windows.Markup.XamlReader]::Load($reader)
$reader.Close()
foreach ($name in @('SettingsPanel', 'Profile', 'SaveProfile', 'DeleteProfile', 'InputFile', 'BrowseInput', 'OutputFile',
                    'BrowseOutput', 'Sheet', 'SourceColumn', 'StartRow', 'EndRow', 'TargetPanel',
                    'TargetGrid', 'AddTarget', 'RemoveTarget', 'Log', 'CancelJob', 'Preview',
                    'Translate', 'UseGpu', 'Status')) {
    Set-Variable -Name $name -Value $window.FindName($name)
}

$builtInProfiles = @(
    [pscustomobject]@{
        Name = '东南亚语言表'; Sheet = 'UIConfig'; Source = 'B'; Start = '5'; End = ''
        Targets = @(
            @{ Column = 'C'; Language = 'en'; Overwrite = $false }
            @{ Column = 'D'; Language = 'es'; Overwrite = $false }
            @{ Column = 'E'; Language = 'id'; Overwrite = $false }
            @{ Column = 'F'; Language = 'pt-BR'; Overwrite = $false }
            @{ Column = 'G'; Language = 'zh-Hant'; Overwrite = $false }
            @{ Column = 'H'; Language = 'th'; Overwrite = $false }
        )
    }
    [pscustomobject]@{
        Name = '通用（A 列 → B 列）'; Sheet = ''; Source = 'A'; Start = '2'; End = ''
        Targets = @(@{ Column = 'B'; Language = 'en'; Overwrite = $false })
    }
)
$script:savedProfiles = @()
$script:job = $null
$targets = [System.Collections.ObjectModel.ObservableCollection[object]]::new()
$TargetGrid.ItemsSource = $targets

function Add-Log([string]$text) {
    $Log.AppendText($text + [Environment]::NewLine)
    $Log.ScrollToEnd()
}

function New-Process([string]$program, [string[]]$arguments) {
    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.FileName = $program
    $info.Arguments = ($arguments | ForEach-Object {
        '"' + ($_ -replace '(\\*)"', '$1$1\"' -replace '(\\+)$', '$1$1') + '"'
    }) -join ' '
    $info.WorkingDirectory = $root
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.StandardOutputEncoding = [Text.Encoding]::UTF8
    $info.StandardErrorEncoding = [Text.Encoding]::UTF8
    return [Diagnostics.Process]::Start($info)
}

function Read-Process([string]$program, [string[]]$arguments) {
    $process = New-Process $program $arguments
    try {
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $stderr = $process.StandardError.ReadToEndAsync()
        $process.WaitForExit()
        if ($process.ExitCode -ne 0) { throw $stderr.GetAwaiter().GetResult().Trim() }
        return $stdout.GetAwaiter().GetResult().Trim()
    } finally {
        $process.Dispose()
    }
}

function Set-Workbook([string]$file) {
    $json = Read-Process $python @('-B', '-X', 'utf8', $excelScript, $file, '--list-sheets')
    $names = [string[]](ConvertFrom-Json -InputObject $json)
    if (-not $names.Count) { throw '此文件没有可翻译的工作表。' }
    $selectedSheet = $Sheet.Text
    $Sheet.ItemsSource = [string[]]$names
    $Sheet.Text = if ($selectedSheet) { $selectedSheet } else { $names[0] }
    $InputFile.Text = $file
    $OutputFile.Text = [IO.Path]::ChangeExtension($file, '.translated.xlsx')
    $Status.Text = if ($Sheet.Text -cnotin $names) { '源文件中没有当前工作表，请重新选择' } else { '已加载源文件' }
}

function Read-Settings {
    if (-not $TargetGrid.CommitEdit() -or -not $TargetGrid.CommitEdit(
        [Windows.Controls.DataGridEditingUnit]::Row, $true)) {
        throw '请先完成目标列编辑。'
    }
    $source = $SourceColumn.Text.Trim().ToUpperInvariant()
    $start = $StartRow.Text.Trim()
    $end = $EndRow.Text.Trim()
    if ($source -notmatch '^[A-Z]{1,3}$' -or ($source.Length -eq 3 -and $source -gt 'XFD')) {
        throw '请输入有效的源列，例如 A 或 AA。'
    }
    if ($start -notmatch '^[0-9]{1,7}$' -or [int]$start -lt 1 -or [int]$start -gt 1048576 -or
        ($end -and ($end -notmatch '^[0-9]{1,7}$' -or [int]$end -lt [int]$start -or [int]$end -gt 1048576))) {
        throw '行范围须在 1 至 1048576 之间，结束行可以留空。'
    }
    if (-not $targets.Count) { throw '请添加至少一个目标列。' }
    $seen = @{}
    $targetList = foreach ($target in $targets) {
        $column = "$($target.Column)".Trim().ToUpperInvariant()
        if ($column -notmatch '^[A-Z]{1,3}$' -or ($column.Length -eq 3 -and $column -gt 'XFD')) {
            throw '请输入有效的目标列，例如 C 或 AA。'
        }
        if ($column -eq $source -or $seen.ContainsKey($column)) { throw "目标列 $column 与源列或其他目标列重复。" }
        if ($target.Language -cnotin $languages.Id) { throw "请选择 $column 列的目标语言。" }
        $seen[$column] = $true
        [pscustomobject]@{ Column = $column; Language = $target.Language; Overwrite = $target.Overwrite }
    }
    return [pscustomobject]@{ Sheet = $Sheet.Text; Source = $source; Start = $start; End = $end; Targets = @($targetList) }
}

function Set-Busy([bool]$busy, [bool]$canCancel = $false) {
    $SettingsPanel.IsEnabled = -not $busy
    $TargetPanel.IsEnabled = -not $busy
    $Preview.IsEnabled = -not $busy
    $Translate.IsEnabled = -not $busy
    $UseGpu.IsEnabled = -not $busy
    $CancelJob.IsEnabled = $busy -and $canCancel
}

function Start-JobRun([bool]$dryRun) {
    try {
        if (-not $InputFile.Text) { throw '请先选择源文件。' }
        $settings = Read-Settings
        if ($settings.Sheet -cnotin $Sheet.ItemsSource) { throw '请从源文件中选择工作表。' }
        $arguments = @('-B', '-X', 'utf8', '-u', $excelScript, $InputFile.Text,
                       "--sheet=$($settings.Sheet)", '--source', $settings.Source, '--start-row', $settings.Start)
        if ($settings.End) { $arguments += @('--end-row', $settings.End) }
        foreach ($target in $settings.Targets) {
            $arguments += @('--target', "$($target.Column)=$($target.Language)")
            if ($target.Overwrite) { $arguments += @('--overwrite-column', $target.Column) }
        }
        $stopFile = $null
        if ($dryRun) {
            $arguments += '--dry-run'
        } else {
            if (-not $OutputFile.Text.Trim()) { throw '请指定输出文件。' }
            $stopFile = Join-Path ([IO.Path]::GetTempPath()) ("excel-translate-" + [guid]::NewGuid() + '.stop')
            $arguments += @('--output', [IO.Path]::GetFullPath($OutputFile.Text.Trim()), '--stop-file', $stopFile)
            if ($UseGpu.Visibility -eq 'Visible' -and $UseGpu.IsChecked) { $arguments += '--gpu' }
        }
        $Log.Clear()
        $process = New-Process $python $arguments
        $script:job = @{
            Process = $process; Stdout = $process.StandardOutput.ReadLineAsync()
            Stderr = $process.StandardError.ReadLineAsync(); DryRun = $dryRun; StopFile = $stopFile
        }
        Set-Busy $true (-not $dryRun)
        $Status.Text = if ($dryRun) { '正在统计…' } else { '正在翻译…' }
        $timer.Start()
    } catch {
        $Status.Text = '请检查设置'
        Add-Log $_.Exception.Message
    }
}

$timer = [Windows.Threading.DispatcherTimer]::new()
$timer.Interval = [TimeSpan]::FromMilliseconds(120)
$timer.Add_Tick({
    foreach ($stream in @('Stdout', 'Stderr')) {
        for ($count = 0; $count -lt 100 -and $job[$stream] -and $job[$stream].IsCompleted; $count++) {
            $line = $job[$stream].GetAwaiter().GetResult()
            if ($null -eq $line) {
                $job[$stream] = $null
            } else {
                Add-Log $line
                $job[$stream] = if ($stream -eq 'Stdout') { $job.Process.StandardOutput.ReadLineAsync() }
                                else { $job.Process.StandardError.ReadLineAsync() }
            }
        }
    }
    if ($job.Process.HasExited -and -not $job.Stdout -and -not $job.Stderr) {
        $Status.Text = switch ($job.Process.ExitCode) {
            0 { if ($job.DryRun) { '预览完成' } else { '处理完成' } }
            130 { '已停止，请查看运行记录' }
            default { '处理结束，请检查运行记录' }
        }
        if ($job.StopFile) { [IO.File]::Delete($job.StopFile) }
        $job.Process.Dispose()
        $script:job = $null
        $timer.Stop()
        Set-Busy $false
    }
})

$Profile.Add_SelectionChanged({
    $selected = $Profile.SelectedItem
    $DeleteProfile.IsEnabled = $null -ne $selected -and $selected -in $savedProfiles
    if (-not $selected) { return }
    $Sheet.Text = if ($selected.Sheet) { $selected.Sheet } elseif ($Sheet.Items.Count) { $Sheet.Items[0] } else { '' }
    $SourceColumn.Text = $selected.Source
    $StartRow.Text = $selected.Start
    $EndRow.Text = $selected.End
    $targets.Clear()
    foreach ($target in $selected.Targets) {
        $targets.Add([pscustomobject]@{
            Column = $target.Column; Language = $target.Language; Overwrite = [bool]$target.Overwrite
        })
    }
    $Status.Text = '已加载配置'
})

function Save-Profiles([object[]]$updated) {
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($profileFile))
    $tempProfile = "$profileFile.$([guid]::NewGuid()).tmp"
    try {
        [IO.File]::WriteAllText($tempProfile, (ConvertTo-Json -InputObject $updated -Depth 5))
        if ([IO.File]::Exists($profileFile)) {
            [IO.File]::Replace($tempProfile, $profileFile, [NullString]::Value)
        } else {
            [IO.File]::Move($tempProfile, $profileFile)
        }
    } finally {
        [IO.File]::Delete($tempProfile)
    }
    $script:savedProfiles = $updated
    $Profile.ItemsSource = $builtInProfiles + $savedProfiles
}

$SaveProfile.Add_Click({
    try {
        $settings = Read-Settings
        $name = [Microsoft.VisualBasic.Interaction]::InputBox('输入可重复使用的配置名称。', '保存翻译配置').Trim()
        if (-not $name) { return }
        if ($name -in $builtInProfiles.Name) { throw '内置配置名称已占用，请换一个名称。' }
        if ($name -in $savedProfiles.Name -and [Windows.MessageBox]::Show(
            $window, "替换已有配置「$name」？", '保存翻译配置', 'YesNo', 'Question') -ne 'Yes') { return }
        $settings | Add-Member -NotePropertyName Name -NotePropertyValue $name
        $updated = @($savedProfiles | Where-Object { $_.Name -ne $name }) + @($settings)
        Save-Profiles $updated
        $Profile.SelectedItem = $settings
        $Status.Text = '配置已保存'
    } catch {
        $Status.Text = '配置保存失败'
        Add-Log $_.Exception.Message
    }
})

$DeleteProfile.Add_Click({
    $selected = $Profile.SelectedItem
    if ($null -eq $selected -or $selected -notin $savedProfiles) { return }
    if ([Windows.MessageBox]::Show($window, "删除自定义配置「$($selected.Name)」？",
        '删除翻译配置', 'YesNo', 'Question', 'No') -ne 'Yes') { return }
    try {
        Save-Profiles @($savedProfiles | Where-Object { $_ -ne $selected })
        $Profile.SelectedIndex = $defaultProfileIndex
        $Status.Text = '配置已删除'
    } catch {
        $Status.Text = '配置删除失败'
        Add-Log $_.Exception.Message
    }
})

$BrowseInput.Add_Click({
    try {
        $dialog = [Microsoft.Win32.OpenFileDialog]::new()
        $dialog.Filter = 'Excel 工作簿 (*.xlsx)|*.xlsx'
        if ($dialog.ShowDialog($window)) { Set-Workbook $dialog.FileName }
    } catch {
        $Status.Text = '无法打开源文件'
        Add-Log $_.Exception.Message
    }
})

$BrowseOutput.Add_Click({
    $dialog = [Microsoft.Win32.SaveFileDialog]::new()
    $dialog.Filter = 'Excel 工作簿 (*.xlsx)|*.xlsx'
    $dialog.DefaultExt = '.xlsx'
    $dialog.OverwritePrompt = $false
    $dialog.FileName = $OutputFile.Text
    if ($dialog.ShowDialog($window)) { $OutputFile.Text = $dialog.FileName }
})

$AddTarget.Add_Click({
    $entry = [pscustomobject]@{ Column = ''; Language = 'en'; Overwrite = $false }
    $targets.Add($entry)
    $TargetGrid.SelectedItem = $entry
    $TargetGrid.ScrollIntoView($entry)
})
$RemoveTarget.Add_Click({
    if ($TargetGrid.SelectedItem) { [void]$targets.Remove($TargetGrid.SelectedItem) }
})
$Preview.Add_Click({ Start-JobRun $true })
$Translate.Add_Click({ Start-JobRun $false })
$CancelJob.Add_Click({
    if ($job.StopFile) {
        [IO.File]::WriteAllText($job.StopFile, '')
        $CancelJob.IsEnabled = $false
        $Status.Text = '当前单元格完成后停止'
    }
})
$window.Add_Closing({
    param($sender, $eventArgs)
    if ($job) {
        $eventArgs.Cancel = $true
        $Status.Text = '任务正在运行，请等待结束或点击停止'
    }
})

try {
    $languages = @( (Read-Process $node @((Join-Path $root 'translate.mjs'), 'languages')) -split '\r?\n' |
        ForEach-Object {
            $id, $name = $_ -split "`t", 2
            [pscustomobject]@{ Id = $id; Label = "$name ($id)" }
        })
    $TargetGrid.Columns[1].ItemsSource = $languages
} catch {
    [void][Windows.MessageBox]::Show($window, "无法读取翻译运行时。请检查 runtime 目录。`n$($_.Exception.Message)", 'Excel 批量翻译')
    exit 1
}

try {
    if ([IO.File]::Exists($profileFile)) {
        $storedProfiles = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($profileFile))
        $script:savedProfiles = @($storedProfiles | Where-Object { $null -ne $_ })
    }
} catch {
    Add-Log "无法读取自定义配置：$($_.Exception.Message)"
}
$Profile.ItemsSource = $builtInProfiles + $savedProfiles
$referenceFile = Join-Path $root 'LanguagePackage.xlsx'
$defaultProfileIndex = if ([IO.File]::Exists($referenceFile)) { 0 } else { 1 }
$Profile.SelectedIndex = $defaultProfileIndex
if ($Profile.SelectedIndex -eq 0) {
    try { Set-Workbook $referenceFile } catch { Add-Log $_.Exception.Message }
}
try {
    $gpuInfo = ConvertFrom-Json -InputObject (Read-Process $node @((Join-Path $root 'excel-worker.mjs'), '--gpu-info'))
    if ($gpuInfo.name) {
        $UseGpu.Visibility = 'Visible'
        $UseGpu.ToolTip = "使用 $($gpuInfo.name) 运行同一翻译模型"
    }
} catch {
    Add-Log 'GPU 检测未完成，本次使用 CPU。'
}
[void]$window.ShowDialog()
