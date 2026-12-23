'use strict';

const fs = require('node:fs');
const path = require('node:path');

const PLACEHOLDERS = new Set([
  '',
  'tokenhere',
  'your_token_here',
  'your-token-here',
  'discord_token_here',
  'channel id for spam',
  'channel-id',
  'your_channel_id',
  'your-channel-id',
  '000000000000000000',
]);

function loadDotEnv(envPath = path.join(process.cwd(), '.env')) {
  if (!fs.existsSync(envPath)) return;
  try {
    const raw = fs.readFileSync(envPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      let val = trimmed.slice(eqIdx + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (!(key in process.env)) {
        process.env[key] = val;
      }
    }
  } catch {
    // Ignore .env read errors in containerized environments
  }
}

function loadJsonConfig(configPath = path.join(process.cwd(), 'config.json')) {
  if (!fs.existsSync(configPath)) return {};
  try {
    return JSON.parse(fs.readFileSync(configPath, 'utf8')) || {};
  } catch {
    return {};
  }
}

function cleanValue(val) {
  if (typeof val !== 'string') return '';
  const trimmed = val.trim().replace(/^["']|["']$/g, '').trim();
  if (PLACEHOLDERS.has(trimmed.toLowerCase())) return '';
  return trimmed;
}

function cleanChannelId(val) {
  const cleaned = cleanValue(String(val ?? '')).replace(/[<#>]/g, '').trim();
  return /^\d{15,22}$/.test(cleaned) ? cleaned : '';
}

function parseIntSetting(envVal, fallback, min, max) {
  const raw = envVal !== undefined && envVal !== '' ? Number(envVal) : Number(fallback);
  if (!Number.isFinite(raw)) return fallback;
  let n = Math.floor(raw);
  if (min !== undefined && n < min) n = min;
  if (max !== undefined && n > max) n = max;
  return n;
}

function parseBoolSetting(envVal, fallback) {
  if (envVal === undefined || envVal === '') return Boolean(fallback);
  const s = String(envVal).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(s)) return true;
  if (['0', 'false', 'no', 'off'].includes(s)) return false;
  return Boolean(fallback);
}

function loadConfig() {
  loadDotEnv();
  const fileConfig = loadJsonConfig();

  const token =
    cleanValue(process.env.TOKEN) ||
    cleanValue(process.env.DISCORD_TOKEN) ||
    cleanValue(process.env.token) ||
    cleanValue(fileConfig.Token) ||
    cleanValue(fileConfig.token);

  const channelId =
    cleanChannelId(process.env.CHANNEL_ID) ||
    cleanChannelId(process.env.CHANNEL) ||
    cleanChannelId(process.env.channel) ||
    cleanChannelId(fileConfig.Channel) ||
    cleanChannelId(fileConfig.channelId);

  const prefix =
    cleanValue(process.env.PREFIX) ||
    cleanValue(fileConfig.Prefix) ||
    '=';

  const port = parseIntSetting(process.env.PORT || process.env.SERVER_PORT, 10000, 1, 65535);
  const host = cleanValue(process.env.HOST) || '0.0.0.0';

  // ProBot XP has a 60-second cooldown per message; 63s-88s maximizes XP with natural jitter.
  const minIntervalMs = parseIntSetting(
    process.env.MIN_INTERVAL_MS,
    fileConfig.MinIntervalMs ?? 63_000,
    15_000,
    3_600_000
  );
  const rawMaxInterval = parseIntSetting(
    process.env.MAX_INTERVAL_MS,
    fileConfig.MaxIntervalMs ?? 88_000,
    15_000,
    3_600_000
  );
  const maxIntervalMs = Math.max(minIntervalMs + 4_000, rawMaxInterval);

  // Periodic short human-like breaks every N messages to avoid 24/7 robotic cadence flags
  const enableRestBreaks = parseBoolSetting(
    process.env.ENABLE_REST_BREAKS,
    fileConfig.EnableRestBreaks ?? true
  );
  const burstMin = parseIntSetting(process.env.BURST_MIN, fileConfig.BurstMin ?? 35, 5, 500);
  const burstMax = Math.max(
    burstMin + 5,
    parseIntSetting(process.env.BURST_MAX, fileConfig.BurstMax ?? 65, 10, 1000)
  );
  const breakMinMs = parseIntSetting(
    process.env.BREAK_MIN_MS,
    fileConfig.BreakMinMs ?? 180_000,
    30_000,
    3_600_000
  );
  const breakMaxMs = Math.max(
    breakMinMs + 30_000,
    parseIntSetting(process.env.BREAK_MAX_MS, fileConfig.BreakMaxMs ?? 480_000, 60_000, 7_200_000)
  );

  // Optional quiet hours window, e.g. "02:00-05:30" (empty = disabled, runs 24/7)
  const quietHours = cleanValue(process.env.QUIET_HOURS) || cleanValue(fileConfig.QuietHours) || '';
  const timezone =
    cleanValue(process.env.TIMEZONE) ||
    cleanValue(process.env.TZ) ||
    cleanValue(fileConfig.Timezone) ||
    'Asia/Ho_Chi_Minh';

  const simulateTyping = parseBoolSetting(
    process.env.SIMULATE_TYPING,
    fileConfig.SimulateTyping ?? false
  );
  const autoStart = parseBoolSetting(process.env.AUTO_START, fileConfig.AutoStart ?? true);
  const statusToken = cleanValue(process.env.STATUS_TOKEN) || cleanValue(fileConfig.StatusToken);
  const totpKey = cleanValue(process.env.TOTP_KEY) || cleanValue(fileConfig.TOTPKey) || null;

  // Render Free Tier has 512 MB RAM; trigger proactive sweep + GC at 400 MB RSS
  const rssSoftLimitMb = parseIntSetting(process.env.RSS_SOFT_LIMIT_MB, 400, 150, 490);
  const logLevel = (cleanValue(process.env.LOG_LEVEL) || 'info').toLowerCase();

  return {
    token,
    channelId,
    prefix,
    port,
    host,
    minIntervalMs,
    maxIntervalMs,
    enableRestBreaks,
    burstMin,
    burstMax,
    breakMinMs,
    breakMaxMs,
    quietHours,
    timezone,
    simulateTyping,
    autoStart,
    statusToken,
    totpKey,
    rssSoftLimitMb,
    logLevel,
    fileMessages: Array.isArray(fileConfig.Messages) ? fileConfig.Messages : null,
  };
}

module.exports = {
  loadConfig,
  cleanChannelId,
};
