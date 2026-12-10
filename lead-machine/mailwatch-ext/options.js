/* global chrome */

const $ = (id) => document.getElementById(id);

const FOLDERS = [
  ['inbox', 'Inbox'],
  ['junk', 'Junk'],
  ['other', 'Other'],
  ['archive', 'Archive'],
  ['trash', 'Deleted'],
];

let state = null;
let editingRuleId = null;
let flashTimer = null;

async function message(type, payload = {}) {
  const response = await chrome.runtime.sendMessage({ type, ...payload });
  if (!response || response.ok === false) {
    throw new Error(response?.error || 'Request failed');
  }
  return response;
}

function flash(text) {
  $('saveState').textContent = text;
  if (flashTimer) clearTimeout(flashTimer);
  flashTimer = setTimeout(() => {
    $('saveState').textContent = '';
  }, 2500);
}

function timeAgo(ts) {
  if (!ts) return 'never';
  const seconds = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function escapeHtml(value) {
  return String(value == null ? '' : value).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

const isTyping = () => {
  const el = document.activeElement;
  return el && ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName);
};

function render() {
  if (!state) return;
  const { settings, accounts, rules, license, heartbeats, alerts, pending } = state;

  $('enabledToggle').checked = Boolean(settings.enabled);

  const badge = $('licenseBadge');
  badge.className = 'badge ' + (license.valid ? 'ok' : license.status === 'unchecked' ? 'neutral' : 'bad');
  badge.textContent = license.valid
    ? `${license.name || 'Licensed'} · ${license.tier || 'Enterprise'}`
    : license.status === 'missing'
      ? 'No licence'
      : license.status === 'not-entitled'
        ? 'Not enabled'
        : license.status === 'expired'
          ? 'Expired'
          : license.status === 'unchecked'
            ? 'Licence …'
            : 'Licence invalid';

  $('licenseState').textContent = license.valid
    ? `Active${license.expires ? ` · expires ${license.expires}` : ''}`
    : license.reason || license.status || 'Not checked';
  $('licenseNote').textContent = license.valid
    ? `Enabled for ${license.name || 'this key'}${license.offline ? ' (offline cache)' : ''}.`
    : license.reason || 'Enter an Enterprise key with the mailwatch feature.';

  if (!isTyping()) {
    $('licenseKey').value = settings.licenseKey || '';
    $('telegramToken').value = settings.telegram?.token || '';
    $('telegramChat').value = settings.telegram?.chatId || '';
    $('telegramBase').value = settings.telegram?.apiBase || '';
    $('ingestUrl').value = settings.ingestUrl || '';
    $('deadmanMinutes').value = settings.deadmanMinutes || 5;
    $('openWindows').checked = settings.openWindows !== false;
  }

  $('telegramState').textContent = settings.telegram?.token && settings.telegram?.chatId ? 'Configured' : 'Not configured';
  $('telegramNote').textContent = settings.lastError ? `Last error: ${settings.lastError}` : '';

  renderAccounts(accounts, heartbeats);
  renderRules(rules, accounts);
  renderAlerts(alerts);
  renderHealth(accounts, heartbeats, pending);
}

function renderAccounts(accounts, heartbeats) {
  const list = $('accountList');
  list.innerHTML = '';
  if (!accounts.length) {
    list.innerHTML = '<li class="empty">No accounts yet. Add the Outlook address you want to monitor.</li>';
    return;
  }
  for (const account of accounts) {
    const beat = heartbeats[account.email];
    const hidden = beat?.visibility === 'hidden';
    const li = document.createElement('li');
    li.innerHTML = `
      <div class="grow">
        <div class="title">${escapeHtml(account.email)}</div>
        <div class="sub">${beat ? `${hidden ? 'window hidden · ' : ''}${beat.folder || 'inbox'} · ${timeAgo(beat.ts)}` : 'waiting for Outlook…'}</div>
      </div>
      <div class="mini">
        <button class="btn ghost small" data-action="reopen" data-email="${escapeHtml(account.email)}">Reopen</button>
        <button class="btn danger small" data-action="remove" data-email="${escapeHtml(account.email)}">Remove</button>
      </div>`;
    list.appendChild(li);
  }
}

function renderRules(rules, accounts) {
  const list = $('ruleList');
  list.innerHTML = '';
  if (!rules.length) {
    list.innerHTML = '<li class="empty">No rules. Add one below.</li>';
  }
  for (const rule of rules) {
    const keywords = (rule.keywords || []).join(', ');
    const li = document.createElement('li');
    li.innerHTML = `
      <div class="grow">
        <div class="title">${escapeHtml(rule.name || 'Untitled')}${rule.enabled === false ? ' · paused' : ''}</div>
        <div class="sub">${escapeHtml(keywords)}</div>
      </div>
      <div class="mini">
        <button class="btn ghost small" data-action="edit" data-id="${escapeHtml(rule.id)}">Edit</button>
        <button class="btn ghost small" data-action="toggle" data-id="${escapeHtml(rule.id)}">${rule.enabled === false ? 'Enable' : 'Pause'}</button>
        <button class="btn danger small" data-action="delete" data-id="${escapeHtml(rule.id)}">Delete</button>
      </div>`;
    list.appendChild(li);
  }

  const folderBox = $('ruleFolders');
  if (!folderBox.dataset.built) {
    folderBox.innerHTML = FOLDERS.map(
      ([value, label]) => `<label><input type="checkbox" value="${value}" checked> ${label}</label>`
    ).join('');
    folderBox.dataset.built = '1';
  }

  const accountBox = $('ruleAccounts');
  accountBox.innerHTML = accounts.length
    ? accounts
        .map((a) => `<label><input type="checkbox" value="${escapeHtml(a.email)}"> ${escapeHtml(a.email)}</label>`)
        .join('')
    : '<span class="hint">Add an account first.</span>';
}

function renderAlerts(alerts) {
  const list = $('alertList');
  list.innerHTML = '';
  if (!alerts.length) {
    list.innerHTML = '<li class="empty">No alerts yet.</li>';
    return;
  }
  for (const alert of alerts.slice(0, 20)) {
    const li = document.createElement('li');
    li.innerHTML = `
      <span class="when">${new Date(alert.at).toLocaleTimeString()}</span>
      <div class="grow">
        <div class="title">${escapeHtml(alert.subject || '(no subject)')}</div>
        <div class="sub">${escapeHtml(alert.sender || '')} · ${escapeHtml(alert.account)} · ${escapeHtml(alert.rule)}</div>
      </div>
      <span class="pill ${alert.status}">${alert.status}</span>`;
    list.appendChild(li);
  }
}

function renderHealth(accounts, heartbeats, pending) {
  const list = $('healthList');
  list.innerHTML = '';
  if (!accounts.length) {
    list.innerHTML = '<li class="empty">Nothing monitored yet.</li>';
  }
  for (const account of accounts) {
    const beat = heartbeats[account.email];
    const age = beat ? Date.now() - beat.ts : null;
    const degraded = age == null || age > 5 * 60 * 1000 || beat.visibility === 'hidden';
    list.innerHTML += `
      <li>
        <span class="pill ${degraded ? 'failed' : 'sent'}">${degraded ? 'check' : 'ok'}</span>
        <div class="grow">
          <div class="title">${escapeHtml(account.email)}</div>
          <div class="sub">${beat ? `${beat.folder || 'inbox'} · ${beat.visibility} · ${timeAgo(beat.ts)}` : 'no heartbeat yet'}</div>
        </div>
      </li>`;
  }
  $('pendingCount').textContent = pending ? `${pending} queued message${pending === 1 ? '' : 's'}` : '';
  $('healthState').textContent = accounts.length ? `${accounts.length} account${accounts.length === 1 ? '' : 's'}` : '';
}

function resetRuleForm() {
  editingRuleId = null;
  $('ruleId').value = '';
  $('ruleName').value = '';
  $('ruleMode').value = 'any';
  $('ruleKeywords').value = '';
  $('ruleCooldown').value = '60';
  $('ruleSave').textContent = 'Save rule';
  document.querySelectorAll('#ruleFolders input').forEach((el) => {
    el.checked = ['inbox', 'junk', 'other'].includes(el.value);
  });
  document.querySelectorAll('#ruleAccounts input').forEach((el) => {
    el.checked = false;
  });
}

function editRule(id) {
  const rule = state.rules.find((r) => r.id === id);
  if (!rule) return;
  editingRuleId = id;
  $('ruleId').value = id;
  $('ruleName').value = rule.name || '';
  $('ruleMode').value = rule.mode || 'any';
  $('ruleKeywords').value = (rule.keywords || []).join('\n');
  $('ruleCooldown').value = rule.cooldownSec ?? 60;
  $('ruleSave').textContent = 'Update rule';
  document.querySelectorAll('#ruleFolders input').forEach((el) => {
    el.checked = (rule.folders || []).includes(el.value);
  });
  document.querySelectorAll('#ruleAccounts input').forEach((el) => {
    el.checked = (rule.accounts || []).includes(el.value);
  });
  $('ruleForm').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

async function saveRules(rules) {
  await message('MW_SAVE_RULES', { rules });
  state.rules = rules;
  render();
}

/* ------------------------------------------------------------------ */
/* Events                                                              */
/* ------------------------------------------------------------------ */

$('enabledToggle').addEventListener('change', async (event) => {
  await message('MW_SET_ENABLED', { enabled: event.target.checked });
  state.settings.enabled = event.target.checked;
  flash(event.target.checked ? 'Monitoring enabled' : 'Monitoring paused');
});

$('licenseSave').addEventListener('click', async () => {
  const key = $('licenseKey').value.trim();
  try {
    await message('MW_SAVE_SETTINGS', { settings: { licenseKey: key } });
    const { license } = await message('MW_CHECK_LICENSE', { key });
    state.settings.licenseKey = key.toUpperCase();
    state.license = license;
    render();
    flash(license.valid ? 'Licence activated' : 'Licence rejected');
  } catch (err) {
    $('licenseNote').textContent = err.message;
  }
});

$('accountAdd').addEventListener('click', async () => {
  const email = $('accountEmail').value.trim();
  try {
    const result = await message('MW_ADD_ACCOUNT', { email });
    state.accounts = result.accounts;
    $('accountEmail').value = '';
    render();
    flash('Outlook window opened');
  } catch (err) {
    flash(err.message);
  }
});

$('accountList').addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-action]');
  if (!button) return;
  const email = button.dataset.email;
  try {
    if (button.dataset.action === 'remove') {
      const result = await message('MW_REMOVE_ACCOUNT', { email });
      state.accounts = result.accounts;
    } else if (button.dataset.action === 'reopen') {
      const result = await message('MW_REOPEN_ACCOUNT', { email });
      state.accounts = result.accounts;
    }
    render();
  } catch (err) {
    flash(err.message);
  }
});

