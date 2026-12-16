// Tests for the library audit fixes (W1 to W5). No listen, no network:
// the request handler is called with fake req and res objects.
const crypto = require('crypto');
const http = require('http');
const { Readable } = require('stream');
const debugLib = require('debug');

const core = require('../../dist/core');
const { defaultConfig } = require('../../dist/defaults');

const SECRET = 'unit-test-secret-value';
const TOKEN = 'unit-test-delivery-token';

const freshIndex = () => { let m; jest.isolateModules(() => { m = require('../../dist/index'); }); return m; };
const clone = (o) => JSON.parse(JSON.stringify(o));

const payload = {
  module: 'entry',
  event: 'publish',
  data: { locale: 'en-us', entry: { uid: 'e1' }, content_type: { uid: 'ct1' } },
};

function makeReq(opts = {}) {
  const raw = Buffer.from(opts.rawBody !== undefined ? opts.rawBody : JSON.stringify(payload));
  const req = Readable.from([raw]);
  req.method = opts.method || 'POST';
  req.url = opts.url || '/notify';
  req.headers = Object.assign({
    'content-type': 'application/json',
    'content-length': String(raw.length),
  }, opts.headers || {});
  return req;
}

function makeRes() {
  const res = {
    headersSent: false,
    destroyed: false,
    headers: {},
    statusCode: 0,
    body: undefined,
    setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; },
    on() {},
    destroy() { this.destroyed = true; },
  };
  res.done = new Promise((resolve) => {
    res.end = (b) => { res.headersSent = true; res.body = b; resolve(res); };
  });
  return res;
}

function handlerFor(config, notify) {
  const server = core.createListener(config, notify);
  return server.listeners('request')[0];
}

async function call(config, notify, reqOpts) {
  const handler = handlerFor(config, notify);
  const req = makeReq(reqOpts);
  const res = makeRes();
  handler(req, res);
  await res.done;
  return res;
}

const okNotify = () => Promise.resolve(undefined);

describe('W3 secrets are masked in log and debug output', () => {
  const util = require('util');
  const HDR = 'HDR-VALUE-123';
  const URI_PASS = 'dbpass-value-789';
  let lines;
  let writeSpy;
  beforeEach(() => {
    lines = [];
    debugLib.enable('webhook:*');
    debugLib.log = (...a) => { lines.push(util.format(...a)); };
    writeSpy = jest.spyOn(process.stderr, 'write').mockImplementation((s) => { lines.push(String(s)); return true; });
  });
  afterEach(() => { writeSpy.mockRestore(); debugLib.disable(); delete debugLib.log; });

  const secretCfg = () => {
    const cfg = clone(defaultConfig);
    cfg.listener.basic_auth = { user: 'alice', pass: SECRET };
    cfg.listener.headers = { 'x-cs-hook': HDR };
    cfg.contentstack = { token: TOKEN, apiKey: 'key-123' };
    cfg.contentStore = { url: 'mongodb://dbuser:' + URI_PASS + '@db.example.invalid:27017' };
    cfg.proxy = 'http://puser:proxy-pass-555@proxy.example.invalid:8080';
    return cfg;
  };
  const noSecrets = (all) => {
    [SECRET, TOKEN, HDR, URI_PASS, 'proxy-pass-555', 'wrong-pass', 'key-123'].forEach((v) => {
      expect(all).not.toContain(v);
    });
  };

  test('handler debug and error logs do not show any configured secret', async () => {
    const cfg = secretCfg();
    const auth = 'Basic ' + Buffer.from('alice:wrong-pass').toString('base64');
    await call(cfg, okNotify, { headers: { authorization: auth } });
    const failing = () => Promise.reject(new Error('connect failed mongodb://dbuser:' + URI_PASS + '@db.example.invalid:27017'));
    const cfg2 = secretCfg();
    cfg2.listener.respondWithErrorStatus = true;
    const good = 'Basic ' + Buffer.from('alice:' + SECRET).toString('base64');
    await call(cfg2, failing, { headers: { authorization: good, 'x-cs-hook': HDR } });
    const errSpy = [];
    expect(lines.length).toBeGreaterThan(0);
    noSecrets(lines.join('\n'));
  });

  test('start debug lines and the logger do not show any configured secret', async () => {
    const index = freshIndex();
    const logger = require('../../dist/logger').logger;
    const logged = [];
    const spies = ['info', 'warn', 'error', 'log'].map((m) => jest.spyOn(logger, m).mockImplementation((...a) => logged.push(util.format(...a))));
    const handlers = {};
    const fake = { on(e, f) { handlers[e] = f; return this; }, listen() { handlers.listening(); }, close(cb) { cb && cb(); } };
    jest.spyOn(http, 'createServer').mockReturnValue(fake);
    index.register(() => Promise.resolve());
    await index.start(secretCfg());
    await index.shutdown();
    spies.forEach((sp) => sp.mockRestore());
    http.createServer.mockRestore();
    expect(lines.length).toBeGreaterThan(0);
    noSecrets(lines.join('\n') + logged.join('\n'));
  });
});

