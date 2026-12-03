'use strict';
/**
 * HTTP client used by plugins and widget data sources.
 *
 * - Runs only in the main process (the renderer never holds credentials).
 * - Supports basic and digest auth, because routers, NAS boxes and cameras
 *   still rely on them.
 * - Caps response size so a misbehaving device cannot exhaust memory.
 */
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const { URL } = require('node:url');

const MAX_BODY = 4 * 1024 * 1024;

function basicHeader(username, password) {
  return `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`;
}

function md5(value) {
  return crypto.createHash('md5').update(value).digest('hex');
}

/** RFC 7616 digest response using qop=auth (and no qop for old devices). */
function digestHeader(challenge, method, uri, username, password, nc, cnonce) {
  const params = {};
  const body = String(challenge).replace(/^Digest\s+/i, '');
  const re = /(\w+)=(?:"([^"]*)"|([^,]*))/g;
  let match;
  while ((match = re.exec(body))) {
    params[match[1].toLowerCase()] = (match[2] !== undefined ? match[2] : match[3]).trim();
  }
  const realm = params.realm || '';
  const nonce = params.nonce || '';
  const opaque = params.opaque;
  const algorithm = (params.algorithm || 'MD5').toUpperCase();
  if (algorithm !== 'MD5') return null;
  const qopList = (params.qop || '').split(',').map((item) => item.trim());
  const useQop = qopList.includes('auth');
  const ha1 = md5(`${username}:${realm}:${password}`);
  const ha2 = md5(`${method}:${uri}`);
  const count = nc || '00000001';
  const clientNonce = cnonce || crypto.randomBytes(8).toString('hex');
  const response = useQop
    ? md5(`${ha1}:${nonce}:${count}:${clientNonce}:auth:${ha2}`)
    : md5(`${ha1}:${nonce}:${ha2}`);
  const parts = [
    `username="${username}"`,
    `realm="${realm}"`,
    `nonce="${nonce}"`,
    `uri="${uri}"`,
    `response="${response}"`,
    `algorithm=MD5`,
  ];
  if (useQop) parts.push('qop=auth', `nc=${count}`, `cnonce="${clientNonce}"`);
  if (opaque) parts.push(`opaque="${opaque}"`);
  return `Digest ${parts.join(', ')}`;
}

function rawRequest(urlString, options) {
  const opts = options || {};
  return new Promise((resolve) => {
    let target;
    try {
      target = new URL(urlString);
    } catch (error) {
      resolve({ ok: false, error: `invalid URL: ${error.message}`, status: 0, headers: {}, body: '' });
      return;
    }
    if (!['http:', 'https:'].includes(target.protocol)) {
      resolve({ ok: false, error: `unsupported protocol ${target.protocol}`, status: 0, headers: {}, body: '' });
      return;
    }
    const lib = target.protocol === 'https:' ? https : http;
    const started = Date.now();
    const headers = Object.assign({ 'user-agent': 'HeliosCommandCentre/1.0', accept: '*/*' }, opts.headers || {});
    /* Some embedded camera servers reject chunked bodies. Send the length
       explicitly whenever the caller supplied a body. */
    if (opts.body !== undefined && opts.body !== null && !Object.keys(headers).some((key) => key.toLowerCase() === 'content-length')) {
      headers['content-length'] = Buffer.isBuffer(opts.body) ? opts.body.length : Buffer.byteLength(String(opts.body));
    }
    const requestOptions = {
      method: (opts.method || 'GET').toUpperCase(),
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      path: `${target.pathname}${target.search}`,
      headers,
      timeout: opts.timeoutMs || 6000,
    };
    if (target.protocol === 'https:' && opts.allowSelfSigned) requestOptions.rejectUnauthorized = false;

    let settled = false;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      resolve(Object.assign({ ms: Date.now() - started, url: target.href }, payload));
    };

    const req = lib.request(requestOptions, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size <= MAX_BODY) chunks.push(chunk);
        else req.destroy(new Error('response too large'));
      });
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString(opts.binary ? 'latin1' : 'utf8');
        let json = null;
        const contentType = String(res.headers['content-type'] || '');
        if (contentType.includes('json') || /^\s*[[{]/.test(body)) {
          try {
            json = JSON.parse(body);
          } catch {
            json = null;
          }
        }
        finish({
          ok: res.statusCode >= 200 && res.statusCode < 400,
          status: res.statusCode,
          headers: res.headers,
          body,
          json,
          contentType,
        });
      });
    });

    req.on('timeout', () => req.destroy(new Error('request timed out')));
    req.on('error', (error) => finish({ ok: false, status: 0, headers: {}, body: '', error: error.message }));
    if (opts.body !== undefined && opts.body !== null) req.write(opts.body);
    req.end();
  });
}