$('telegramDetect').addEventListener('click', async () => {
  const token = $('telegramToken').value.trim();
  if (!token) {
    flash('Paste your bot token first.');
    return;
  }
  if (!/^[0-9]{6,}:[A-Za-z0-9_-]{20,}$/.test(token)) {
    flash('That does not look like a bot token. Copy it again from @BotFather.');
    return;
  }

  const btn = $('telegramDetect');
  btn.disabled = true;
  btn.textContent = 'Checking…';

  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/getUpdates?timeout=0`);
    const data = await res.json();
    if (!data.ok) throw new Error(data.description || 'Telegram rejected the token.');

    const updates = Array.isArray(data.result) ? data.result : [];
    let found = null;
    for (let i = updates.length - 1; i >= 0 && !found; i--) {
      const chat = updates[i].message?.chat || updates[i].edited_message?.chat;
      if (chat && chat.id) found = chat;
    }

    if (!found) {
      throw new Error('No message found yet. Open your bot in Telegram, press Start, send "hi", then try again.');
    }

    $('telegramChat').value = String(found.id);
    const name = found.first_name || found.username || 'your account';
    flash(`Found ${name} (ID ${found.id}). Now click Send test.`);
  } catch (err) {
    flash(`Detect failed: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Detect my user ID';
  }
});

