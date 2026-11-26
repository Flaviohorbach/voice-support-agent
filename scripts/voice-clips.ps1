# Speaks the 30 labeled messages with the Windows pt-BR voice ("Maria") and
# saves them as 16 kHz mono WAV in eval/audio/synthetic/. Windows only.
# A synthetic voice is the easy case for speech-to-text: real recordings,
# with noise and accents, go in eval/audio/real/<case id>.<ext> (see the README).
#   powershell -File scripts/voice-clips.ps1
Add-Type -AssemblyName System.Speech
$root = Split-Path -Parent $PSScriptRoot
$out = Join-Path $root "eval/audio/synthetic"
New-Item -ItemType Directory -Force $out | Out-Null
$cases = Get-Content -Raw -Encoding UTF8 (Join-Path $root "eval/cases.json") | ConvertFrom-Json

$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
$voice = $synth.GetInstalledVoices() | Where-Object { $_.VoiceInfo.Culture.Name -eq "pt-BR" } | Select-Object -First 1
if (-not $voice) { throw "No pt-BR voice installed (Settings > Time & language > Speech)." }
$synth.SelectVoice($voice.VoiceInfo.Name)
$format = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)

foreach ($case in $cases) {
  $file = Join-Path $out "$($case.id).wav"
  $synth.SetOutputToWaveFile($file, $format)
  $synth.Speak($case.text)
}
$synth.SetOutputToNull()
$synth.Dispose()
Write-Output "$($cases.Count) clips in $out"
