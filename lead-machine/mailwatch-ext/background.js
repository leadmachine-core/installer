/**
 * Lead Machine Mail Alerts — service worker.
 *
 * Owns rules, dedupe, licensing, Telegram delivery and the monitored
 * Outlook windows. The content script is a dumb sensor; this is the brain.
 */

const ALARM = 'mw-tick';
const VAULT_BASE = 'https://raw.githubusercontent.com/leadmachine-core/licenses/main';
const MASTER_KEYS = new Set(['LM-MASTER-DEV-OVERRIDE', 'LM-ADMIN-RESCUE-2026']);
const SEEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ALERTS = 100;

const DEFAULTS = {
  settings: {
    enabled: true,
    telegram: { token: '', chatId: '', apiBase: 'https://api.telegram.org' },
    licenseKey: '',
    ingestUrl: 'http://localhost:3333/api/mailwatch/ingest',
    deadmanMinutes: 5,
    openWindows: true,
  },
  accounts: [],
  rules: [
    {
      id: 'rule_default',
      name: 'Default keywords',
      keywords: ['invoice payment', 'funding received'],
      mode: 'any',
      folders: ['inbox', 'junk', 'other'],
      accounts: [],
      excludeSenders: [],
      cooldownSec: 60,
      enabled: true,
    },
  ],
};

