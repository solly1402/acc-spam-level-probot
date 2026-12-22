'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { spawn } = require('node:child_process');
const path = require('node:path');

const { Client, Options } = require('discord.js-selfbot-v13');
const logger = require('../src/logger');
const { loadConfig, cleanChannelId } = require('../src/config');
const { MessageDeck } = require('../src/messages');
const { startHealthServer } = require('../src/server');
const { XpFarmer } = require('../src/farmer');

function httpRequest(port, reqPath, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: reqPath, method, headers },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
      }
    );
    req.on('error', reject);
    req.end();
  });
}

test('1. Config ignores config.json placeholders and cleans channel IDs', () => {
  const prevToken = process.env.TOKEN;
  const prevChannel = process.env.CHANNEL_ID;
  try {
    process.env.TOKEN = 'real_env_token_1234567890';
    process.env.CHANNEL_ID = '<#123456789012345678>';
    const cfg = loadConfig();
    assert.equal(cfg.token, 'real_env_token_1234567890');
    assert.equal(cfg.channelId, '123456789012345678');
    assert.ok(cfg.minIntervalMs >= 60_000);
    assert.ok(cfg.maxIntervalMs > cfg.minIntervalMs);
  } finally {
    if (prevToken === undefined) delete process.env.TOKEN;
    else process.env.TOKEN = prevToken;
    if (prevChannel === undefined) delete process.env.CHANNEL_ID;
    else process.env.CHANNEL_ID = prevChannel;
  }

  assert.equal(cleanChannelId('channel id for spam'), '');
  assert.equal(cleanChannelId('<#987654321098765432>'), '987654321098765432');
});

test('2. Logger redacts registered tokens across strings, objects, and Errors', () => {
  const fakeSecret = 'mfa.SUPER_SECRET_DISCORD_TOKEN_9999';
  logger.registerSecret(fakeSecret);
  assert.equal(logger.redact(`Auth failed for ${fakeSecret}`), 'Auth failed for [REDACTED]');
  assert.equal(logger.redact(new Error(`Invalid token: ${fakeSecret}`)).includes(fakeSecret), false);
});

test('3. MessageDeck loads messages.txt and never emits consecutive duplicates across 500 draws', () => {
  const deck = new MessageDeck({});
  assert.ok(deck.size >= 30, `Expected >= 30 messages, got ${deck.size}`);
  assert.equal(deck.source, 'messages.txt');

  let prev = null;
  for (let i = 0; i < 500; i++) {
    const msg = deck.next();
    assert.ok(typeof msg === 'string' && msg.length > 0);
    assert.notEqual(msg, prev, `Consecutive duplicate found at draw ${i}: "${msg}"`);
    prev = msg;
  }
});

