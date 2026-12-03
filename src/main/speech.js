'use strict';
/**
 * Local one-shot speech recognition for the Alexa command bar.
 *
 * Electron does not ship the browser's Web Speech backend on every build, so
 * this is the fallback: Windows' own System.Speech engine listens once, against
 * a grammar of the phrases the household actually uses. Audio stays on the
 * machine and nothing is uploaded.
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$path = '__PHRASES__'
$phrases = @()
if ((Test-Path -LiteralPath $path)) {
  $json = Get-Content -LiteralPath $path -Raw -Encoding UTF8
  if ($json) { $phrases = @(ConvertFrom-Json $json) }
}
$engine = New-Object System.Speech.Recognition.SpeechRecognitionEngine
function Add-PhraseChunk($items) {
  $choices = New-Object System.Speech.Recognition.Choices
  foreach ($item in $items) { [void]$choices.Add([string]$item) }
  $builder = New-Object System.Speech.Recognition.GrammarBuilder
  $builder.Append($choices)
  $grammar = New-Object System.Speech.Recognition.Grammar($builder)
  $engine.LoadGrammar($grammar)
}
try {
  $engine.SetInputToDefaultAudioDevice()
  if ($phrases.Count -gt 0) {
    $chunk = New-Object System.Collections.ArrayList
    foreach ($phrase in $phrases) {
      [void]$chunk.Add($phrase)
      if ($chunk.Count -ge 400) { Add-PhraseChunk $chunk; $chunk.Clear() }
    }
    if ($chunk.Count -gt 0) { Add-PhraseChunk $chunk }
  } else {
    $engine.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))
  }
  $result = $engine.Recognize([TimeSpan]::FromSeconds(8))
  if ($result) { [Console]::Out.Write($result.Text) } else { [Console]::Error.Write('NO_SPEECH') }
} finally {
  $engine.Dispose()
}
`;

function cleanError(text) {
  const value = String(text || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return value.slice(0, 240);
}

function recognise(options) {
  const opts = options || {};
  if (process.platform !== 'win32') {
    return Promise.reject(new Error('Local speech recognition is only available on Windows; type the command instead.'));
  }
  const phrases = (Array.isArray(opts.phrases) ? opts.phrases : []).map(String).filter(Boolean).slice(0, 3000);
  if (!phrases.length) {
    return Promise.reject(new Error('No speech phrases are available yet; sync the Alexa account first.'));
  }

  let dir;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'helios-speech-'));
    fs.writeFileSync(path.join(dir, 'phrases.json'), JSON.stringify(phrases), 'utf8');
  } catch (error) {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    return Promise.reject(new Error(`Could not prepare the speech recogniser: ${error.message}`));
  }

  const phrasesPath = path.join(dir, 'phrases.json').replace(/'/g, "''");
  const script = SCRIPT.replace('__PHRASES__', phrasesPath);

  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer = null;
    let child;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fs.rmSync(dir, { recursive: true, force: true });
      if (error) reject(error);
      else resolve(value);
    };

    try {
      child = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
        { windowsHide: true }
      );
    } catch (error) {
      finish(new Error(`Windows speech recognition could not start: ${error.message}`));
      return;
    }

    timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* best effort */
      }
      finish(new Error('No speech was heard in time. Press Speak again and say a command like “Landing off”.'));
    }, 20000);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', (error) => {
      finish(new Error(`Windows speech recognition could not start: ${error.message}`));
    });
    child.on('close', (code) => {
      const transcript = stdout.trim();
      const detail = cleanError(stderr);
      if (code === 0 && transcript) {
        finish(null, { transcript, engine: 'windows-sapi' });
        return;
      }
      if (/NO_SPEECH/.test(stderr)) {
        finish(new Error('No speech was heard. Press Speak and say a command like “Landing off”.'));
        return;
      }
      if (/microphone|input|audio device/i.test(detail)) {
        finish(new Error(`Windows could not use the microphone: ${detail || 'no audio device'}`));
        return;
      }
      finish(new Error(`Windows speech recognition failed${detail ? `: ${detail}` : ''}`));
    });
  });
}

module.exports = { recognise };