const store = {
  async get(key, fallback) {
    const obj = await chrome.storage.local.get(key);
    return obj[key] === undefined ? fallback : obj[key];
  },
  async set(key, value) {
    await chrome.storage.local.set({ [key]: value });
  },
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();

function escapeHtml(value) {
  return String(value == null ? '' : value).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

async function getSettings() {
  const saved = await store.get('settings', {});
  return {
    ...DEFAULTS.settings,
    ...saved,
    telegram: { ...DEFAULTS.settings.telegram, ...(saved.telegram || {}) },
  };
}

async function getAccounts() {
  return store.get('accounts', []);
}

async function getRules() {
  return store.get('rules', DEFAULTS.rules);
}

async function getLicense() {
  return store.get('license', { status: 'unchecked', valid: false });
}

/* ------------------------------------------------------------------ */
/* Licensing                                                           */
/* ------------------------------------------------------------------ */

async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(text.trim().toUpperCase());
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function checkLicense(key, { force = false } = {}) {
  const clean = (key || '').trim().toUpperCase();
  if (!clean) return { key: '', valid: false, status: 'missing', reason: 'No license key configured.' };

  if (MASTER_KEYS.has(clean)) {
    return { key: clean, valid: true, status: 'active', tier: 'Master', name: 'Master', features: ['mailwatch'], expires: null, checkedAt: Date.now() };
  }

  const cached = await getLicense();
  if (!force && cached.key === clean && Date.now() - (cached.checkedAt || 0) < 24 * 60 * 60 * 1000) {
    return cached;
  }

  try {
    const hash = await sha256Hex(clean);
    const res = await fetch(`${VAULT_BASE}/${hash}.json?nocache=${Date.now()}`, { cache: 'no-store' });
    if (res.status === 404) {
      const result = { key: clean, valid: false, status: 'invalid', reason: 'Key not found in the license registry.', checkedAt: Date.now() };
      await store.set('license', result);
      return result;
    }
    if (!res.ok) throw new Error(`Registry returned HTTP ${res.status}`);

    const payload = await res.json();
    const today = new Date().toISOString().slice(0, 10);
    const expired = Boolean(payload.expires) && payload.expires < today;
    const inactive = payload.active === false;
    const features = Array.isArray(payload.features) ? payload.features : [];
    const entitled = features.includes('mailwatch') || payload.tier === 'Master';
    const valid = !inactive && !expired && entitled;

    const result = {
      key: clean,
      valid,
      status: inactive ? 'revoked' : expired ? 'expired' : !entitled ? 'not-entitled' : 'active',
      reason: inactive
        ? payload.reason || 'License revoked.'
        : expired
          ? `License expired on ${payload.expires}.`
          : !entitled
            ? 'This key is not enabled for Mail Alerts.'
            : null,
      tier: payload.tier || null,
      name: payload.name || null,
      expires: payload.expires || null,
      features,
      checkedAt: Date.now(),
    };
    await store.set('license', result);
    return result;
  } catch (err) {
    if (cached.key === clean && Date.now() - (cached.checkedAt || 0) < 7 * 24 * 60 * 60 * 1000) {
      return { ...cached, offline: true };
    }
    return { key: clean, valid: false, status: 'unreachable', reason: err.message, checkedAt: Date.now() };
  }
}

async function requireLicense() {
  const settings = await getSettings();
  const license = await getLicense();
  if (license.key === (settings.licenseKey || '').toUpperCase() && license.status !== 'unchecked') {
    if (license.valid) return license;
    if (Date.now() - (license.checkedAt || 0) < 24 * 60 * 60 * 1000) return license;
  }
  return checkLicense(settings.licenseKey, { force: true });
}

/* ------------------------------------------------------------------ */
/* Rules and delivery                                                  */
/* ------------------------------------------------------------------ */

function ruleMatches(rule, row, account, folder) {
  if (!rule || rule.enabled === false) return false;
  if (Array.isArray(rule.folders) && rule.folders.length && !rule.folders.includes(folder)) return false;
  if (Array.isArray(rule.accounts) && rule.accounts.length && !rule.accounts.includes(account)) return false;

  const sender = norm(row.sender);
  for (const excluded of rule.excludeSenders || []) {
    if (excluded && sender.includes(norm(excluded))) return false;
  }

  const haystack = norm([row.sender, row.subject, row.preview, row.label].join(' '));
  const keywords = (rule.keywords || []).map(norm).filter(Boolean);
  if (!keywords.length) return false;

  return rule.mode === 'all' ? keywords.every((k) => haystack.includes(k)) : keywords.some((k) => haystack.includes(k));
}

function formatAlert({ rule, account, folder, row }) {
  const folderLabel = { inbox: 'Inbox', junk: 'Junk', other: 'Other', archive: 'Archive', trash: 'Deleted', sent: 'Sent', drafts: 'Drafts' }[folder] || folder;
  const lines = [
    '🔔 <b>Lead Machine alert</b>',
    `<b>Rule:</b> ${escapeHtml(rule.name || 'Keyword')}`,
    `<b>From:</b> ${escapeHtml(row.sender || 'Unknown sender')}`,
    `<b>Subject:</b> ${escapeHtml(row.subject || '(no subject)')}`,
    row.time ? `<b>Time:</b> ${escapeHtml(row.time)}` : '',
    `<b>Folder:</b> ${escapeHtml(folderLabel)}`,
    `<b>Account:</b> ${escapeHtml(account || 'unknown')}`,
    row.preview ? `\n${escapeHtml(row.preview.slice(0, 300))}` : '',
  ];
  return lines.filter(Boolean).join('\n');
}

async function sendTelegram(text) {
  const settings = await getSettings();
  const { token, chatId, apiBase } = settings.telegram || {};
  if (!token || !chatId) throw new Error('Telegram bot token and chat id are required.');

  const base = String(apiBase || 'https://api.telegram.org').replace(/\/+$/, '');
  const url = `${base}/bot${encodeURIComponent(token)}/sendMessage`;
  const body = JSON.stringify({
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
  });

  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
      if (res.ok) return { ok: true };
      if (res.status === 429) {
        const payload = await res.json().catch(() => ({}));
        await sleep(Math.min(10, payload?.parameters?.retry_after || 2) * 1000);
        continue;
      }
      const detail = await res.text().catch(() => '');
      lastError = new Error(`Telegram HTTP ${res.status}: ${detail.slice(0, 200)}`);
      if (res.status < 500) break;
    } catch (err) {
      lastError = err;
    }
    await sleep(800 * (attempt + 1));
  }
  throw lastError || new Error('Telegram send failed.');
}

async function ingest(event) {
  const settings = await getSettings();
  if (!settings.ingestUrl) return;
  try {
    await fetch(settings.ingestUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(event),
      signal: AbortSignal.timeout(4000),
    });
  } catch (_) {
    /* Lead Machine not running; Telegram already fired. */
  }
}

