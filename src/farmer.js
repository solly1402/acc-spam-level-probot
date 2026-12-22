'use strict';

const logger = require('./logger');
const { randomIntInclusive } = require('./messages');
const { cleanChannelId } = require('./config');

// Discord error codes that require pausing rather than blind retrying
const PERMISSION_OR_CHANNEL_CODES = new Set([
  10003, // Unknown Channel
  10004, // Unknown Guild
  50001, // Missing Access
  50013, // Missing Permissions
  50083, // Thread is archived
]);

const ACCOUNT_SAFETY_CODES = new Set([
  40002, // You need to verify your account in order to perform this action
  40003, // You are opening direct messages too fast
  20028, // The write action you are performing on the channel has hit the write rate limit
]);

function parseQuietWindow(spec) {
  if (!spec || typeof spec !== 'string') return null;
  const match = spec.trim().match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
  if (!match) return null;
  const sh = Number(match[1]);
  const sm = Number(match[2]);
  const eh = Number(match[3]);
  const em = Number(match[4]);
  if (sh > 23 || eh > 23 || sm > 59 || em > 59) return null;
  return { startMin: sh * 60 + sm, endMin: eh * 60 + em, label: spec.trim() };
}

function getMinutesInTimezone(date, timeZone) {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(date);
    const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? 0) % 24;
    const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
    return hour * 60 + minute;
  } catch {
    return date.getHours() * 60 + date.getMinutes();
  }
}

function isInsideQuietWindow(windowSpec, nowMinutes) {
  if (!windowSpec) return false;
  const { startMin, endMin } = windowSpec;
  if (startMin === endMin) return false;
  if (startMin < endMin) {
    return nowMinutes >= startMin && nowMinutes < endMin;
  }
  // Overnight window, e.g. 23:30 - 05:30
  return nowMinutes >= startMin || nowMinutes < endMin;
}

class XpFarmer {
  constructor({ client, config, deck }) {
    this.client = client;
    this.config = config;
    this.deck = deck;

    this.channelId = config.channelId;
    this.cachedChannel = null;
    this.quietWindow = parseQuietWindow(config.quietHours);

    this.timer = null;
    this.typingTimer = null;
    this.state = config.autoStart ? 'IDLE' : 'PAUSED';
    this.userPaused = !config.autoStart;
    this.safetyReason = null;
    this.stopped = false;

    this.totalSent = 0;
    this.totalErrors = 0;
    this.consecutiveErrors = 0;
    this.restBreaksTaken = 0;
    this.startedAt = Date.now();
    this.lastSentAt = null;
    this.nextScheduledAt = null;
    this.lastError = null;

    this.burstRemaining = this._rollBurstCount();
  }

  setClient(client) {
    this.client = client;
    this.cachedChannel = null;
  }

  _rollBurstCount() {
    return randomIntInclusive(this.config.burstMin, this.config.burstMax);
  }

