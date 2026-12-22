'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_MESSAGES = [
  'Hope everyone is having a chill day so far.',
  'Taking a quick break to stretch and grab some water.',
  'Time really flies when you are focused on a project.',
  'Just checking in for a bit while listening to some music.',
  'Nothing beats a quiet evening with a good playlist.',
  'Trying to stay consistent with daily goals this week.',
  'Coffee or tea today? Hard to pick sometimes.',
  'Finally got around to organizing my workspace a bit.',
  'Good vibes in here today, hope everything is going smoothly.',
  'Slow and steady progress always wins in the long run.',
  'The weather has been pretty unpredictable lately.',
  'Reading through some docs and learning a few new tricks.',
  'Remember to stay hydrated and rest your eyes every hour.',
  'Late night coding hits different when everything works on the first run.',
  'Keeping things simple usually turns out to be the best design.',
  'Catching up on notifications before getting back to work.',
  'A clean setup makes focusing so much easier.',
  'Anyone else enjoy lo-fi beats while working or studying?',
  'Small improvements every day add up faster than expected.',
  'Just passing through and keeping the chat alive.',
  'Sometimes stepping away for five minutes solves the hardest bug.',
  'Hope your week is off to a productive start.',
  'Testing out a few ideas and seeing how they hold up.',
  'Always nice to have a calm corner to unwind after a busy day.',
  'Consistency matters way more than rushing everything at once.',
  'Checking a couple of notes before wrapping up this task.',
  'Feels great crossing items off the to-do list one by one.',
  'Quiet afternoons are underrated for getting deep work done.',
  'Taking things one step at a time today.',
  'Back at the desk with a fresh cup of water.',
  'Debugging teaches patience better than almost anything else.',
  'Pretty relaxing atmosphere today, no rush at all.',
  'Making sure everything stays running clean and steady.',
  'Learning something small every single day keeps things interesting.',
  'Good music and a smooth workflow make all the difference.',
  'Quick pause to recharge before diving into the next thing.',
  'Keeping momentum going bit by bit.',
  'Appreciate peaceful moments when the schedule is light.',
  'Sorting out bookmarks and cleaning up old tabs.',
  'Another step closer to today target.',
];

function randomIntInclusive(min, max) {
  if (max <= min) return min;
  return crypto.randomInt(min, max + 1);
}

function sanitizePool(list) {
  if (!Array.isArray(list)) return [];
  const unique = new Set();
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const text = item.trim();
    if (!text || text.length > 1800) continue;
    unique.add(text);
  }
  return Array.from(unique);
}

function loadMessagesPool(config = {}, messagesFilePath = path.join(process.cwd(), 'messages.txt')) {
  // 1. Environment variable MESSAGES (JSON array or pipe-separated "msg1|msg2")
  const envRaw = process.env.MESSAGES ? process.env.MESSAGES.trim() : '';
  if (envRaw) {
    try {
      if (envRaw.startsWith('[')) {
        const parsed = sanitizePool(JSON.parse(envRaw));
        if (parsed.length > 0) return { pool: parsed, source: 'env:MESSAGES(json)' };
      }
    } catch {
      // Fall through to pipe-separated parser
    }
    const split = sanitizePool(envRaw.split('|'));
    if (split.length > 0) return { pool: split, source: 'env:MESSAGES(pipe)' };
  }

  // 2. config.json Messages array
  if (Array.isArray(config.fileMessages)) {
    const fromJson = sanitizePool(config.fileMessages);
    if (fromJson.length > 0) return { pool: fromJson, source: 'config.json' };
  }

  // 3. messages.txt (one message per line, ignores empty lines and # comments)
  if (fs.existsSync(messagesFilePath)) {
    try {
      const lines = fs
        .readFileSync(messagesFilePath, 'utf8')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#'));
      const fromTxt = sanitizePool(lines);
      if (fromTxt.length > 0) return { pool: fromTxt, source: 'messages.txt' };
    } catch {
      // Fall through to built-in default pool
    }
  }

  return { pool: [...DEFAULT_MESSAGES], source: 'builtin-defaults' };
}

class MessageDeck {
  constructor(config, messagesFilePath) {
    this.config = config;
    this.messagesFilePath = messagesFilePath;
    this.pool = [];
    this.source = 'builtin-defaults';
    this.deck = [];
    this.lastPicked = null;
    this.reload();
  }

  reload() {
    const loaded = loadMessagesPool(this.config, this.messagesFilePath);
    this.pool = loaded.pool;
    this.source = loaded.source;
    this._reshuffle();
    return { count: this.pool.length, source: this.source };
  }

  _reshuffle() {
    const copy = [...this.pool];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = randomIntInclusive(0, i);
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    // Prevent immediate back-to-back duplicate across deck boundary
    if (copy.length > 1 && copy[copy.length - 1] === this.lastPicked) {
      const swapIdx = randomIntInclusive(0, copy.length - 2);
      [copy[copy.length - 1], copy[swapIdx]] = [copy[swapIdx], copy[copy.length - 1]];
    }
    this.deck = copy;
  }

  next() {
    if (this.deck.length === 0) {
      this._reshuffle();
    }
    const picked = this.deck.pop();
    this.lastPicked = picked;
    return picked;
  }

  get size() {
    return this.pool.length;
  }
}

module.exports = {
  MessageDeck,
  DEFAULT_MESSAGES,
  randomIntInclusive,
};