/**
 * Request with optional auth and redirect handling.
 * @returns {Promise<{ok:boolean,status:number,headers:object,body:string,json:any,error?:string}>}
 */
async function request(urlString, options) {
  const opts = Object.assign({}, options || {});
  const auth = opts.auth;
  let headers = Object.assign({}, opts.headers || {});
  let url = urlString;
  let redirects = 0;
  let challengeState = null;

  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (auth && auth.type === 'basic' && auth.username !== undefined) {
      headers = Object.assign({}, headers, { authorization: basicHeader(auth.username, auth.password || '') });
    }
    if (auth && auth.type === 'digest' && challengeState) {
      const header = digestHeader(
        challengeState.challenge,
        (opts.method || 'GET').toUpperCase(),
        new URL(url).pathname + new URL(url).search,
        auth.username,
        auth.password || '',
        challengeState.nc,
        challengeState.cnonce
      );
      if (header) headers = Object.assign({}, headers, { authorization: header });
    }
    const response = await rawRequest(url, Object.assign({}, opts, { headers }));

    if (response.status === 401 && auth && auth.type === 'digest' && !challengeState) {
      const challenge = response.headers['www-authenticate'];
      if (challenge && /digest/i.test(challenge)) {
        challengeState = { challenge, nc: '00000001', cnonce: crypto.randomBytes(8).toString('hex') };
        continue;
      }
    }
    if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.location && redirects < 3) {
      redirects += 1;
      const nextUrl = new URL(response.headers.location, url).href;
      if (response.status === 303) opts.method = 'GET';
      url = nextUrl;
      continue;
    }
    return response;
  }
  return { ok: false, status: 0, headers: {}, body: '', error: 'too many auth or redirect attempts' };
}

async function getJson(url, options) {
  const response = await request(url, options);
  if (!response.ok) {
    return Object.assign({}, response, {
      error: response.error || `HTTP ${response.status} from ${url}`,
    });
  }
  if (response.json === null || response.json === undefined) {
    return Object.assign({}, response, { error: 'response was not valid JSON' });
  }
  return response;
}

/** Fetch a binary snapshot (JPEG/MJPEG frame) as a data URL for the renderer. */
async function snapshot(url, options) {
  const opts = Object.assign({ binary: true }, options || {});
  const response = await request(url, opts);
  if (!response.ok) return { ok: false, error: response.error || `HTTP ${response.status}` };
  const type = String(response.headers['content-type'] || 'image/jpeg').split(';')[0];
  if (!type.startsWith('image/')) return { ok: false, error: `not an image (${type})` };
  return {
    ok: true,
    contentType: type,
    dataUrl: `data:${type};base64,${Buffer.from(response.body, 'binary').toString('base64')}`,
  };
}

function parseAuthHeader(header) {
  if (!header) return null;
  if (/^basic/i.test(header)) return 'basic';
  if (/^digest/i.test(header)) return 'digest';
  return null;
}

module.exports = { request, getJson, snapshot, parseAuthHeader, digestHeader, basicHeader, MAX_BODY };