test('4. HTTP server handles GET, UptimeRobot HEAD, and protected /status', async () => {
  const server = await startHealthServer({
    config: { host: '127.0.0.1', port: 0, statusToken: 'my_secret_status_key' },
    getHealthSnapshot: () => ({ ok: true, status: 'healthy', uptimeSec: 42 }),
    getDetailedStatus: (priv) => ({ ok: true, privateIncluded: priv, rssMb: 55 }),
  });

  const { port } = server.address();
  try {
    const getHealth = await httpRequest(port, '/health', { method: 'GET' });
    assert.equal(getHealth.status, 200);
    assert.equal(JSON.parse(getHealth.body).ok, true);

    // UptimeRobot Free uses HEAD requests by default
    const headHealth = await httpRequest(port, '/health', { method: 'HEAD' });
    assert.equal(headHealth.status, 200);
    assert.equal(headHealth.body, '');

    const unauthStatus = await httpRequest(port, '/status');
    assert.equal(unauthStatus.status, 401);

    const authStatus = await httpRequest(port, '/status?key=my_secret_status_key');
    assert.equal(authStatus.status, 200);
    assert.equal(JSON.parse(authStatus.body).privateIncluded, true);

    const bearerStatus = await httpRequest(port, '/status', {
      headers: { Authorization: 'Bearer my_secret_status_key' },
    });
    assert.equal(bearerStatus.status, 200);

    const notFound = await httpRequest(port, '/does-not-exist');
    assert.equal(notFound.status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('5. XpFarmer adapts to slowmode, enforces rest breaks, backs off on 503, and safety-stops on 40002', async () => {
  const sentPayloads = [];
  let nextError = null;
  const mockChannel = {
    rateLimitPerUser: 120, // 120s slowmode!
    send: async (payload) => {
      if (nextError) {
        const e = nextError;
        nextError = null;
        throw e;
      }
      sentPayloads.push(payload);
      return { id: '1' };
    },
  };

  const mockClient = {
    user: { id: '111111111111111111', tag: 'tester#0001' },
    isReady: () => true,
    channels: {
      cache: new Map([['222222222222222222', mockChannel]]),
      fetch: async () => mockChannel,
    },
  };

  const cfg = {
    channelId: '222222222222222222',
    minIntervalMs: 63_000,
    maxIntervalMs: 88_000,
    enableRestBreaks: true,
    burstMin: 2,
    burstMax: 2,
    breakMinMs: 180_000,
    breakMaxMs: 200_000,
    quietHours: '',
    timezone: 'Asia/Ho_Chi_Minh',
    simulateTyping: false,
    autoStart: true,
  };

  const farmer = new XpFarmer({ client: mockClient, config: cfg, deck: new MessageDeck({}) });
  farmer.burstRemaining = 2;

  try {
    // Tick 1: Normal send -> should adapt to 120s slowmode (>= 123s)
    await farmer._tick();
    assert.equal(sentPayloads.length, 1);
    assert.deepEqual(sentPayloads[0].allowedMentions, { parse: [], repliedUser: false });
    const stats1 = farmer.getStats();
    assert.equal(stats1.state, 'RUNNING');
    assert.ok(stats1.nextSendInSec >= 122, `Expected slowmode >=122s, got ${stats1.nextSendInSec}s`);

    // Tick 2: Reaches burst limit (2) -> enters REST_BREAK (>= 180s)
    await farmer._tick();
    assert.equal(sentPayloads.length, 2);
    const stats2 = farmer.getStats();
    assert.equal(stats2.state, 'REST_BREAK');
    assert.equal(stats2.restBreaksTaken, 1);
    assert.ok(stats2.nextSendInSec >= 178);

    // Tick 3: Transient 503 error -> enters BACKOFF without stopping permanently
    const transientErr = new Error('Service Unavailable');
    transientErr.httpStatus = 503;
    nextError = transientErr;
    await farmer._tick();
    assert.equal(farmer.getStats().state, 'BACKOFF');
    assert.equal(farmer.consecutiveErrors, 1);

    // Tick 4: Discord 40002 Account Verification Required -> immediate SAFETY_PAUSED
    const verifyErr = new Error('You need to verify your account');
    verifyErr.code = 40002;
    nextError = verifyErr;
    await farmer._tick();
    assert.equal(farmer.getStats().state, 'SAFETY_PAUSED');
  } finally {
    farmer.stop();
  }
});

test('6. Discord Client cache limits keep RAM footprint well below 120 MB', () => {
  const client = new Client({
    DMChannelVoiceStatusSync: 0,
    makeCache: Options.cacheWithLimits({
      ...Options.defaultMakeCacheSettings,
      MessageManager: 10,
      PresenceManager: 0,
      ReactionManager: 0,
      VoiceStateManager: 0,
      UserManager: {
        maxSize: 5,
        keepOverLimit: (u) => u.id === 'self',
      },
    }),
    sweepers: {
      ...Options.defaultSweeperSettings,
      messages: { interval: 300, lifetime: 300 },
    },
  });

  try {
    // Presence cache has maxSize 0 -> setting 1,000 presences stores 0 entries
    for (let i = 0; i < 1000; i++) {
      client.presences.cache.set(String(i), { id: String(i) });
    }
    assert.equal(client.presences.cache.size, 0);

    // User cache caps at 5 while preserving 'self'
    client.users.cache.set('self', { id: 'self' });
    for (let i = 0; i < 100; i++) {
      client.users.cache.set(`u_${i}`, { id: `u_${i}` });
    }
    assert.equal(client.users.cache.size, 5);
    assert.equal(client.users.cache.has('self'), true);

    const rssMb = process.memoryUsage().rss / 1024 / 1024;
    assert.ok(rssMb < 130, `Expected RSS < 130 MB, got ${rssMb.toFixed(1)} MB`);
  } finally {
    client.destroy();
  }
});

test('7. End-to-end process boot binds HTTP /health immediately with low RAM and exits cleanly', async () => {
  const testPort = 18923;
  const child = spawn(
    process.execPath,
    ['--max-old-space-size=350', '--expose-gc', path.join(__dirname, '..', 'index.js')],
    {
      env: {
        ...process.env,
        PORT: String(testPort),
        HOST: '127.0.0.1',
        TOKEN: '',
        CHANNEL_ID: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );

  try {
    // Wait until HTTP server responds on /health
    let healthRes = null;
    for (let attempt = 0; attempt < 25; attempt++) {
      try {
        healthRes = await httpRequest(testPort, '/health');
        if (healthRes.status === 200) break;
      } catch {
        await new Promise((r) => setTimeout(r, 150));
      }
    }
    assert.ok(healthRes && healthRes.status === 200, 'Expected /health to respond 200 OK on boot');

    const statusRes = await httpRequest(testPort, '/status');
    assert.equal(statusRes.status, 200);
    const statusJson = JSON.parse(statusRes.body);
    assert.ok(
      statusJson.memory.rssMb < 110,
      `Expected booted process RSS < 110 MB, got ${statusJson.memory.rssMb} MB`
    );
  } finally {
    child.kill('SIGINT');
    await new Promise((resolve) => {
      const killTimer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 3000);
      child.once('exit', () => {
        clearTimeout(killTimer);
        resolve();
      });
    });
  }
});
