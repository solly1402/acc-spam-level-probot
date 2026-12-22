'use strict';

const { Client, Options } = require('discord.js-selfbot-v13');
const { loadConfig } = require('./src/config');
const logger = require('./src/logger');
const { MessageDeck, randomIntInclusive } = require('./src/messages');
const { XpFarmer } = require('./src/farmer');
const { createMessageHandler, formatDuration } = require('./src/commands');
const { startHealthServer } = require('./src/server');

const config = loadConfig();
logger.setLogLevel(config.logLevel);
logger.registerSecret(config.token);
logger.registerSecret(config.statusToken);

let client = null;
let httpServer = null;
let shuttingDown = false;
let fatalAuthError = null;
let loginAttempt = 0;
let loginRetryTimer = null;
let disconnectedSince = null;

const deck = new MessageDeck(config);
const farmer = new XpFarmer({ client: null, config, deck });

function isPermanentAuthError(err) {
  const code = err?.code;
  const msg = String(err?.message || err || '');
  return (
    code === 'TOKEN_INVALID' ||
    code === 4004 ||
    code === 'DISALLOWED_INTENTS' ||
    /TOKEN_INVALID|4004|Authentication failed|Incorrect login details/i.test(msg)
  );
}

function createDiscordClient() {
  const instance = new Client({
    // Disable unnecessary DM voice polling & prevent accidental @everyone/@user mentions
    DMChannelVoiceStatusSync: 0,
    allowedMentions: { parse: [], repliedUser: false },
    TOTPKey: config.totpKey,
    restSweepInterval: 60,
    invalidRequestWarningInterval: 100,
    retryLimit: 2,
    restTimeOffset: 650,

    // Strict cache caps for Render.com 512 MB RAM Free Tier (keeps Guild/Channel/Role defaults intact)
    makeCache: Options.cacheWithLimits({
      ...Options.defaultMakeCacheSettings,
      MessageManager: 10,
      PresenceManager: 0,
      ReactionManager: 0,
      ReactionUserManager: 0,
      VoiceStateManager: 0,
      GuildEmojiManager: 0,
      GuildStickerManager: 0,
      GuildInviteManager: 0,
      GuildBanManager: 0,
      GuildScheduledEventManager: 0,
      StageInstanceManager: 0,
      AutoModerationRuleManager: 0,
      ThreadMemberManager: 0,
      ApplicationCommandManager: 0,
      GuildMemberManager: {
        maxSize: 15,
        keepOverLimit: (member) => member.id === member.client.user?.id,
      },
      UserManager: {
        maxSize: 40,
        keepOverLimit: (user) => user.id === user.client.user?.id,
      },
    }),

    // Periodic sweepers so long-running multi-week sessions never leak memory
    sweepers: {
      ...Options.defaultSweeperSettings,
      messages: {
        interval: 300,
        lifetime: 300,
      },
      threads: {
        interval: 900,
        lifetime: 1800,
      },
      users: {
        interval: 600,
        filter: () => (user) => user.id !== user.client.user?.id,
      },
    },
  });

  const handleMessage = createMessageHandler({
    getClient: () => client,
    config,
    farmer,
    deck,
    runMemoryCleanup,
  });

  instance.on('ready', () => {
    loginAttempt = 0;
    disconnectedSince = null;
    logger.info(
      `Discord session READY as ${instance.user.tag} | guilds: ${instance.guilds.cache.size} | RAM: ${Math.round(
        process.memoryUsage().rss / 1024 / 1024
      )} MB`
    );
    farmer.setClient(instance);
    farmer.start();
  });

  instance.on('messageCreate', handleMessage);

  instance.on('invalidRequestWarning', (data) => {
    logger.warn(
      `Discord invalid request warning: ${data.count} invalid requests (401/403/429), ${Math.round(
        data.remainingTime / 1000
      )}s remaining in window.`
    );
    // Protect Render IP & user token from Cloudflare 10,000 invalid requests / 10m ban
    if (data.count >= 150) {
      farmer.triggerSafetyCooldown(
        Math.max(600_000, data.remainingTime + 30_000),
        `High invalid request count (${data.count} in 10m)`
      );
    }
  });

  instance.on('shardDisconnect', (event) => {
    if (!disconnectedSince) disconnectedSince = Date.now();
    farmer.onDisconnect();
    logger.warn(`Gateway disconnected (code=${event?.code ?? 'unknown'}).`);
    if (event?.code === 4004) {
      fatalAuthError = 'Gateway closed with 4004 (Authentication Failed / Invalid Token)';
      farmer.triggerSafetyPause(fatalAuthError);
      destroyCurrentClient();
    }
  });

  instance.on('shardReconnecting', () => {
    if (!disconnectedSince) disconnectedSince = Date.now();
    logger.info('Gateway reconnecting...');
  });

  instance.on('shardResume', () => {
    disconnectedSince = null;
    logger.info('Gateway session resumed cleanly.');
    if (farmer.state === 'IDLE') {
      farmer.start();
    }
  });

  instance.on('warn', (info) => {
    logger.warn('Discord client warning:', info);
  });

  instance.on('error', (err) => {
    logger.error('Discord client error:', err);
  });

  return instance;
}