describe('W2 constant time compare', () => {
  const cfg = () => {
    const c = clone(defaultConfig);
    c.listener.basic_auth = { user: 'alice', pass: SECRET };
    c.listener.headers = { 'x-secret': 'abc' };
    return c;
  };
  const good = 'Basic ' + Buffer.from('alice:' + SECRET).toString('base64');

  test('good credentials pass', async () => {
    const res = await call(cfg(), okNotify, { headers: { authorization: good, 'x-secret': 'abc' } });
    expect(res.statusCode).toBe(200);
  });
  test('bad password is 401', async () => {
    const bad = 'Basic ' + Buffer.from('alice:nope').toString('base64');
    const res = await call(cfg(), okNotify, { headers: { authorization: bad, 'x-secret': 'abc' } });
    expect(res.statusCode).toBe(401);
  });
  test('bad header is 417', async () => {
    const res = await call(cfg(), okNotify, { headers: { authorization: good, 'x-secret': 'abd' } });
    expect(res.statusCode).toBe(417);
  });
  test('comparison uses crypto.timingSafeEqual', async () => {
    const spy = jest.spyOn(crypto, 'timingSafeEqual');
    await call(cfg(), okNotify, { headers: { authorization: good, 'x-secret': 'abc' } });
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe('L3 empty configured secrets never authenticate', () => {
  test('empty basic auth user and password: 401 for an empty Basic header', async () => {
    const cfg = clone(defaultConfig);
    cfg.listener.basic_auth = { user: '', pass: '' };
    const res = await call(cfg, okNotify, { headers: { authorization: 'Basic Og==' } });
    expect(res.statusCode).toBe(401);
  });
  test('empty header secret: 417 for an empty header', async () => {
    const cfg = clone(defaultConfig);
    cfg.listener.headers = { 'x-s': '' };
    const res = await call(cfg, okNotify, { headers: { 'x-s': '' } });
    expect(res.statusCode).toBe(417);
  });
  test('start refuses an empty basic auth, header or signature secret', async () => {
    const index = freshIndex();
    index.register(() => Promise.resolve());
    await expect(index.start({ listener: { basic_auth: { user: 'a', pass: '' } } })).rejects.toThrow(/basic_auth/);
    await expect(index.start({ listener: { basic_auth: { user: '', pass: 'x' } } })).rejects.toThrow(/basic_auth/);
    await expect(index.start({ listener: { headers: { 'x-s': '' } } })).rejects.toThrow(/headers/);
    await expect(index.start({ listener: { signature: { secret: '' } } })).rejects.toThrow(/signature/);
  });
});

describe('W5 notify errors (option respondWithErrorStatus, default off)', () => {
  const on = () => { const c = clone(defaultConfig); c.listener.respondWithErrorStatus = true; return c; };
  test('default: a rejected notify is still answered 200, as before', async () => {
    const res = await call(clone(defaultConfig), () => Promise.reject(new Error('boom')), {});
    expect(res.statusCode).toBe(200);
  });
  test('default: a locked engine (null) is answered 200, as before', async () => {
    const res = await call(clone(defaultConfig), () => Promise.resolve(null), {});
    expect(res.statusCode).toBe(200);
  });
  test('default: the answer does not wait for notify', async () => {
    const t = Date.now();
    const res = await call(clone(defaultConfig), () => new Promise(() => {}), {});
    expect(res.statusCode).toBe(200);
    expect(Date.now() - t).toBeLessThan(500);
  });
  test('on: a rejected notify gives 500', async () => {
    const res = await call(on(), () => Promise.reject(new Error('boom')), {});
    expect(res.statusCode).toBe(500);
  });
  test('on: a locked engine (null) is never answered 503', async () => {
    const res = await call(on(), () => Promise.resolve(null), {});
    expect(res.statusCode).toBe(200);
    expect(res.headers['retry-after']).toBeUndefined();
  });
  test('on: a normal notify gives 200', async () => {
    const res = await call(on(), okNotify, {});
    expect(res.statusCode).toBe(200);
  });
  test('on: a slow notify (a running sync) gives 200 after notifyWaitMs', async () => {
    const cfg = on();
    cfg.listener.notifyWaitMs = 20;
    const res = await call(cfg, () => new Promise(() => {}), {});
    expect(res.statusCode).toBe(200);
  });
});

describe('W1 optional HMAC signature', () => {
  const sign = (body, secret = SECRET, alg = 'sha256') =>
    crypto.createHmac(alg, secret).update(body).digest('hex');
  const cfg = (extra = {}) => {
    const c = clone(defaultConfig);
    c.listener.signature = Object.assign({ secret: SECRET }, extra);
    return c;
  };
  const raw = JSON.stringify(payload);

  test('off by default: unsigned request passes', async () => {
    const res = await call(clone(defaultConfig), okNotify, {});
    expect(res.statusCode).toBe(200);
  });
  test('valid signature passes', async () => {
    const res = await call(cfg(), okNotify, { headers: { 'x-webhook-signature': sign(raw) } });
    expect(res.statusCode).toBe(200);
  });
  test('upper case hex signature is accepted', async () => {
    const res = await call(cfg(), okNotify, { headers: { 'x-webhook-signature': sign(raw).toUpperCase() } });
    expect(res.statusCode).toBe(200);
  });
  test('sha256= prefix is accepted', async () => {
    const res = await call(cfg(), okNotify, { headers: { 'x-webhook-signature': 'sha256=' + sign(raw) } });
    expect(res.statusCode).toBe(200);
  });
  test('missing signature is 401', async () => {
    const res = await call(cfg(), okNotify, {});
    expect(res.statusCode).toBe(401);
  });
  test('wrong signature is 401 and notify is not called', async () => {
    const notify = jest.fn(okNotify);
    const res = await call(cfg(), notify, { headers: { 'x-webhook-signature': sign(raw, 'other') } });
    expect(res.statusCode).toBe(401);
    expect(notify).not.toHaveBeenCalled();
  });
  test('tampered body is 401', async () => {
    const res = await call(cfg(), okNotify, {
      rawBody: raw.replace('e1', 'e2'),
      headers: { 'x-webhook-signature': sign(raw) },
    });
    expect(res.statusCode).toBe(401);
  });
  test('custom header name and algorithm', async () => {
    const res = await call(cfg({ header: 'x-sig', algorithm: 'sha512' }), okNotify,
      { headers: { 'x-sig': sign(raw, SECRET, 'sha512') } });
    expect(res.statusCode).toBe(200);
  });
  test('replay: old timestamp rejected, fresh accepted', async () => {
    const c = () => cfg({ timestampHeader: 'x-ts', toleranceSeconds: 60 });
    const now = Math.floor(Date.now() / 1000);
    const old = now - 3600;
    const mk = (ts) => ({ 'x-ts': String(ts), 'x-webhook-signature': sign(ts + '.' + raw) });
    expect((await call(c(), okNotify, { headers: mk(now) })).statusCode).toBe(200);
    expect((await call(c(), okNotify, { headers: mk(old) })).statusCode).toBe(401);
  });
});

describe('W4 host option', () => {
  const index = require('../../dist/index');
  function fakeServer() {
    const handlers = {};
    return {
      handlers,
      listening: false,
      on(e, f) { handlers[e] = f; return this; },
      listen: jest.fn(function () { handlers.listening && handlers.listening(); }),
      close(cb) { cb && cb(); },
    };
  }
  afterEach(() => jest.restoreAllMocks());

  test('host is passed to listen when set', async () => {
    const fake = fakeServer();
    jest.spyOn(http, 'createServer').mockReturnValue(fake);
    index.register(() => Promise.resolve());
    await index.start({ listener: { port: 5999, host: '127.0.0.1' } });
    expect(fake.listen).toHaveBeenCalledWith(5999, '127.0.0.1');
    await index.shutdown();
  });
  test('default is unchanged: listen gets the port only', async () => {
    const fake = fakeServer();
    jest.spyOn(http, 'createServer').mockReturnValue(fake);
    let fresh;
    jest.isolateModules(() => { fresh = require('../../dist/index'); });
    fresh.register(() => Promise.resolve());
    await fresh.start({ listener: { port: 5998 } });
    expect(fake.listen).toHaveBeenCalledWith(5998);
  });
});

describe('Round 3: masking limits (N2, N3, N8)', () => {
  const { maskText, mask, collectSecrets } = require('../../dist/security');

  test('N2: 50,000 characters of letters finish fast', () => {
    const text = 'a'.repeat(50000);
    const t = process.hrtime.bigint();
    maskText(text, []);
    const ms = Number(process.hrtime.bigint() - t) / 1e6;
    expect(ms).toBeLessThan(50);
  });
  test('N2: two long runs with :// between finish fast', () => {
    const text = 'a'.repeat(200000) + '://' + 'b'.repeat(200000);
    const t = process.hrtime.bigint();
    maskText(text, []);
    expect(Number(process.hrtime.bigint() - t) / 1e6).toBeLessThan(100);
  });
  test('N2: uri credentials are still masked, also with a raw @ in the password', () => {
    expect(maskText('x mongodb://u:p@ss@host:1/db y')).not.toContain('ss@');
    expect(maskText('mongodb://u:secretpw@h/db')).not.toContain('secretpw');
  });
  test('N3: short secrets are not masked by value, the user name never', () => {
    const cfg = { listener: { basic_auth: { user: 'a', pass: 'x' }, headers: { 'x-h': ' ' } } };
    const secrets = collectSecrets(cfg);
    expect(secrets).toEqual([]);
    expect(maskText('received at /notify for stack abc', secrets)).toBe('received at /notify for stack abc');
    const cfg2 = { listener: { basic_auth: { user: 'administrator', pass: 'long-pass-1' } } };
    expect(collectSecrets(cfg2)).toEqual(['long-pass-1']);
  });
  test('N8: an object or array under a secret key is masked whole', () => {
    const out = mask({ token: ['x'], auth: { bearer: 'y' }, plain: 'ok' }, []);
    expect(JSON.stringify(out)).not.toMatch(/"x"|"y"/);
    expect(out.plain).toBe('ok');
  });
});

describe('Round 3: default answers equal master (N7)', () => {
  test('GET is 400', async () => {
    expect((await call(clone(defaultConfig), okNotify, { method: 'GET' })).statusCode).toBe(400);
  });
  test('wrong url is 404', async () => {
    expect((await call(clone(defaultConfig), okNotify, { url: '/other' })).statusCode).toBe(404);
  });
  test('bad JSON is 500', async () => {
    expect((await call(clone(defaultConfig), okNotify, { rawBody: '{bad' })).statusCode).toBe(500);
  });
  test('unknown action is 403', async () => {
    const body = JSON.stringify({ module: 'entry', event: 'nope', data: { locale: 'en', entry: {}, content_type: { uid: 'c' } } });
    expect((await call(clone(defaultConfig), okNotify, { rawBody: body })).statusCode).toBe(403);
  });
  test('N8: a failed notify logs the masked stack of an Error, and JSON for a plain object', async () => {
    const logger = require('../../dist/logger').logger;
    const logged = [];
    const spy = jest.spyOn(logger, 'error').mockImplementation((...a) => logged.push(require('util').format(...a)));
    const cfg = clone(defaultConfig);
    const res1 = await call(cfg, () => Promise.reject(new Error('boom at mongodb://u:pw123456@h/db')), {});
    await new Promise((r) => setImmediate(r));
    await call(clone(defaultConfig), () => Promise.reject({ code: 11 }), {});
    await new Promise((r) => setImmediate(r));
    spy.mockRestore();
    const all = logged.join('\n');
    expect(res1.statusCode).toBe(200);
    expect(all).toContain('boom at');
    expect(all).toMatch(/at .*\.js/);
    expect(all).not.toContain('pw123456');
    expect(all).toContain('"code":11');
  });
});

describe('Round 3: config values (N12)', () => {
  test('start refuses a header or basic auth value that is not a string or number', async () => {
    const index = freshIndex();
    index.register(() => Promise.resolve());
    await expect(index.start({ listener: { headers: { 'x-s': true } } })).rejects.toThrow(/headers/);
    await expect(index.start({ listener: { basic_auth: { user: {}, pass: 'x' } } })).rejects.toThrow(/basic_auth/);
  });
  test('a number header value is accepted and matches its text', async () => {
    const cfg = clone(defaultConfig);
    cfg.listener.headers = { 'x-n': 12345 };
    expect((await call(cfg, okNotify, { headers: { 'x-n': '12345' } })).statusCode).toBe(200);
  });
  test('createListener with an empty signature secret fails closed (401)', async () => {
    const cfg = clone(defaultConfig);
    cfg.listener.signature = { secret: '' };
    expect((await call(cfg, okNotify, {})).statusCode).toBe(401);
  });
  test('setConfig after start with an empty signature secret is refused', async () => {
    const index = freshIndex();
    expect(() => index.setConfig({ listener: { signature: { secret: '' } } })).toThrow(/signature/);
  });
});

describe('Round 4: the cut (F1), uri forms (F5), numeric secrets (F6), signature type (F2)', () => {
  const { maskText, collectSecrets } = require('../../dist/security');
  const SECRETV = 'SECRET-VALUE-Q9Z8W7';

  [3960, 3981, 3990, 4000, 4010, 0].forEach((start) => {
    test(`F1: a secret starting at character ${start} is not printed, whole or in part`, () => {
      const text = 'x'.repeat(start) + SECRETV + 'y'.repeat(2000);
      const out = maskText(text, [SECRETV]);
      expect(out).not.toMatch(/SECRET|Q9Z8|Z8W7|VALUE/);
      expect(out.length).toBeLessThanOrEqual(4000 + 20);
    });
  });

  test('F1: a uri whose @ is past the cut is still masked', () => {
    const text = 'x'.repeat(3970) + ' mongodb://dbuser:dbpassword-123456@host/db';
    expect(maskText(text, [])).not.toContain('dbpassword');
    const text2 = 'x'.repeat(3990) + ' mongodb://dbuser:dbpassword-123456@host/db';
    expect(maskText(text2, [])).not.toContain('dbpassword');
  });

  test('F1: a uri credential that starts inside the kept text and never ends in the window is masked to the end', () => {
    const text = 'x'.repeat(3990) + ' mongodb://dbuser:' + 'p'.repeat(6000);
    const out = maskText(text, []);
    expect(out).not.toMatch(/ppp/);
  });

  test('F5: user only, long password and the last @ are handled', () => {
    expect(maskText('https://tokenvalue@host/x')).not.toContain('tokenvalue');
    expect(maskText('mongodb://u:' + 'p'.repeat(900) + '@h/db')).not.toMatch(/ppp/);
    expect(maskText('mongodb://u:pa@ss@h/db')).not.toContain('ss@');
    expect(maskText('see https://example.com/path and a://b')).toBe('see https://example.com/path and a://b');
  });

  test('F5: the scan is linear (hostile input stays fast)', () => {
    const t = process.hrtime.bigint();
    maskText('a://'.repeat(1000) + 'b:'.repeat(1000) + '://' + 'c'.repeat(50000), []);
    expect(Number(process.hrtime.bigint() - t) / 1e6).toBeLessThan(50);
  });

  test('F6: a numeric secret of 6 digits or more is masked by value', () => {
    const secrets = collectSecrets({ listener: { headers: { 'x-n': 1234567 }, basic_auth: { user: 'u', pass: 7654321 } } });
    expect(secrets.sort()).toEqual(['1234567', '7654321']);
    expect(maskText('value 1234567 here', secrets)).not.toContain('1234567');
    expect(collectSecrets({ listener: { headers: { 'x-n': 12345 } } })).toEqual([]);
  });

  test('F2: signature.secret must be a string, and NaN is refused as a header value', async () => {
    const index = freshIndex();
    index.register(() => Promise.resolve());
    await expect(index.start({ listener: { signature: { secret: { a: 1 } } } })).rejects.toThrow(/signature/);
    await expect(index.start({ listener: { signature: { secret: 123 } } })).rejects.toThrow(/signature/);
    await expect(index.start({ listener: { headers: { 'x-n': NaN } } })).rejects.toThrow(/headers/);
  });
});

test('D-1: an earlier long mask does not pull a partly included secret into the output', () => {
  const { maskText } = require('../../dist/security');
  const long = 'Q'.repeat(1200);
  const other = 'R'.repeat(1100);
  // the second secret crosses the end of the masked window, the first one shrinks the text
  for (const start of [4000, 4300, 5000, 5190]) {
    const text = other + 'x'.repeat(start - other.length) + long + 'y'.repeat(3000);
    expect(maskText(text, [long, other])).not.toMatch(/QQ/);
  }
});