$('telegramSave').addEventListener('click', async () => {
  try {
    await message('MW_SAVE_SETTINGS', {
      settings: {
        telegram: {
          token: $('telegramToken').value.trim(),
          chatId: $('telegramChat').value.trim(),
          apiBase: $('telegramBase').value.trim() || 'https://api.telegram.org',
        },
        ingestUrl: $('ingestUrl').value.trim(),
      },
    });
    await load();
    flash('Telegram saved');
  } catch (err) {
    flash(err.message);
  }
});

$('telegramTest').addEventListener('click', async () => {
  try {
    await message('MW_SAVE_SETTINGS', {
      settings: {
        telegram: {
          token: $('telegramToken').value.trim(),
          chatId: $('telegramChat').value.trim(),
          apiBase: $('telegramBase').value.trim() || 'https://api.telegram.org',
        },
      },
    });
    await message('MW_TEST_TELEGRAM');
    flash('Test message sent');
  } catch (err) {
    flash(`Test failed: ${err.message}`);
  }
});

$('ruleList').addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-action]');
  if (!button) return;
  const id = button.dataset.id;
  const action = button.dataset.action;

  if (action === 'edit') return editRule(id);

  if (action === 'delete') {
    await saveRules(state.rules.filter((r) => r.id !== id));
    if (editingRuleId === id) resetRuleForm();
    flash('Rule deleted');
    return;
  }

  if (action === 'toggle') {
    const next = state.rules.map((r) => (r.id === id ? { ...r, enabled: r.enabled === false } : r));
    await saveRules(next);
    flash('Rule updated');
  }
});