function destroyCurrentClient() {
  if (!client) return;
  const old = client;
  client = null;
  farmer.setClient(null);
  try {
    old.removeAllListeners();
    old.destroy();
  } catch (err) {
    logger.debug('Error while destroying old client:', err);
  }
}

function runMemoryCleanup(reason = 'watchdog') {
  const beforeMb = Number((process.memoryUsage().rss / 1024 / 1024).toFixed(1));
  try {
    if (client?.sweepers) {
      client.sweepers.sweepMessages(() => true);
      client.sweepers.sweepUsers((u) => u.id !== client.user?.id);
      client.sweepers.sweepGuildMembers((m) => m.id !== client.user?.id);
      client.sweepers.sweepPresences(() => true);
    }
    if (typeof global.gc === 'function') {
      global.gc();
    }
  } catch (err) {
    logger.debug('Memory cleanup error:', err);
  }
  const afterMb = Number((process.memoryUsage().rss / 1024 / 1024).toFixed(1));
  logger.info(`Memory cleanup (${reason}): ${beforeMb} MB -> ${afterMb} MB RSS`);
  return { beforeMb, afterMb };
}

async function loginWithRetry() {
  if (shuttingDown || fatalAuthError) return;

  if (!config.token) {
    fatalAuthError = 'Missing Discord TOKEN. Set TOKEN environment variable on Render.';
    logger.error(fatalAuthError);
    return;
  }

  if (!config.channelId) {
    logger.warn('CHANNEL_ID is missing or invalid. Bot will log in, wait, and allow =channel <id>.');
  }

  destroyCurrentClient();
  client = createDiscordClient();
  farmer.setClient(client);

  try {
    loginAttempt += 1;
    logger.info(`Connecting to Discord Gateway (attempt #${loginAttempt})...`);
    await client.login(config.token);
  } catch (err) {
    destroyCurrentClient();

    if (isPermanentAuthError(err)) {
      fatalAuthError = `Permanent authentication failure: ${err?.message || err}`;
      farmer.triggerSafetyPause(fatalAuthError);
      logger.error(`${fatalAuthError}. Halting login retries to avoid IP/account ban.`);
      return;
    }

    const backoffMs =
      Math.min(300_000, 10_000 * Math.pow(2, Math.min(loginAttempt - 1, 5))) +
      randomIntInclusive(1_000, 5_000);
    logger.error(`Login attempt #${loginAttempt} failed. Retrying in ${Math.round(backoffMs / 1000)}s:`, err);
    if (loginRetryTimer) clearTimeout(loginRetryTimer);
    loginRetryTimer = setTimeout(() => {
      loginRetryTimer = null;
      loginWithRetry();
    }, backoffMs);
  }
}

// Watchdog 1: Proactive RAM protection every 5 minutes (keeps RSS well below Render 512 MB limit)
const memoryWatchdog = setInterval(() => {
  if (shuttingDown) return;
  const rssMb = process.memoryUsage().rss / 1024 / 1024;
  if (rssMb >= config.rssSoftLimitMb) {
    logger.warn(`RSS memory (${rssMb.toFixed(1)} MB) reached soft limit (${config.rssSoftLimitMb} MB).`);
    runMemoryCleanup('soft-limit-threshold');
  }
}, 5 * 60 * 1000);
memoryWatchdog.unref();

