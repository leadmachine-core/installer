/**
 * Lead Machine Mail Alerts — Outlook Web observer.
 *
 * Reads only what OWA already renders: list rows and their visible text.
 * Never touches cookies, storage, or network. Sends row metadata to the
 * service worker, which owns rules, dedupe and Telegram delivery.
 */

(() => {
  if (window.__lmMailwatchLoaded) return;
  window.__lmMailwatchLoaded = true;

  const EMAIL_RE = /[a-z0-9._%+-]+@(outlook|hotmail|live|msn)\.[a-z.]+/i;
  const TIME_RE = /^(\d{1,2}:\d{2}(\s?[AP]M)?|\d{2}\/\d{2}\/\d{4}|(Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+\d{2}\/\d{2}\/\d{4}|Yesterday|Today)$/i;
  const RECENT_RE = /^\d{1,2}:\d{2}(\s?[AP]M)?$/i;

  let known = new Set();
  let baselineDone = false;
  let account = null;
  let folder = 'inbox';
  let debounceTimer = null;
  let lastHello = 0;

  const visible = () => document.visibilityState === 'visible';

  function send(message) {
    try {
      const p = chrome.runtime.sendMessage(message);
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (_) {
      /* extension reloaded */
    }
  }

  function detectAccount() {
    try {
      const hint = new URLSearchParams(location.search).get('login_hint');
      if (hint && EMAIL_RE.test(hint)) return hint.toLowerCase();
    } catch (_) {}

    const current = document.getElementById('mectrl_currentAccount_secondary');
    if (current && EMAIL_RE.test(current.textContent || '')) {
      return (current.textContent.match(EMAIL_RE) || [''])[0].toLowerCase();
    }

    const nav = document.querySelector('[aria-label="Navigation pane"]');
    if (nav) {
      const nodes = nav.querySelectorAll('span, div, a');
      for (const el of nodes) {
        if (el.children.length) continue;
        const text = (el.textContent || '').trim();
        if (text.length < 64 && EMAIL_RE.test(text)) {
          return (text.match(EMAIL_RE) || [''])[0].toLowerCase();
        }
      }
    }
    return null;
  }

  function mapFolder(text) {
    const t = (text || '').toLowerCase();
    if (t.includes('junk')) return 'junk';
    if (t.includes('deleted') || t.includes('trash')) return 'trash';
    if (t.includes('archive')) return 'archive';
    if (t.includes('sent')) return 'sent';
    if (t.includes('draft')) return 'drafts';
    if (t.includes('inbox')) return 'inbox';
    return 'other';
  }

  function detectFolder() {
    const scope = document.querySelector('[aria-label="Navigation pane"]') || document.body;
    const candidates = scope.querySelectorAll('[role="treeitem"], [aria-selected="true"], [aria-current="page"]');
    for (const el of candidates) {
      const selected =
        el.getAttribute('aria-selected') === 'true' ||
        el.getAttribute('aria-current') === 'page' ||
        /(^|\n)\s*selected\s*(\n|$)/i.test(el.innerText || '');
      if (!selected) continue;
      const firstLine = (el.innerText || '').trim().split('\n')[0];
      const mapped = mapFolder(firstLine);
      if (mapped !== 'other') return mapped;
    }
    return 'inbox';
  }

  function extract(row) {
    const label = row.getAttribute('aria-label') || '';
    let lines = (row.innerText || '')
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);

    // Leading avatar initials ("MT", "SK") are 1–3 chars.
    if (lines.length && lines[0].length <= 3) lines = lines.slice(1);

    const timeIndex = lines.findIndex((l) => TIME_RE.test(l));
    let sender = '';
    let subject = '';
    let time = '';
    let preview = '';

    if (timeIndex >= 2) {
      sender = lines[timeIndex - 2] || '';
      subject = lines[timeIndex - 1] || '';
      time = lines[timeIndex];
      preview = lines.slice(timeIndex + 1).join(' ');
    } else if (timeIndex === 1) {
      sender = lines[0] || '';
      time = lines[1];
      preview = lines.slice(2).join(' ');
    } else {
      sender = lines[0] || '';
      subject = lines[1] || '';
      preview = lines.slice(2).join(' ');
    }

    if (!subject) {
      // Fall back to the aria-label, which is "Unread <sender> <subject> ..."
      const stripped = label.replace(/^unread\s+/i, '').replace(/\s+no conversations selected$/i, '');
      subject = stripped.slice(0, 160);
    }

    return {
      id: row.id || `${sender}|${subject}|${time}`,
      convid: row.getAttribute('data-convid') || '',
      pos: parseInt(row.getAttribute('aria-posinset') || '0', 10),
      size: parseInt(row.getAttribute('aria-setsize') || '0', 10),
      unread: /^unread\b/i.test(label),
      sender: sender.slice(0, 160),
      subject: subject.slice(0, 240),
      time: time.slice(0, 40),
      preview: preview.slice(0, 400),
      label: label.slice(0, 600),
    };
  }

  function scan() {
    const list = document.querySelector('[role="listbox"][aria-label^="Message list"]');
    if (!list) return;

    const rows = Array.from(list.querySelectorAll('[role="option"]'));
    if (!baselineDone) {
      for (const row of rows) if (row.id) known.add(row.id);
      baselineDone = true;
      send({ type: 'MW_HELLO', account, folder, visibility: document.visibilityState, baseline: known.size });
      return;
    }

    const picked = [];
    for (const row of rows) {
      if (!row.id || known.has(row.id)) continue;

      const pos = parseInt(row.getAttribute('aria-posinset') || '0', 10);
      // Only the top of the list. Rows mounted by scrolling carry higher positions.
      if (pos > 5) continue;

      const item = extract(row);
      known.add(row.id);

      // Old mail can mount with pos 0 after a scroll; require a today-style time
      // unless the row is pinned to the top of the list.
      const looksRecent = RECENT_RE.test(item.time);
      if (pos !== 1 && !looksRecent) continue;

      picked.push(item);
    }

    if (picked.length) {
      send({ type: 'MW_ROWS', account, folder, rows: picked });
    }
  }

  function scheduleScan() {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(scan, 450);
  }

  function refreshIdentity() {
    const nextAccount = detectAccount();
    const nextFolder = detectFolder();
    if (nextAccount !== account || nextFolder !== folder) {
      account = nextAccount;
      folder = nextFolder;
      send({ type: 'MW_HELLO', account, folder, visibility: document.visibilityState });
    }
  }

  function heartbeat() {
    refreshIdentity();
    send({
      type: 'MW_HEARTBEAT',
      account,
      folder,
      visibility: document.visibilityState,
      url: location.href,
    });
  }

  const observer = new MutationObserver((mutations) => {
    // Ad slots and unread counters churn constantly; ignore pure text nodes
    // from unrelated regions by only reacting to list-ish changes.
    scheduleScan();
    if (mutations.length > 8) refreshIdentity();
  });

  function start() {
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['aria-label', 'id', 'data-convid', 'aria-posinset'],
    });

    refreshIdentity();
    scan();
    setInterval(heartbeat, 20000);
    document.addEventListener('visibilitychange', heartbeat);
    window.addEventListener('focus', heartbeat);
  }

  if (document.body) start();
  else document.addEventListener('DOMContentLoaded', start, { once: true });
})();
