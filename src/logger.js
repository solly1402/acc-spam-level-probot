'use strict';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const secrets = new Set();

let currentLevel = LEVELS[(process.env.LOG_LEVEL || 'info').toLowerCase()] || LEVELS.info;

function setLogLevel(level) {
  const normalized = String(level || 'info').toLowerCase();
  if (LEVELS[normalized]) currentLevel = LEVELS[normalized];
}

function registerSecret(secret) {
  if (typeof secret === 'string' && secret.trim().length >= 8) {
    secrets.add(secret.trim());
  }
}

function redact(input) {
  if (input === null || input === undefined) return String(input);
  let text =
    input instanceof Error
      ? input.stack || `${input.name}: ${input.message}`
      : typeof input === 'object'
        ? safeJson(input)
        : String(input);

  for (const secret of secrets) {
    if (text.includes(secret)) {
      text = text.split(secret).join('[REDACTED]');
    }
  }
  return text;
}

function safeJson(obj) {
  try {
    return JSON.stringify(obj);
  } catch {
    return '[Unserializable Object]';
  }
}

function formatArgs(args) {
  return args.map(redact).join(' ');
}

function write(levelName, method, args) {
  if (LEVELS[levelName] < currentLevel) return;
  const ts = new Date().toISOString();
  console[method](`[${ts}] [${levelName.toUpperCase()}] ${formatArgs(args)}`);
}

module.exports = {
  setLogLevel,
  registerSecret,
  redact,
  debug: (...args) => write('debug', 'log', args),
  info: (...args) => write('info', 'log', args),
  warn: (...args) => write('warn', 'warn', args),
  error: (...args) => write('error', 'error', args),
};
