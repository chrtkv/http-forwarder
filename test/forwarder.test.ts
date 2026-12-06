import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import Fastify from 'fastify';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { isIpWhitelisted, parseClientIp } from '../src/middleware/ipWhitelist.js';

function cfg(overrides: Record<string, string> = {}) {
  return loadConfig({
    TRUST_PROXY: 'false',
    FORWARD_TARGET_HEADER: 'x-forward-url',
    PORT: '0',
    HEARTBEAT_PATH: '/health',
    TRUSTED_IPS: '127.0.0.1',
    UPSTREAM_TIMEOUT_MS: '8000',
    MAX_BODY_BYTES: '1048576',
    ...overrides,
  });
}

const fetchOpts = { signal: AbortSignal.timeout(20_000) };

async function createEchoUpstream() {
  const app = Fastify({ logger: false });
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => {
    done(null, body);
  });
  app.get('/echo', async (request) => {
    return {
      auth: request.headers.authorization ?? null,
      url: request.url,
      proxyChain: {
        forwarded: request.headers.forwarded ?? null,
        'x-forwarded-for': request.headers['x-forwarded-for'] ?? null,
        'x-real-ip': request.headers['x-real-ip'] ?? null,
      },
    };
  });
  app.post('/echo', async (request) => {
    return {
      auth: request.headers.authorization ?? null,
      body: request.body instanceof Buffer ? request.body.toString('utf8') : '',
    };
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => app.close(),
  };
}

describe('IP whitelist helpers', () => {
  test('CIDR match', () => {
    const client = parseClientIp('10.1.2.3');
    assert.ok(client);
    assert.ok(isIpWhitelisted(client, ['10.0.0.0/8']));
  });

  test('non-whitelisted IP', () => {
    const client = parseClientIp('192.168.1.99');
    assert.ok(client);
    assert.equal(isIpWhitelisted(client, ['10.0.0.0/8']), false);
  });
});