async function handleRows(account, folder, rows, tabId) {
  const settings = await getSettings();
  const rules = await getRules();
  const seen = await store.get('seen', {});
  const cooldowns = await store.get('cooldowns', {});
  const accountKey = account || `tab:${tabId}`;
  const now = Date.now();

  let license = await getLicense();
  if (settings.enabled && (!license.checkedAt || license.key !== (settings.licenseKey || '').toUpperCase())) {
    license = await requireLicense();
  }

  const outbox = [];

  for (const row of rows) {
    const seenKey = `${accountKey}|${row.id}`;
    if (seen[seenKey]) continue;
    seen[seenKey] = now;

    if (!settings.enabled || !license.valid) continue;
    if (row.unread === false) continue;

    for (const rule of rules) {
      if (!ruleMatches(rule, row, accountKey, folder)) continue;

      const cooldownKey = `${rule.id}|${accountKey}`;
      const cooldownMs = Math.max(0, Number(rule.cooldownSec) || 0) * 1000;
      if (cooldownMs && now - (cooldowns[cooldownKey] || 0) < cooldownMs) continue;
      cooldowns[cooldownKey] = now;

      outbox.push({ rule, account: accountKey, folder, row, at: new Date(now).toISOString() });
    }
  }

  // Prune seen entries.
  for (const [key, ts] of Object.entries(seen)) {
    if (now - ts > SEEN_TTL_MS) delete seen[key];
  }
  await store.set('seen', seen);
  await store.set('cooldowns', cooldowns);

  if (!outbox.length) return;

  const history = await store.get('alerts', []);
  const pending = await store.get('pendingAlerts', []);

  for (const item of outbox) {
    const text = formatAlert(item);
    try {
      await sendTelegram(text);
      history.unshift({
        at: item.at,
        rule: item.rule.name,
        account: item.account,
        folder: item.folder,
        sender: item.row.sender,
        subject: item.row.subject,
        status: 'sent',
      });
    } catch (err) {
      history.unshift({
        at: item.at,
        rule: item.rule.name,
        account: item.account,
        folder: item.folder,
        sender: item.row.sender,
        subject: item.row.subject,
        status: 'failed',
        error: err.message,
      });
      pending.push({ text, at: item.at, attempts: 0 });
      await store.set('settings', { ...settings, lastError: err.message });
    }

    ingest({
      account: item.account,
      folder: item.folder,
      rule: item.rule.name,
      sender: item.row.sender,
      subject: item.row.subject,
      preview: item.row.preview,
      time: item.row.time,
      at: item.at,
      source: 'mailwatch-extension',
    });
  }

  await store.set('alerts', history.slice(0, MAX_ALERTS));
  await store.set('pendingAlerts', pending.slice(-20));
}

/* ------------------------------------------------------------------ */
/* Windows                                                             */
/* ------------------------------------------------------------------ */

function outlookUrl(email) {
  return `https://outlook.live.com/mail/?login_hint=${encodeURIComponent(email)}`;
}

async function openAccountWindow(email) {
  const win = await chrome.windows.create({
    url: outlookUrl(email),
    focused: false,
    state: 'normal',
    type: 'normal',
  });
  const tabs = await chrome.tabs.query({ windowId: win.id });
  return { windowId: win.id, tabId: tabs[0]?.id || null };
}

async function ensureAccountWindows() {
  const settings = await getSettings();
  if (!settings.openWindows) return;
  const accounts = await getAccounts();
  let changed = false;

  for (const account of accounts) {
    if (!account.enabled) continue;
    let alive = false;
    if (account.windowId) {
      try {
        await chrome.windows.get(account.windowId);
        alive = true;
      } catch (_) {
        alive = false;
      }
    }
    if (!alive) {
      try {
        const opened = await openAccountWindow(account.email);
        account.windowId = opened.windowId;
        account.tabId = opened.tabId;
        changed = true;
      } catch (_) {
        /* user closed everything; retry next tick */
      }
    }
  }
  if (changed) await store.set('accounts', accounts);
}

/* ------------------------------------------------------------------ */
/* Tick: health, retries, pruning                                      */
/* ------------------------------------------------------------------ */

