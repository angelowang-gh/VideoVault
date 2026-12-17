$deadline = (Get-Date).AddMinutes(90)
do {
  Start-Sleep -Seconds 60
  try {
    $runs = Invoke-RestMethod -Uri 'https://api.github.com/repos/angelowang-gh/VideoVault/actions/runs?per_page=10' -TimeoutSec 60
    $run = $runs.workflow_runs | Where-Object { $_.name -eq 'ci' -and $_.head_sha.StartsWith('dacbc6e') } | Select-Object -First 1
    if ($run -and $run.status -eq 'completed') {
      "CI_DONE | conclusion=$($run.conclusion) | sha=dacbc6e"
      $jobs = Invoke-RestMethod -Uri "https://api.github.com/repos/angelowang-gh/VideoVault/actions/runs/$($run.id)/jobs?per_page=20" -TimeoutSec 60
      $jobs.jobs | ForEach-Object { "JOB $($_.name) | $($_.conclusion)"; $_.steps | Where-Object { $_.conclusion -notin @('success', 'skipped', $null) } | ForEach-Object { "  STEP FAILED: $($_.name)" } }
      exit 0
    }
  } catch { "poll error: $($_.Exception.Message)" }
} while ((Get-Date) -lt $deadline)
"CI_WATCH_TIMEOUT"