  _clearTimers() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.typingTimer) {
      clearTimeout(this.typingTimer);
      this.typingTimer = null;
    }
    this.nextScheduledAt = null;
  }

  start() {
    if (this.stopped) return;
    if (!this.channelId) {
      this.state = 'PAUSED';
      logger.warn('CHANNEL_ID is not configured yet. Farming loop is paused until set.');
      return;
    }
    if (this.userPaused) {
      this.state = 'PAUSED';
      logger.info('Auto-start disabled or paused by user. Use =resume to start farming.');
      return;
    }
    if (this.state === 'SAFETY_PAUSED') {
      logger.warn(`Farming remains in SAFETY_PAUSED (${this.safetyReason}). Use =resume to override.`);
      return;
    }

    this._clearTimers();
    this.state = 'RUNNING';
    // Initial randomized warmup delay (5s - 15s) after READY so we never fire immediately on handshake
    const initialDelay = randomIntInclusive(5_000, 15_000);
    logger.info(
      `XP loop armed for channel ${this.channelId} | interval ${Math.round(
        this.config.minIntervalMs / 1000
      )}s-${Math.round(this.config.maxIntervalMs / 1000)}s | pool ${this.deck.size} msgs (${
        this.deck.source
      }) | first send in ${Math.round(initialDelay / 1000)}s`
    );
    this._schedule(initialDelay);
  }

  pause(reason = 'Paused by user command') {
    this.userPaused = true;
    this._clearTimers();
    this.state = 'PAUSED';
    logger.info(`XP loop paused: ${reason}`);
  }

  resume() {
    if (this.stopped) return false;
    if (!this.channelId) return false;
    this.userPaused = false;
    this.safetyReason = null;
    this.consecutiveErrors = 0;
    this.state = 'RUNNING';
    this._clearTimers();
    const delay = randomIntInclusive(3_000, 8_000);
    logger.info(`XP loop resumed. Next message in ${Math.round(delay / 1000)}s.`);
    this._schedule(delay);
    return true;
  }

  triggerSafetyCooldown(delayMs, reason) {
    if (this.stopped || this.userPaused || this.state === 'SAFETY_PAUSED') return;
    this._clearTimers();
    this.state = 'BACKOFF';
    this.lastError = reason;
    logger.warn(`Safety cooldown activated for ${Math.round(delayMs / 1000)}s: ${reason}`);
    this._schedule(delayMs);
  }

  triggerSafetyPause(reason) {
    this._clearTimers();
    this.state = 'SAFETY_PAUSED';
    this.safetyReason = reason;
    this.lastError = reason;
    logger.error(`[CRITICAL SAFETY STOP] XP loop paused to protect Discord account: ${reason}`);
  }

  setChannel(rawId) {
    const cleaned = cleanChannelId(rawId);
    if (!cleaned) return null;
    this.channelId = cleaned;
    this.cachedChannel = null;
    this.consecutiveErrors = 0;
    logger.info(`Target XP channel switched to ${cleaned}`);
    if (!this.userPaused && this.state !== 'SAFETY_PAUSED' && !this.stopped) {
      this._clearTimers();
      this.state = 'RUNNING';
      this._schedule(randomIntInclusive(4_000, 9_000));
    }
    return cleaned;
  }

  onDisconnect() {
    if (this.stopped || this.userPaused || this.state === 'SAFETY_PAUSED') return;
    this._clearTimers();
    this.state = 'IDLE';
  }

  stop() {
    this.stopped = true;
    this._clearTimers();
    this.state = 'STOPPED';
  }

  _schedule(delayMs) {
    if (this.stopped || this.userPaused || this.state === 'SAFETY_PAUSED') return;
    this._clearTimers();
    const safeDelay = Math.max(2_000, Math.floor(delayMs));
    this.nextScheduledAt = Date.now() + safeDelay;
    this.timer = setTimeout(() => {
      this.timer = null;
      this._tick().catch((err) => {
        logger.error('Unexpected tick error:', err);
        this._schedule(60_000);
      });
    }, safeDelay);
  }

  async _resolveChannel() {
    if (this.cachedChannel && typeof this.cachedChannel.send === 'function') {
      return this.cachedChannel;
    }
    let ch = this.client.channels.cache.get(this.channelId);
    if (!ch) {
      ch = await this.client.channels.fetch(this.channelId);
    }
    if (!ch || typeof ch.send !== 'function') {
      const err = new Error(`Channel ${this.channelId} is not a valid text channel`);
      err.code = 10003;
      throw err;
    }
    this.cachedChannel = ch;
    return ch;
  }

  async _sleepInterruptible(ms) {
    return new Promise((resolve) => {
      this.typingTimer = setTimeout(() => {
        this.typingTimer = null;
        resolve();
      }, ms);
    });
  }

  async _tick() {
    if (this.stopped || this.userPaused || this.state === 'SAFETY_PAUSED') return;

    // 1. Check optional quiet hours window
    if (this.quietWindow) {
      const nowMin = getMinutesInTimezone(new Date(), this.config.timezone);
      if (isInsideQuietWindow(this.quietWindow, nowMin)) {
        if (this.state !== 'QUIET_HOURS') {
          logger.info(
            `Entered configured quiet hours (${this.quietWindow.label} ${this.config.timezone}). Pausing sends.`
          );
        }
        this.state = 'QUIET_HOURS';
        this._schedule(300_000); // Re-check every 5 minutes
        return;
      }
    }

    // 2. Ensure Discord Gateway is READY before attempting REST call
    if (!this.client || !this.client.isReady() || !this.client.user) {
      this.state = 'BACKOFF';
      this._schedule(15_000);
      return;
    }

    try {
      const channel = await this._resolveChannel();
      const content = this.deck.next();

      if (this.config.simulateTyping) {
        await channel.sendTyping().catch(() => {});
        await this._sleepInterruptible(randomIntInclusive(1_200, 2_600));
        if (this.stopped || this.userPaused || this.state === 'SAFETY_PAUSED') return;
      }

      await channel.send({
        content,
        allowedMentions: { parse: [], repliedUser: false },
      });

      this.totalSent += 1;
      this.consecutiveErrors = 0;
      this.lastSentAt = Date.now();
      this.state = 'RUNNING';

      // Adapt dynamically if the Discord channel has slowmode enabled
      const slowmodeMs = Number(channel.rateLimitPerUser || 0) * 1_000;
      const effectiveMin = Math.max(this.config.minIntervalMs, slowmodeMs > 0 ? slowmodeMs + 3_500 : 0);
      const effectiveMax = Math.max(effectiveMin + 5_000, this.config.maxIntervalMs);

      // Periodic human-like short rest break every N messages
      if (this.config.enableRestBreaks) {
        this.burstRemaining -= 1;
        if (this.burstRemaining <= 0) {
          this.burstRemaining = this._rollBurstCount();
          this.restBreaksTaken += 1;
          const breakMs = randomIntInclusive(this.config.breakMinMs, this.config.breakMaxMs);
          this.state = 'REST_BREAK';
          logger.info(
            `Taking natural rest break #${this.restBreaksTaken} for ${Math.round(
              breakMs / 1000
            )}s (total sent: ${this.totalSent})`
          );
          this._schedule(breakMs);
          return;
        }
      }

      const nextDelay = randomIntInclusive(effectiveMin, effectiveMax);
      this._schedule(nextDelay);
    } catch (err) {
      this._handleSendError(err);
    }
  }

  _handleSendError(err) {
    this.totalErrors += 1;
    this.consecutiveErrors += 1;
    const code = err?.code;
    const status = err?.httpStatus;
    const msg = String(err?.message || err);
    this.lastError = `[code=${code ?? 'n/a'} http=${status ?? 'n/a'}] ${msg.slice(0, 160)}`;

    // 1. Account verification / Captcha / Unauthorized -> IMMEDIATE SAFETY STOP
    if (
      status === 401 ||
      code === 'TOKEN_INVALID' ||
      code === 'CAPTCHA_SOLVER_NOT_IMPLEMENTED' ||
      msg.toUpperCase().includes('CAPTCHA') ||
      ACCOUNT_SAFETY_CODES.has(code)
    ) {
      this.triggerSafetyPause(this.lastError);
      return;
    }

    // 2. Deleted channel or revoked permissions -> drop cache & pause after 5 consecutive hits
    if (status === 403 || status === 404 || PERMISSION_OR_CHANNEL_CODES.has(code)) {
      this.cachedChannel = null;
      if (this.consecutiveErrors >= 5) {
        this.triggerSafetyPause(
          `Channel inaccessible 5 times in a row (${this.lastError}). Check permissions or switch channel.`
        );
        return;
      }
      const delay = Math.min(300_000, 60_000 * this.consecutiveErrors);
      this.state = 'BACKOFF';
      logger.warn(`Channel/permission error (#${this.consecutiveErrors}), retrying in ${delay / 1000}s: ${this.lastError}`);
      this._schedule(delay);
      return;
    }

    // 3. Rate limit or channel slowmode (429 / 20016)
    if (status === 429 || code === 20016 || err?.name === 'RateLimitError') {
      this.cachedChannel = null; // Re-fetch channel next time to pick up updated slowmode
      const retryBase =
        Number(err?.timeout) ||
        (Number(err?.retry_after) ? Number(err.retry_after) * 1_000 : 45_000);
      const delay = Math.min(600_000, Math.max(15_000, retryBase + randomIntInclusive(4_000, 9_000)));
      this.state = 'BACKOFF';
      logger.warn(`Rate limited / slowmode hit. Backing off for ${Math.round(delay / 1000)}s.`);
      this._schedule(delay);
      return;
    }

    // 4. Transient network / Discord 5xx errors -> exponential backoff up to 5 minutes
    const expDelay =
      Math.min(300_000, 15_000 * Math.pow(2, Math.min(this.consecutiveErrors - 1, 5))) +
      randomIntInclusive(1_000, 5_000);
    this.state = 'BACKOFF';
    logger.warn(
      `Transient send error (#${this.consecutiveErrors}), retrying in ${Math.round(expDelay / 1000)}s: ${
        this.lastError
      }`
    );
    this._schedule(expDelay);
  }

  getStats() {
    const now = Date.now();
    return {
      state: this.state,
      totalSent: this.totalSent,
      totalErrors: this.totalErrors,
      consecutiveErrors: this.consecutiveErrors,
      restBreaksTaken: this.restBreaksTaken,
      poolSize: this.deck.size,
      poolSource: this.deck.source,
      intervalRangeSec: `${Math.round(this.config.minIntervalMs / 1000)}-${Math.round(
        this.config.maxIntervalMs / 1000
      )}`,
      restBreaksEnabled: this.config.enableRestBreaks,
      quietHours: this.quietWindow ? `${this.quietWindow.label} (${this.config.timezone})` : 'disabled',
      lastSentAgoSec: this.lastSentAt ? Math.max(0, Math.round((now - this.lastSentAt) / 1000)) : null,
      nextSendInSec: this.nextScheduledAt ? Math.max(0, Math.round((this.nextScheduledAt - now) / 1000)) : null,
      lastError: this.lastError,
      safetyReason: this.safetyReason,
      channelConfigured: Boolean(this.channelId),
      channelId: this.channelId,
    };
  }
}

module.exports = {
  XpFarmer,
};