async function tick() {
  const settings = await getSettings();
  const accounts = await getAccounts();
  const heartbeats = await store.get('heartbeats', {});
  const monitor = await store.get('monitor', {});
  const now = Date.now();
  const deadmanMs = Math.max(1, Number(settings.deadmanMinutes) || 5) * 60 * 1000;

  // Retry queued Telegram messages.
  const pending = await store.get('pendingAlerts', []);
  if (pending.length) {
    const remaining = [];
    for (const item of pending) {
      try {
        await sendTelegram(item.text);
      } catch (_) {
        if (item.attempts < 5) remaining.push({ ...item, attempts: item.attempts + 1 });
      }
    }
    await store.set('pendingAlerts', remaining);
  }

  if (settings.enabled) {
    for (const account of accounts) {
      if (!account.enabled) continue;
      const beat = heartbeats[account.email];
      const key = `deadman:${account.email}`;
      const lastWarn = monitor[key] || 0;

      if (beat && now - beat.ts > deadmanMs && now - lastWarn > 60 * 60 * 1000) {
        monitor[key] = now;
        try {
          await sendTelegram(
            `⚠️ <b>Monitoring paused</b>\n\nNo signal from <b>${escapeHtml(account.email)}</b> for over ${Math.round(deadmanMs / 60000)} minutes.\nOpen the Outlook window or check that the tab is not asleep.`
          );
        } catch (_) {}
      }

      const hiddenKey = `hidden:${account.email}`;
      if (beat && beat.visibility === 'hidden') {
        if (!monitor[hiddenKey]) monitor[hiddenKey] = now;
        if (now - monitor[hiddenKey] > 2 * 60 * 1000 && now - lastWarn > 60 * 60 * 1000) {
          monitor[key] = now;
          try {
            await sendTelegram(
              `⚠️ <b>Window hidden</b>\n\n<b>${escapeHtml(account.email)}</b> is minimised or covered by another window, so Outlook stops rendering new mail.\nRestore that Outlook window to resume monitoring.`
            );
          } catch (_) {}
        }
      } else {
        delete monitor[hiddenKey];
      }
    }
  }

  await store.set('monitor', monitor);

  if (settings.enabled) {
    try {
      await ensureAccountWindows();
    } catch (_) {}
  }

  // Refresh licence daily.
  const license = await getLicense();
  if (settings.licenseKey && now - (license.checkedAt || 0) > 24 * 60 * 60 * 1000) {
    await checkLicense(settings.licenseKey, { force: true });
  }
}

/* ------------------------------------------------------------------ */
/* Messaging                                                           */
/* ------------------------------------------------------------------ */

