'use strict';
/**
 * Capture one JPEG frame from an RTSP stream with ffmpeg.
 *
 * Some cameras advertise an ONVIF snapshot URI that returns HTTP 500 even
 * though their RTSP stream works. This helper is the fallback for those
 * firmware builds. It keeps the stream URL and credential out of logs and
 * caps both the output size and the capture time.
 */
const { spawn } = require('node:child_process');
const { URL } = require('node:url');

const MAX_FRAME = 6 * 1024 * 1024;
const MAX_STDERR = 4096;

function withCredentials(url, username, password) {
  try {
    const parsed = new URL(url);
    if (username) parsed.username = username;
    if (password) parsed.password = password;
    return parsed.toString();
  } catch {
    return url;
  }
}

function scrub(value) {
  return String(value || '')
    .replace(/rtsps?:\/\/[^@\s]+@/gi, 'rtsp://***@')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

/**
 * @param {string} url Base RTSP URL, normally from ONVIF GetStreamUri.
 * @param {{username?:string,password?:string,ffmpegPath?:string,timeoutMs?:number}} options
 * @returns {Promise<{ok:boolean,dataUrl?:string,contentType?:string,bytes?:number,error?:string}>}
 */
function captureRtspFrame(url, options) {
  const opts = options || {};
  const target = withCredentials(url, opts.username || '', opts.password || '');
  const ffmpeg = opts.ffmpegPath || process.env.HELIOS_FFMPEG || 'ffmpeg';
  const timeoutMs = Math.max(2000, Math.min(30000, Number(opts.timeoutMs) || 12000));
  return new Promise((resolve) => {
    let settled = false;
    let child = null;
    let stderr = '';
    const chunks = [];
    let size = 0;
    let timer = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };

    timer = setTimeout(() => {
      if (child) child.kill('SIGKILL');
      finish({ ok: false, error: `RTSP frame timed out after ${Math.round(timeoutMs / 1000)}s` });
    }, timeoutMs);

    try {
      child = spawn(
        ffmpeg,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-rtsp_transport',
          'tcp',
          '-i',
          target,
          '-frames:v',
          '1',
          '-an',
          '-sn',
          '-f',
          'image2pipe',
          '-vcodec',
          'mjpeg',
          'pipe:1',
        ],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
      );
    } catch (error) {
      finish({ ok: false, error: `ffmpeg could not start: ${scrub(error.message)}` });
      return;
    }

    child.stdout.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_FRAME) {
        child.kill('SIGKILL');
        finish({ ok: false, error: 'RTSP frame exceeded the size limit' });
        return;
      }
      chunks.push(chunk);
    });

    child.stderr.on('data', (chunk) => {
      if (stderr.length < MAX_STDERR) stderr += chunk.toString('utf8');
    });

    child.on('error', (error) => {
      const message = error && error.code === 'ENOENT'
        ? 'ffmpeg is not installed or not on PATH'
        : `ffmpeg failed: ${scrub(error.message)}`;
      finish({ ok: false, error: message });
    });

    child.on('close', (code) => {
      if (settled) return;
      const frame = Buffer.concat(chunks);
      const validJpeg =
        code === 0 &&
        frame.length >= 4 &&
        frame[0] === 0xff &&
        frame[1] === 0xd8 &&
        frame[frame.length - 2] === 0xff &&
        frame[frame.length - 1] === 0xd9;
      if (validJpeg) {
        finish({
          ok: true,
          contentType: 'image/jpeg',
          dataUrl: `data:image/jpeg;base64,${frame.toString('base64')}`,
          bytes: frame.length,
        });
        return;
      }
      const detail = scrub(stderr);
      finish({
        ok: false,
        error: `RTSP frame failed${code !== null ? ` (ffmpeg exit ${code})` : ''}${detail ? `: ${detail}` : ''}`,
      });
    });
  });
}

module.exports = { captureRtspFrame, withCredentials };