describe(
  'HTTP forwarder',
  { concurrency: false },
  () => {
    test('heartbeat returns 200 and skips IP whitelist', async () => {
      const config = cfg({ TRUSTED_IPS: '' });
      const app = await buildApp(config);
      await app.listen({ port: 0, host: '127.0.0.1' });
      try {
        const addr = app.server.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        const res = await fetch(`http://127.0.0.1:${port}/health`, fetchOpts);
        assert.equal(res.status, 200);
        const body = (await res.json()) as { status: string };
        assert.equal(body.status, 'ok');
      } finally {
        await app.close();
      }
    });

    test('non-whitelisted IP receives 403 on forward', async () => {
      const config = cfg({ TRUSTED_IPS: '10.0.0.1' });
      const app = await buildApp(config);
      await app.listen({ port: 0, host: '127.0.0.1' });
      try {
        const addr = app.server.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        const res = await fetch(`http://127.0.0.1:${port}/x`, {
          ...fetchOpts,
          headers: { 'x-forward-url': 'http://example.com/' },
        });
        assert.equal(res.status, 403);
      } finally {
        await app.close();
      }
    });

    test('heartbeat path does not exempt other methods from the IP whitelist', async () => {
      let upstreamHits = 0;
      const upstream = createServer((_req, res) => {
        upstreamHits += 1;
        res.end('reached');
      });
      await new Promise<void>((resolve, reject) => {
        upstream.listen(0, '127.0.0.1', (err?: Error) => (err ? reject(err) : resolve()));
      });
      const uAddr = upstream.address();
      const uPort = typeof uAddr === 'object' && uAddr ? uAddr.port : 0;
      const config = cfg({ TRUSTED_IPS: '10.0.0.1' });
      const app = await buildApp(config);
      await app.listen({ port: 0, host: '127.0.0.1' });
      try {
        const addr = app.server.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']) {
          const res = await fetch(`http://127.0.0.1:${port}/health`, {
            ...fetchOpts,
            method,
            headers: { 'x-forward-url': `http://127.0.0.1:${uPort}/` },
          });
          assert.equal(res.status, 403, `${method} /health`);
        }
        assert.equal(upstreamHits, 0);
      } finally {
        upstream.close();
        await app.close();
      }
    });

    test('TRUST_PROXY uses X-Forwarded-For for whitelist', async () => {
      const upstream = await createEchoUpstream();
      const config = cfg({ TRUST_PROXY: 'true', TRUSTED_IPS: '10.0.0.1' });
      const app = await buildApp(config);
      await app.listen({ port: 0, host: '127.0.0.1' });
      try {
        const addr = app.server.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        const res = await fetch(`http://127.0.0.1:${port}/x`, {
          ...fetchOpts,
          headers: {
            'x-forward-url': `${upstream.origin}/echo`,
            'x-forwarded-for': '10.0.0.1',
          },
        });
        assert.equal(res.status, 200);
      } finally {
        await app.close();
        await upstream.close();
      }
    });

    test('TRUST_PROXY list trusts X-Forwarded-For only from those proxies', async () => {
      const upstream = await createEchoUpstream();
      async function statusFor(trustProxy: string, forwardedFor: string) {
        const app = await buildApp(cfg({ TRUST_PROXY: trustProxy, TRUSTED_IPS: '10.0.0.1' }));
        await app.listen({ port: 0, host: '127.0.0.1' });
        try {
          const addr = app.server.address();
          const port = typeof addr === 'object' && addr ? addr.port : 0;
          const res = await fetch(`http://127.0.0.1:${port}/x`, {
            ...fetchOpts,
            headers: { 'x-forward-url': `${upstream.origin}/echo`, 'x-forwarded-for': forwardedFor },
          });
          await res.arrayBuffer();
          return res.status;
        } finally {
          await app.close();
        }
      }
      try {
        // The test client connects from 127.0.0.1, so that address plays the proxy.
        assert.equal(await statusFor('127.0.0.1', '10.0.0.1'), 200);
        // An entry the client put before the proxy's own is not taken as the client address.
        assert.equal(await statusFor('127.0.0.1', '10.0.0.1, 10.0.0.2'), 403);
        // From a peer that is not a listed proxy the header is ignored.
        assert.equal(await statusFor('10.9.9.9', '10.0.0.1'), 403);
      } finally {
        await upstream.close();
      }
    });

    test('invalid TRUST_PROXY entry fails at startup', async () => {
      await assert.rejects(buildApp(cfg({ TRUST_PROXY: 'not-an-address' })));
    });

    test('proxy-chain headers are not passed upstream', async () => {
      const upstream = await createEchoUpstream();
      const app = await buildApp(cfg({}));
      await app.listen({ port: 0, host: '127.0.0.1' });
      try {
        const addr = app.server.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        const res = await fetch(`http://127.0.0.1:${port}/x`, {
          ...fetchOpts,
          headers: {
            'x-forward-url': `${upstream.origin}/echo`,
            'x-forwarded-for': '10.0.0.1',
            'x-real-ip': '10.0.0.1',
            forwarded: 'for=10.0.0.1',
          },
        });
        assert.equal(res.status, 200);
        const json = (await res.json()) as { proxyChain: Record<string, string | null> };
        assert.deepEqual(json.proxyChain, {
          forwarded: null,
          'x-forwarded-for': null,
          'x-real-ip': null,
        });
      } finally {
        await app.close();
        await upstream.close();
      }
    });

    test('each relay is logged with its target host, never the full URL; the heartbeat is not', async () => {
      const upstream = await createEchoUpstream();
      const lines: Array<Record<string, unknown>> = [];
      const logStream = {
        write: (msg: string) => {
          lines.push(JSON.parse(msg) as Record<string, unknown>);
        },
      };
      const app = await buildApp(cfg({}), logStream);
      await app.listen({ port: 0, host: '127.0.0.1' });
      try {
        const addr = app.server.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        const relay = await fetch(`http://127.0.0.1:${port}/x`, {
          ...fetchOpts,
          headers: { 'x-forward-url': `${upstream.origin}/echo?token=secret-value` },
        });
        assert.equal(relay.status, 200);
        await relay.arrayBuffer();
        const health = await fetch(`http://127.0.0.1:${port}/health`, fetchOpts);
        assert.equal(health.status, 200);
        await health.arrayBuffer();
      } finally {
        await app.close();
        await upstream.close();
      }
      const completed = lines.filter((l) => l.event === 'request_complete');
      assert.equal(completed.length, 1);
      // Fastify's own per-request lines stay off: request_complete is the one line a relay gets.
      assert.ok(!lines.some((l) => l.msg === 'incoming request' || l.msg === 'request completed'));
      assert.equal(completed[0].method, 'GET');
      assert.equal(completed[0].path, '/x');
      assert.equal(completed[0].statusCode, 200);
      assert.equal(completed[0].sourceIp, '127.0.0.1');
      assert.equal(completed[0].targetHost, '127.0.0.1');
      assert.ok(!lines.some((l) => JSON.stringify(l).includes('secret-value')));
    });

    test('OPTIONS returns 405', async () => {
      const config = cfg({});
      const app = await buildApp(config);
      await app.listen({ port: 0, host: '127.0.0.1' });
      try {
        const addr = app.server.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        const res = await fetch(`http://127.0.0.1:${port}/x`, {
          ...fetchOpts,
          method: 'OPTIONS',
        });
        assert.equal(res.status, 405);
      } finally {
        await app.close();
      }
    });

    test('GET forwards and passes Authorization', async () => {
      const upstream = await createEchoUpstream();
      const config = cfg({});
      const app = await buildApp(config);
      await app.listen({ port: 0, host: '127.0.0.1' });
      try {
        const addr = app.server.address();
        const fPort = typeof addr === 'object' && addr ? addr.port : 0;
        const res = await fetch(`http://127.0.0.1:${fPort}/ignored-path`, {
          ...fetchOpts,
          headers: {
            'x-forward-url': `${upstream.origin}/echo`,
            Authorization: 'Bearer secret-token',
          },
        });
        assert.equal(res.status, 200);
        const json = (await res.json()) as { auth: string | null };
        assert.equal(json.auth, 'Bearer secret-token');
      } finally {
        await app.close();
        await upstream.close();
      }
    });

    test('POST body is forwarded', async () => {
      const upstream = await createEchoUpstream();
      const config = cfg({});
      const app = await buildApp(config);
      await app.listen({ port: 0, host: '127.0.0.1' });
      try {
        const addr = app.server.address();
        const fPort = typeof addr === 'object' && addr ? addr.port : 0;
        const payload = JSON.stringify({ hello: 'world' });
        const res = await fetch(`http://127.0.0.1:${fPort}/p`, {
          ...fetchOpts,
          method: 'POST',
          headers: {
            'x-forward-url': `${upstream.origin}/echo`,
            'content-type': 'application/json',
          },
          body: payload,
        });
        assert.equal(res.status, 200);
        const json = (await res.json()) as { body: string };
        assert.equal(json.body, payload);
      } finally {
        await app.close();
        await upstream.close();
      }
    });

    test('upstream status and body pass through', async () => {
      const u = Fastify({ logger: false });
      u.get('/teapot', async (_req, reply) => {
        return reply.code(418).send('teapot');
      });
      await u.listen({ port: 0, host: '127.0.0.1' });
      const uAddr = u.server.address();
      const uPort = typeof uAddr === 'object' && uAddr ? uAddr.port : 0;
      const uOrigin = `http://127.0.0.1:${uPort}`;
      const config = cfg({});
      const app = await buildApp(config);
      await app.listen({ port: 0, host: '127.0.0.1' });
      try {
        const addr = app.server.address();
        const fPort = typeof addr === 'object' && addr ? addr.port : 0;
        const res = await fetch(`http://127.0.0.1:${fPort}/x`, {
          ...fetchOpts,
          headers: { 'x-forward-url': `${uOrigin}/teapot` },
        });
        assert.equal(res.status, 418);
        const text = await res.text();
        assert.equal(text, 'teapot');
      } finally {
        await app.close();
        await u.close();
      }
    });

    test('an upstream redirect is passed back, never followed', async () => {
      let targetHits = 0;
      const u = Fastify({ logger: false });
      u.get('/start', async (_req, reply) => reply.redirect('/target', 302));
      u.get('/target', async () => {
        targetHits += 1;
        return 'followed';
      });
      await u.listen({ port: 0, host: '127.0.0.1' });
      const uAddr = u.server.address();
      const uPort = typeof uAddr === 'object' && uAddr ? uAddr.port : 0;
      const app = await buildApp(cfg({}));
      await app.listen({ port: 0, host: '127.0.0.1' });
      try {
        const addr = app.server.address();
        const fPort = typeof addr === 'object' && addr ? addr.port : 0;
        const res = await fetch(`http://127.0.0.1:${fPort}/x`, {
          ...fetchOpts,
          redirect: 'manual',
          headers: { 'x-forward-url': `http://127.0.0.1:${uPort}/start` },
        });
        assert.equal(res.status, 302);
        assert.equal(res.headers.get('location'), '/target');
        await res.arrayBuffer();
        assert.equal(targetHits, 0);
      } finally {
        await app.close();
        await u.close();
      }
    });

    test('upstream timeout returns 504', async () => {
      const server = createServer(() => {});
      await new Promise<void>((resolve, reject) => {
        server.listen(0, '127.0.0.1', (err) => (err ? reject(err) : resolve()));
      });
      const addr = server.address();
      const hangPort = typeof addr === 'object' && addr ? addr.port : 0;
      const hangUrl = `http://127.0.0.1:${hangPort}/hang`;
      const config = cfg({ UPSTREAM_TIMEOUT_MS: '400' });
      const app = await buildApp(config);
      await app.listen({ port: 0, host: '127.0.0.1' });
      try {
        const appAddr = app.server.address();
        const fPort = typeof appAddr === 'object' && appAddr ? appAddr.port : 0;
        const res = await fetch(`http://127.0.0.1:${fPort}/x`, {
          ...fetchOpts,
          headers: { 'x-forward-url': hangUrl },
        });
        assert.equal(res.status, 504);
      } finally {
        server.closeAllConnections?.();
        server.close();
        await app.close();
      }
    });
  },
);
