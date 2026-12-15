import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';

export function chromePath() {
  if (process.env.CODEMUX_CHROMIUM_PATH) {
    assert(existsSync(process.env.CODEMUX_CHROMIUM_PATH), 'CODEMUX_CHROMIUM_PATH is missing');
    return process.env.CODEMUX_CHROMIUM_PATH;
  }
  const candidates = process.platform === 'win32'
    ? [
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      ]
    : process.platform === 'darwin'
      ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Chromium.app/Contents/MacOS/Chromium']
      : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium'];
  const found = candidates.find(existsSync);
  assert(found, `No Chromium executable found; set CODEMUX_CHROMIUM_PATH`);
  return found;
}