$('ruleForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const keywords = $('ruleKeywords').value
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (!keywords.length) {
    flash('Add at least one keyword');
    return;
  }
  const folders = Array.from(document.querySelectorAll('#ruleFolders input:checked')).map((el) => el.value);
  const accounts = Array.from(document.querySelectorAll('#ruleAccounts input:checked')).map((el) => el.value);

  const rule = {
    id: editingRuleId || `rule_${Date.now().toString(36)}`,
    name: $('ruleName').value.trim() || keywords[0],
    keywords,
    mode: $('ruleMode').value,
    folders: folders.length ? folders : ['inbox', 'junk', 'other'],
    accounts,
    excludeSenders: [],
    cooldownSec: Math.max(0, Number($('ruleCooldown').value) || 0),
    enabled: true,
  };

  const next = editingRuleId ? state.rules.map((r) => (r.id === editingRuleId ? { ...r, ...rule } : r)) : [...state.rules, rule];
  await saveRules(next);
  resetRuleForm();
  flash('Rule saved');
});

$('ruleReset').addEventListener('click', resetRuleForm);

$('alertsClear').addEventListener('click', async () => {
  await message('MW_CLEAR_ALERTS');
  state.alerts = [];
  render();
  flash('Activity cleared');
});

$('healthSave').addEventListener('click', async () => {
  try {
    await message('MW_SAVE_SETTINGS', {
      settings: {
        deadmanMinutes: Math.max(1, Number($('deadmanMinutes').value) || 5),
        openWindows: $('openWindows').checked,
      },
    });
    await load();
    flash('Health settings saved');
  } catch (err) {
    flash(err.message);
  }
});

/* ------------------------------------------------------------------ */
/* Boot                                                                */
/* ------------------------------------------------------------------ */

async function load() {
  const response = await message('MW_GET_STATE');
  state = response;
  render();
}

load().catch((err) => {
  $('saveState').textContent = err.message;
});

setInterval(() => {
  if (document.hidden || isTyping()) return;
  load().catch(() => {});
}, 15000);