async function handleMessage(message, sender) {
  switch (message?.type) {
    case 'MW_HELLO': {
      const heartbeats = await store.get('heartbeats', {});
      const key = message.account || `tab:${sender.tab?.id}`;
      heartbeats[key] = {
        ts: Date.now(),
        visibility: message.visibility,
        folder: message.folder,
        baseline: message.baseline || 0,
      };
      await store.set('heartbeats', heartbeats);
      return { ok: true };
    }

    case 'MW_HEARTBEAT': {
      const heartbeats = await store.get('heartbeats', {});
      const key = message.account || `tab:${sender.tab?.id}`;
      heartbeats[key] = {
        ts: Date.now(),
        visibility: message.visibility,
        folder: message.folder,
        url: message.url,
      };
      await store.set('heartbeats', heartbeats);
      return { ok: true };
    }

    case 'MW_ROWS':
      await handleRows(message.account, message.folder, message.rows || [], sender.tab?.id);
      return { ok: true };

    case 'MW_GET_STATE': {
      const [settings, accounts, rules, license, heartbeats, alerts, pending] = await Promise.all([
        getSettings(),
        getAccounts(),
        getRules(),
        getLicense(),
        store.get('heartbeats', {}),
        store.get('alerts', []),
        store.get('pendingAlerts', []),
      ]);
      return { ok: true, settings, accounts, rules, license, heartbeats, alerts, pending: pending.length };
    }

    case 'MW_SAVE_SETTINGS': {
      const current = await getSettings();
      const next = {
        ...current,
        ...message.settings,
        telegram: { ...current.telegram, ...(message.settings?.telegram || {}) },
      };
      if (message.settings?.licenseKey !== undefined) {
        next.licenseKey = String(message.settings.licenseKey || '').trim().toUpperCase();
      }
      await store.set('settings', next);
      return { ok: true, settings: next };
    }

    case 'MW_SET_ENABLED': {
      const settings = await getSettings();
      await store.set('settings', { ...settings, enabled: Boolean(message.enabled) });
      return { ok: true };
    }

    case 'MW_SAVE_RULES': {
      await store.set('rules', Array.isArray(message.rules) ? message.rules : []);
      return { ok: true };
    }

    case 'MW_ADD_ACCOUNT': {
      const email = String(message.email || '').trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return { ok: false, error: 'Enter a valid email address.' };
      const accounts = await getAccounts();
      if (accounts.some((a) => a.email === email)) return { ok: false, error: 'That account is already added.' };
      const record = { email, enabled: true, addedAt: new Date().toISOString(), windowId: null, tabId: null };
      if (message.open !== false) {
        try {
          const opened = await openAccountWindow(email);
          record.windowId = opened.windowId;
          record.tabId = opened.tabId;
        } catch (err) {
          return { ok: false, error: `Could not open the Outlook window: ${err.message}` };
        }
      }
      accounts.push(record);
      await store.set('accounts', accounts);
      return { ok: true, accounts };
    }

    case 'MW_REMOVE_ACCOUNT': {
      const email = String(message.email || '').toLowerCase();
      const accounts = await getAccounts();
      const target = accounts.find((a) => a.email === email);
      if (target?.windowId) {
        try {
          await chrome.windows.remove(target.windowId);
        } catch (_) {}
      }
      const next = accounts.filter((a) => a.email !== email);
      await store.set('accounts', next);
      return { ok: true, accounts: next };
    }

    case 'MW_REOPEN_ACCOUNT': {
      const email = String(message.email || '').toLowerCase();
      const accounts = await getAccounts();
      const account = accounts.find((a) => a.email === email);
      if (!account) return { ok: false, error: 'Account not found.' };
      const opened = await openAccountWindow(email);
      account.windowId = opened.windowId;
      account.tabId = opened.tabId;
      account.enabled = true;
      await store.set('accounts', accounts);
      return { ok: true, accounts };
    }

    case 'MW_TEST_TELEGRAM': {
      await sendTelegram('✅ <b>Lead Machine Mail Alerts</b>\n\nTest message received. Monitoring is wired up.');
      return { ok: true };
    }

    case 'MW_CHECK_LICENSE': {
      const settings = await getSettings();
      const license = await checkLicense(message.key || settings.licenseKey, { force: true });
      return { ok: true, license };
    }

    case 'MW_CLEAR_ALERTS': {
      await store.set('alerts', []);
      return { ok: true };
    }

    default:
      return { ok: false, error: `Unknown message: ${message?.type}` };
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message, sender)
    .then(sendResponse)
    .catch((err) => sendResponse({ ok: false, error: err.message }));
  return true;
});

chrome.action.onClicked.addListener(() => {
  chrome.runtime.openOptionsPage();
});

/* ------------------------------------------------------------------ */
/* Lifecycle                                                           */
/* ------------------------------------------------------------------ */

async function bootstrap() {
  const settings = await store.get('settings', null);
  if (!settings) await store.set('settings', DEFAULTS.settings);
  const accounts = await store.get('accounts', null);
  if (!accounts) await store.set('accounts', []);
  const rules = await store.get('rules', null);
  if (!rules) await store.set('rules', DEFAULTS.rules);

  await chrome.alarms.create(ALARM, { periodInMinutes: 1 });
}

chrome.runtime.onInstalled.addListener(async (details) => {
  await bootstrap();
  if (details.reason === 'install') {
    chrome.runtime.openOptionsPage();
  }
});

chrome.runtime.onStartup.addListener(async () => {
  await bootstrap();
  await ensureAccountWindows();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM) tick().catch(() => {});
});

chrome.windows.onRemoved.addListener(async (windowId) => {
  const accounts = await getAccounts();
  let changed = false;
  for (const account of accounts) {
    if (account.windowId === windowId) {
      account.windowId = null;
      account.tabId = null;
      changed = true;
    }
  }
  if (changed) await store.set('accounts', accounts);
});

bootstrap().catch(() => {});
