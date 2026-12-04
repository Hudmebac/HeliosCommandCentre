'use strict';
/**
 * Snapshot writer.
 *
 * One captured frame is saved as a PNG so it can be opened and shared. The
 * file name is built here, so a device name can never escape the screenshots
 * folder, and a black frame is refused: an HDMI input or DRM video never
 * reaches the framebuffer, so the file would only ever be a black rectangle.
 */
const fs = require('node:fs');
const path = require('node:path');

function fileName(name, when) {
  const stamp = new Date(when || Date.now()).toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const safe = String(name || 'device')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 40);
  return `${safe || 'device'}-${stamp}.png`;
}

function saveScreenshot(shot, options) {
  const opts = options || {};
  if (!shot || !shot.ok || !shot.image) return { ok: false, error: (shot && shot.error) || 'screen capture failed' };
  if (shot.blank) {
    return {
      ok: false,
      blank: true,
      error:
        'The frame is black: the TV is showing an HDMI input or DRM video, which it never hands to a screenshot. Only a capture device on that HDMI lead can see it.',
    };
  }
  const folder = String(opts.folder || '');
  if (!folder) return { ok: false, error: 'no folder to write the snapshot into' };
  const base64 = String(shot.image).split(',')[1] || '';
  if (!base64) return { ok: false, error: 'the frame carried no image data' };
  const file = path.join(folder, fileName(opts.name, opts.now));
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(file, Buffer.from(base64, 'base64'));
  return {
    ok: true,
    file,
    folder,
    bytes: shot.bytes || 0,
    width: shot.width || 0,
    height: shot.height || 0,
  };
}

module.exports = { saveScreenshot, fileName };