// Watchdog 2: Recover from silent "Zombie WebSocket" disconnects stuck > 10 minutes
const wsWatchdog = setInterval(() => {
  if (shuttingDown || fatalAuthError || loginRetryTimer || !config.token) return;
  const isReady = Boolean(client && client.isReady());
  if (isReady) {
    disconnectedSince = null;
    return;
  }
  if (!disconnectedSince) {
    disconnectedSince = Date.now();
    return;
  }
  const stuckMs = Date.now() - disconnectedSince;
  if (stuckMs > 10 * 60 * 1000) {
    logger.warn(
      `Gateway not READY for ${Math.round(stuckMs / 60000)} minutes. Recreating Discord client cleanly...`
    );
    disconnectedSince = Date.now();
    farmer.onDisconnect();
    loginWithRetry();
  }
}, 2 * 60 * 1000);
wsWatchdog.unref();

// Compact 6-hour heartbeat log (avoids flooding Render logs over multi-week runs)
const heartbeatTimer = setInterval(() => {
  if (shuttingDown) return;
  const s = farmer.getStats();
  const rssMb = Math.round(process.memoryUsage().rss / 1024 / 1024);
  logger.info(
    `[HEARTBEAT] Uptime: ${formatDuration(process.uptime() * 1000)} | State: ${s.state} | Sent: ${
      s.totalSent
    } | Errors: ${s.totalErrors} | RAM: ${rssMb}/512 MB | WS: ${
      client?.isReady() ? `${Math.round(client.ws.ping)}ms` : 'disconnected'
    }`
  );
}, 6 * 60 * 60 * 1000);
heartbeatTimer.unref();

// Global crash shields for multi-week continuous uptime
process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled Promise Rejection (caught safely):', reason);
});

process.on('uncaughtException', (err) => {
  logger.error('Uncaught Exception (caught safely):', err);
});

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`Received ${signal}. Shutting down gracefully...`);

  clearInterval(memoryWatchdog);
  clearInterval(wsWatchdog);
  clearInterval(heartbeatTimer);
  if (loginRetryTimer) clearTimeout(loginRetryTimer);

  farmer.stop();
  destroyCurrentClient();

  if (httpServer) {
    await new Promise((resolve) => {
      const timeout = setTimeout(resolve, 4_000);
      timeout.unref();
      httpServer.close(() => {
        clearTimeout(timeout);
        resolve();
      });
    });
  }

  logger.info('Clean shutdown completed.');
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

async function bootstrap() {
  if (config.minIntervalMs < 60_000) {
    logger.warn(
      `MIN_INTERVAL_MS is ${config.minIntervalMs}ms (< 60000ms). ProBot enforces a 60s XP cooldown per message!`
    );
  }

  // Start HTTP server FIRST so Render's port binding check passes immediately on boot
  httpServer = await startHealthServer({
    config,
    getHealthSnapshot: () => ({
      ok: true,
      status: 'healthy',
      uptimeSec: Math.floor(process.uptime()),
    }),
    getDetailedStatus: (includePrivate) => {
      const mem = process.memoryUsage();
      const stats = farmer.getStats();
      const payload = {
        ok: !fatalAuthError,
        uptimeSec: Math.floor(process.uptime()),
        uptimeHuman: formatDuration(process.uptime() * 1000),
        gatewayReady: Boolean(client?.isReady()),
        gatewayPingMs: client?.isReady() ? Math.round(client.ws.ping) : null,
        memory: {
          rssMb: Number((mem.rss / 1024 / 1024).toFixed(1)),
          heapUsedMb: Number((mem.heapUsed / 1024 / 1024).toFixed(1)),
          limitMb: 512,
        },
        farmer: {
          state: stats.state,
          totalSent: stats.totalSent,
          totalErrors: stats.totalErrors,
          restBreaksTaken: stats.restBreaksTaken,
          intervalRangeSec: stats.intervalRangeSec,
          lastSentAgoSec: stats.lastSentAgoSec,
          nextSendInSec: stats.nextSendInSec,
          quietHours: stats.quietHours,
        },
      };
      if (includePrivate) {
        payload.account = client?.user?.tag || null;
        payload.channelId = stats.channelId || null;
        payload.lastError = fatalAuthError || stats.lastError || null;
      }
      return payload;
    },
  });

  await loginWithRetry();
}

bootstrap().catch((err) => {
  logger.error('Fatal bootstrap failure (HTTP port bind failed):', err);
  process.exit(1);
});
