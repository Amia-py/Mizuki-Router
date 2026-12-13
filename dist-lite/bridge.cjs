'use strict';
/**
 * Mizuki-Router Lite sidecar.
 * The four protocol backends (codearts / trae / qoder / autoclaw) need live
 * credentials, custom signing or a WASM module, so they stay in Node while the
 * Go core owns routing, conversion and the static bearer backends.
 *
 * Protocol: stdin {protocol, backend, body} -> stdout "HTTP/1.1 <status>\n" + body.
 */
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { buf += c; });
process.stdin.on('end', () => {
  let input;
  try { input = JSON.parse(buf); } catch { fail('bad json'); return; }
  const { protocol, backend, body } = input || {};
  let adapter;
  try {
    try {
      adapter = require('./backends/' + protocol + '-adapter');
    } catch {
      // lite 打包版把适配器留在上级项目目录，这里回退查找。
      adapter = require('../backends/' + protocol + '-adapter');
    }
  } catch (e) {
    fail('adapter load: ' + e.message);
    return;
  }
  try {
    if (!adapter.loadCreds()) {
      process.stderr.write('NO_CREDENTIAL ' + backend + '\n');
      process.exit(3);
    }
  } catch (e) {
    process.stderr.write('NO_CREDENTIAL ' + e.message + '\n');
    process.exit(3);
  }
  let req;
  try {
    req = protocol === 'codearts' ? adapter.request(body) : adapter.request(body, backend);
  } catch (e) {
    fail('request: ' + e.message);
    return;
  }
  if (!req) { fail('no request'); return; }
  req.on('error', (e) => fail('upstream: ' + e.message));
  req.on('response', (up) => {
    process.stdout.write('HTTP/1.1 ' + up.statusCode + '\n');
    if (typeof up.pipe === 'function') {
      up.pipe(process.stdout);
      up.on('end', () => process.exit(0));
    } else {
      up.on('data', (c) => process.stdout.write(c));
      up.on('end', () => process.exit(0));
      up.on('error', (e) => fail('upstream stream: ' + e.message));
    }
  });
});

function fail(msg) {
  process.stderr.write(msg + '\n');
  process.exit(2);
}
