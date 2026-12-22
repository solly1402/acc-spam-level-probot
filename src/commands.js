'use strict';

const logger = require('./logger');

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '0s';
  const totalSec = Math.floor(ms / 1000);
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  return `${days}d ${hours}h ${minutes}m ${seconds}s`;
}

async function safeRespond(message, content) {
  const payload = {
    content,
    allowedMentions: { parse: [], repliedUser: false },
  };
  try {
    return await message.reply(payload);
  } catch {
    return await message.channel.send(payload);
  }
}

function createMessageHandler({ getClient, config, farmer, deck, runMemoryCleanup }) {
  return async function onMessageCreate(message) {
    const client = getClient();
    // Ultra-fast O(1) exit for 99.999% of messages across all guilds (saves Render 0.1 vCPU)
    if (!client?.user || !message?.author || message.author.id !== client.user.id) return;
    if (typeof message.content !== 'string' || !message.content.startsWith(config.prefix)) return;

    const raw = message.content.slice(config.prefix.length).trim();
    if (!raw) return;

    const args = raw.split(/\s+/);
    const command = args.shift().toLowerCase();

    try {
      if (command === 'help') {
        const p = config.prefix;
        return await safeRespond(
          message,
          [
            '**Self-Control Commands:**',
            `\`${p}status\` (\`${p}stats\`) - View XP loop stats, RAM, and next message timer`,
            `\`${p}pause\` / \`${p}resume\` - Pause or resume XP farming live`,
            `\`${p}channel [id]\` - View or switch target XP channel ID`,
            `\`${p}reload\` - Reload messages from \`messages.txt\``,
            `\`${p}gc\` - Sweep caches & trigger V8 garbage collection`,
            `\`${p}ping\` | \`${p}uptime\` | \`${p}avatar [@user]\` | \`${p}servericon\``,
          ].join('\n')
        );
      }

      if (command === 'ping') {
        const sent = await safeRespond(message, 'Pinging...');
        const rtt = sent.createdTimestamp - message.createdTimestamp;
        const apiPing = Math.round(client.ws.ping);
        return await sent.edit(`Pong! Latency: ${rtt}ms | Gateway: ${apiPing}ms`);
      }

      if (command === 'uptime') {
        const procUp = formatDuration(process.uptime() * 1000);
        const wsUp = formatDuration(client.uptime || 0);
        return await safeRespond(message, `Process Uptime: ${procUp} | Session Uptime: ${wsUp}`);
      }

      if (command === 'status' || command === 'stats') {
        const s = farmer.getStats();
        const mem = process.memoryUsage();
        const rssMb = (mem.rss / 1024 / 1024).toFixed(1);
        const heapMb = (mem.heapUsed / 1024 / 1024).toFixed(1);
        const lines = [
          `**State:** \`${s.state}\`${s.safetyReason ? ` (${s.safetyReason})` : ''}`,
          `**Target Channel:** ${s.channelId ? `<#${s.channelId}> (\`${s.channelId}\`)` : 'Not set'}`,
          `**Sent:** \`${s.totalSent}\` | **Errors:** \`${s.totalErrors}\` | **Rest Breaks:** \`${s.restBreaksTaken}\``,
          `**Timing:** \`${s.intervalRangeSec}s\` | **Next in:** \`${
            s.nextSendInSec !== null ? `${s.nextSendInSec}s` : 'n/a'
          }\` | **Quiet Hours:** \`${s.quietHours}\``,
          `**Pool:** \`${s.poolSize}\` msgs (\`${s.poolSource}\`)`,
          `**Memory:** \`${rssMb} MB / 512 MB\` RSS (\`${heapMb} MB\` heap) | **Uptime:** \`${formatDuration(
            process.uptime() * 1000
          )}\``,
        ];
        return await safeRespond(message, lines.join('\n'));
      }

      if (command === 'pause' || command === 'stop') {
        farmer.pause('Paused via Discord command');
        return await safeRespond(message, 'XP farming paused. Use `=resume` to start again.');
      }

      if (command === 'resume' || command === 'start') {
        const ok = farmer.resume();
        if (!ok) {
          return await safeRespond(
            message,
            `Cannot resume: target channel is not set. Use \`${config.prefix}channel <channel_id>\` first.`
          );
        }
        return await safeRespond(message, 'XP farming resumed.');
      }

      if (command === 'channel') {
        if (!args[0]) {
          return await safeRespond(
            message,
            farmer.channelId
              ? `Current XP channel: <#${farmer.channelId}> (\`${farmer.channelId}\`)`
              : `No channel set. Usage: \`${config.prefix}channel <channel_id>\``
          );
        }
        const updated = farmer.setChannel(args[0]);
        if (!updated) {
          return await safeRespond(message, 'Invalid Discord channel ID.');
        }
        return await safeRespond(message, `Target XP channel updated to <#${updated}> (\`${updated}\`).`);
      }

      if (command === 'reload') {
        const info = deck.reload();
        return await safeRespond(
          message,
          `Reloaded message deck: \`${info.count}\` unique messages from \`${info.source}\`.`
        );
      }

      if (command === 'gc') {
        const result = runMemoryCleanup('manual-command');
        return await safeRespond(
          message,
          `Memory cleanup complete: \`${result.beforeMb} MB\` -> \`${result.afterMb} MB\` RSS.`
        );
      }

      if (command === 'avatar') {
        const target = message.mentions?.users?.first() || message.author;
        const url = target.displayAvatarURL({ size: 1024, dynamic: true });
        return await safeRespond(message, `${target.tag}'s avatar: ${url}`);
      }

      if (command === 'servericon') {
        if (!message.guild) {
          return await safeRespond(message, 'This command can only be used inside a server.');
        }
        const iconUrl = message.guild.iconURL({ size: 1024, dynamic: true });
        if (!iconUrl) {
          return await safeRespond(message, 'This server does not have an icon.');
        }
        return await safeRespond(message, `${message.guild.name}'s icon: ${iconUrl}`);
      }
    } catch (err) {
      logger.warn(`Command "${command}" failed:`, err?.message || err);
    }
  };
}

module.exports = {
  createMessageHandler,
  formatDuration,
};
