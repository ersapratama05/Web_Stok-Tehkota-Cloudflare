'use strict';

// Minimal Cloudflare Workers shim replacing body-parser / raw-body / iconv-lite
// in the Worker bundle only (JSON request parsing is handled via Web Request API
// in api/worker.ts and createJsonBodyParserMiddleware in api/app.ts).
function passthroughMiddleware(_req, _res, next) {
  if (typeof next === 'function') next();
}

function makeMiddlewareStub() {
  return passthroughMiddleware;
}

module.exports = {
  json: makeMiddlewareStub,
  raw: makeMiddlewareStub,
  text: makeMiddlewareStub,
  urlencoded: makeMiddlewareStub,
};
