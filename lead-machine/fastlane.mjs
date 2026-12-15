import http from 'http';
import https from 'https';
import dns from 'dns/promises';
import dnsSync from 'dns';
import { findSuccess, findError } from './signals.mjs';

// Same invariant as the browser engine: prefer IPv4 so a v6-only attempt never
// burns seconds before the v4 connection is tried.
try { dnsSync.setDefaultResultOrder('ipv4first'); } catch (_) {}

// ==========================================================================
// The HTTP fast lane
// --------------------------------------------------------------------------
// Most small-business contact forms are a plain HTML form that posts to a
// normal URL. For those, a browser is pure overhead: it re-downloads the page
// the pre-flight already fetched, parses megabytes of JavaScript, and waits on
// timers. This module does the same job with two HTTP requests and identical
// success rules. Anything that is not provably a simple form returns
// { handled: false } and the browser engine takes over unchanged.
// ==========================================================================

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';

// Deliberately no shared keep-alive pool: every lead is a different origin, and
// a stale pooled socket costs seconds (the far end closes it silently and the
// request sits until the FIN arrives). Measured: 6s stalls on 3 of 5 probes.
// One fresh connection per request is 1-40ms and can never hang that way.

export const PROBE_TIMEOUT_MS = 15000;

export function request(url, {
  method = 'GET', headers = {}, body = null, timeout = PROBE_TIMEOUT_MS,
  maxRedirects = 5, retryOnReset = method === 'GET', _ownedAgent = null,
} = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const agent = _ownedAgent || newAgentFor(url);
    const ownsAgent = !_ownedAgent;
    const done = (v) => {
      if (settled) return;
      settled = true;
      if (ownsAgent && agent) agent.destroy();
      resolve(v);
    };
    let current;
    try { current = new URL(url); } catch (_) { return done({ ok: false, error: 'Invalid URL' }); }

    const client = current.protocol === 'https:' ? https : http;
    const req = client.request(current, {
      method,
      agent,
      headers: { 'User-Agent': UA, 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language': 'en-US,en;q=0.9', ...headers },
      timeout,
      rejectUnauthorized: false,
    }, (res) => {
      const location = res.headers.location;
      if (res.statusCode >= 300 && res.statusCode < 400 && location && maxRedirects > 0) {
        res.resume();
        const next = new URL(location, current).toString();
        // Same agent on redirects: one TCP+TLS handshake per lead, not one per
        // hop. A protocol change (http -> https) needs its own agent.
        const sameProtocol = new URL(next).protocol === current.protocol;
        return request(next, {
          method: 'GET', headers, timeout, maxRedirects: maxRedirects - 1,
          _ownedAgent: sameProtocol ? agent : null,
        }).then(done);
      }
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size <= 2_000_000) chunks.push(c);
      });
      res.on('end', () => done({
        ok: res.statusCode >= 200 && res.statusCode < 400,
        status: res.statusCode,
        finalUrl: current.toString(),
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
      res.on('error', (e) => done({ ok: false, error: e.code || e.message }));
    });

    if (process.env.LM_FASTLANE_TRACE === '1') {
      const tStart = Date.now();
      const dbg = (m) => console.error('[req] ' + method + ' ' + current.href + ' ' + m + ' +' + (Date.now() - tStart) + 'ms');
      req.on('socket', (s2) => { dbg('socket connecting=' + s2.connecting); s2.on('connect', () => dbg('connect')); });
      req.on('response', () => dbg('response'));
    }
    const onError = (e) => {
      const code = e.code || e.message;
      if (retryOnReset && /ECONNRESET|EPIPE|ECONNABORTED/.test(String(code))) {
        return request(url, { method, headers, body, timeout, maxRedirects, retryOnReset: false, _ownedAgent: null, isolated: true }).then(done);
      }
      done({ ok: false, error: code });
    };
    req.on('timeout', () => { req.destroy(); done({ ok: false, error: 'Timeout', timedOut: true }); });
    req.on('error', onError);
    if (body) req.write(body);
    req.end();
  });
}

// A fresh agent per fetch, kept alive only long enough to reuse the connection
// across redirect hops, then destroyed. Shared pools across leads were measured
// to hang for seconds on sockets the far end had already closed.
function newAgentFor(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:'
      ? new https.Agent({ keepAlive: true, maxSockets: 1, timeout: 20000 })
      : new http.Agent({ keepAlive: true, maxSockets: 1, timeout: 20000 });
  } catch (_) { return false; }
}
function decodeEntities(s = '') {
  return s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'")
    .replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ');
}

function attrs(tag) {
  const out = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/g;
  let m;
  while ((m = re.exec(tag))) out[m[1].toLowerCase()] = decodeEntities(m[3] ?? m[4] ?? m[5] ?? '');
  return out;
}

const HONEYPOT = ['ak_hp', 'honeypot', 'hp_', '_hp', 'trap', 'bot_check', 'leave_blank', 'antispam', 'anti-spam', 'timestamp'];
const CAPTCHA_MARKERS = ['g-recaptcha', 'h-captcha', 'cf-turnstile', 'recaptcha', 'turnstile', 'hcaptcha'];
const JS_FRAMEWORK_MARKERS = ['wixui', 'data-wf-page', 'wpcf7', 'gform_', 'frm_form', 'elementor-form', 'wpforms-form'];

/**
 * Finds a contact form that can be submitted without executing JavaScript.
 * Returns null when the page is not provably one of those.
 */
export function extractSimpleForm(html, baseUrl) {
  if (!html) return null;
  const lower = html.toLowerCase();
  if (CAPTCHA_MARKERS.some(m => lower.includes(m))) return null;
  if (lower.includes('<form') === false) return null;

  const forms = [];
  const formRe = /<form\b([^>]*)>([\s\S]*?)<\/form>/gi;
  let fm;
  while ((fm = formRe.exec(html))) forms.push({ tag: fm[0], attrText: fm[1], inner: fm[2] });

  for (const f of forms) {
    const fa = attrs(f.attrText);
    const action = fa.action || '';
    const method = (fa.method || 'get').toLowerCase();
    if (method !== 'post') continue;                      // GET forms are search boxes
    if (!action) continue;                                // JS-handled submit
    if (/javascript:/i.test(action)) continue;

    const inputs = [];
    let hasCaptcha = false;
    let hasFile = false;
    const inputRe = /<(input|textarea|select)\b([^>]*)>/gi;
    let im;
    while ((im = inputRe.exec(f.inner))) {
      const tag = im[1].toLowerCase();
      const a = attrs(im[2]);
      const name = a.name || a.id || '';
      if (!name) continue;
      const type = (a.type || (tag === 'textarea' ? 'textarea' : 'text')).toLowerCase();
      if (/captcha|turnstile|recaptcha/i.test(name)) hasCaptcha = true;
      if (type === 'file') hasFile = true;

      if (tag === 'select') {
        const opts = [];
        const optRe = /<option\b([^>]*)>([\s\S]*?)<\/option>/gi;
        let om;
        while ((om = optRe.exec(im[2] + f.inner.slice(f.inner.indexOf(im[0]))))) {
          const oa = attrs(om[1]);
          const val = oa.value !== undefined ? oa.value : decodeEntities(om[2].trim());
          if (val !== undefined) opts.push({ value: val, text: decodeEntities(om[2].replace(/<[^>]*>/g, '')).trim(), disabled: 'disabled' in oa });
        }
        inputs.push({ tag, name, type: 'select', placeholder: a.placeholder || '', options: opts.slice(0, 40) });
        continue;
      }

      if (tag === 'textarea') {
        inputs.push({ tag, name, type: 'textarea', placeholder: a.placeholder || '', required: 'required' in a });
        continue;
      }

      inputs.push({
        tag, name, type,
        value: a.value !== undefined ? a.value : '',
        placeholder: a.placeholder || '',
        required: 'required' in a,
        pattern: a.pattern || '',
        maxlength: a.maxlength ? Number(a.maxlength) : null,
      });
    }

    if (hasCaptcha || hasFile) continue;
    const visible = inputs.filter(i => !['hidden', 'submit', 'button', 'reset', 'image'].includes(i.type));
    const hasMessage = visible.some(i => i.type === 'textarea' || /message|comment|enquir|inquir|question|detail/i.test(i.name));
    const hasIdentity = visible.some(i => i.type === 'email' || /email/i.test(i.name));
    if (visible.length < 2 || !hasMessage || !hasIdentity) continue;

    let actionUrl;
    try { actionUrl = new URL(action, baseUrl).toString(); } catch (_) { continue; }

    return {
      action: actionUrl,
      actionOrigin: new URL(actionUrl).origin,
      inputs,
      frameworkHint: JS_FRAMEWORK_MARKERS.find(m => f.tag.toLowerCase().includes(m) || fa.class?.toLowerCase?.().includes(m)) || null,
      method: 'POST',
    };
  }
  return null;
}

function phoneVariants(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length !== 10) return [raw];
  return [digits, digits.slice(0, 3) + '-' + digits.slice(3, 6) + '-' + digits.slice(6), '(' + digits.slice(0, 3) + ') ' + digits.slice(3, 6) + '-' + digits.slice(6)];
}

function valueFor(input, profile, lead) {
  const name = String(input.name || '').toLowerCase();
  const ph = String(input.placeholder || '').toLowerCase();
  const hint = name + ' ' + ph + ' ' + String(input.type);
  const msg = String(profile.message || '')
    .replace(/{company_name}/gi, lead.company_name || 'your company')
    .replace(/{first_name}/gi, (lead.contact_person || '').split(' ')[0] || 'there')
    .replace(/{city}/gi, lead.city || '')
    .replace(/{state}/gi, lead.state || '')
    .replace(/{full_name}/gi, profile.fullName || '')
    .replace(/{job_title}/gi, profile.jobTitle || '')
    .replace(/{company_sender}/gi, profile.company || '');

  if (input.type === 'email' || /email|e-mail/.test(hint)) return profile.email;
  if (input.type === 'tel' || /phone|tel\b|mobile/.test(hint)) {
    if (/area|prefix/.test(hint)) return String(profile.phone || '').replace(/\D/g, '').slice(0, 3);
    return phoneVariants(profile.phone)[1] || profile.phone;
  }
  if (/first.?name|fname|given/.test(hint)) return profile.firstName;
  if (/last.?name|lname|surname|family/.test(hint)) return profile.lastName;
  if (/\bname\b|nombre|full.?name/.test(hint)) return profile.fullName;
  if (/company|organi[sz]ation|business|employer|firm/.test(hint)) return profile.company;
  if (/website|url|domain/.test(hint)) return profile.website;
  if (/city|town/.test(hint)) return profile.city || 'Chicago';
  if (/state|province|region/.test(hint)) return profile.state || 'IL';
  if (/zip|postal/.test(hint)) return profile.zip || '60601';
  if (/country/.test(hint)) return profile.country || 'United States';
  if (/subject|topic|title|regarding/.test(hint)) return profile.subject;
  if (/budget|amount|price/.test(hint)) return '$5,000 - $10,000';
  if (/timeframe|timeline|when/.test(hint)) return '1-2 weeks';
  if (input.type === 'textarea' || /message|comment|enquir|inquir|question|detail|description|note|request/.test(hint)) return msg;
  return profile.subject || 'Commercial Collaboration Inquiry';
}

function buildPayload(form, profile, lead) {
  const pairs = [];
  for (const input of form.inputs) {
    if (['submit', 'button', 'reset', 'image', 'file'].includes(input.type)) continue;
    if (HONEYPOT.some(tok => input.name.toLowerCase().includes(tok))) continue;

    if (input.type === 'hidden') { pairs.push([input.name, input.value ?? '']); continue; }

    if (input.type === 'select') {
      const opts = (input.options || []).filter(o => !o.disabled && String(o.value).trim() !== '');
      if (!opts.length) continue;
      const byLabel = /\b(country|state|gender)\b/i.test(input.name);
      let chosen = opts[0];
      if (/gender|salutation|title|honou?rific/i.test(input.name)) {
        chosen = opts.find(o => /\b(female|woman|ms|mrs|miss)\b/i.test(o.text + ' ' + o.value)) || opts[0];
      } else if (/country/i.test(input.name) || byLabel && /country/i.test(input.name)) {
        chosen = opts.find(o => /united states|usa|us\b/i.test(o.text)) || opts[0];
      } else if (/state|province/i.test(input.name)) {
        const st = profile.state || 'IL';
        chosen = opts.find(o => o.value === st || o.text.toLowerCase() === String(profile.stateFull || '').toLowerCase()) || opts[0];
      }
      pairs.push([input.name, chosen.value]);
      continue;
    }

    if (input.type === 'checkbox' || input.type === 'radio') { pairs.push([input.name, input.value || 'on']); continue; }

    let v = valueFor(input, profile, lead);
    if (input.maxlength && String(v).length > input.maxlength) v = String(v).slice(0, input.maxlength);
    pairs.push([input.name, v ?? '']);
  }
  return pairs;
}

/**
 * One HTTP GET for the page, one POST for the form.
 * Returns { handled: boolean, contacted: boolean, ms, detail, probe }.
 */
const TRACE = () => process.env.LM_FASTLANE_TRACE === '1';
const trace = (label, t) => { if (TRACE()) console.error('[fastlane] ' + label + ' +' + (Date.now() - t) + 'ms'); };

export async function tryFastLane(lead, profile, { timeout = PROBE_TIMEOUT_MS, probeOnly = false } = {}) {
  const t0 = Date.now();
  let site = String(lead.website || '').trim();
  if (!site) return { handled: false, reason: 'no website' };
  if (!/^https?:\/\//i.test(site)) site = 'https://' + site;

  const domain = site.replace(/^https?:\/\//i, '').split('/')[0].split(':')[0];
  let dnsTimer = null;
  try {
    await Promise.race([
      dns.lookup(domain),
      new Promise((_, rej) => { dnsTimer = setTimeout(() => rej(new Error('dns timeout')), 5000); }),
    ]);
  } catch (e) {
    clearTimeout(dnsTimer);
    const code = String((e && (e.code || e.message)) || '');
    const definitiveDns = /ENOTFOUND|ENODATA|EAI_NONAME|EAI_NODATA/i.test(code);
    if (!definitiveDns) {
      // A DNS timeout is not proof the site is dead. Hand it to the browser,
      // which has its own resolver and retry path, rather than losing the lead.
      return { handled: false, reason: 'DNS ' + code, ms: Date.now() - t0 };
    }
    return { handled: true, contacted: false, outcome: 'unreachable', ms: Date.now() - t0, detail: 'DNS: ' + code, probe: { dnsDead: true } };
  } finally {
    clearTimeout(dnsTimer);
  }

  trace('probe start', t0);
  const probe = await request(site, { timeout, maxRedirects: 5 });
  trace('probe end (' + (probe.error || probe.status) + ')', t0);
  if (!probe.ok) {
    if (probe.status === 404 || probe.status === 410) {
      return { handled: true, contacted: false, outcome: 'unreachable', ms: Date.now() - t0, detail: 'HTTP ' + probe.status, probe };
    }
    // A slow host may still answer the browser (which uses HTTP/2, cookies,
    // redirects and a second protocol fallback). A probe timeout is not proof
    // the site is dead, so fall through to the browser path instead of
    // recording a false 'unreachable'.
    return { handled: false, reason: 'probe ' + (probe.error || probe.status), ms: Date.now() - t0, probe };
  }

  // The landing HTML is already in memory: find the contact/quote page and the
  // form without opening a browser, and hand both back to the caller so the
  // browser (when it is needed at all) goes straight to the right URL.
  const candidates = [];
  const linkRe = /<a\b[^>]*href\s*=\s*("([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi;
  let lm;
  while ((lm = linkRe.exec(probe.body))) {
    const href = lm[2] ?? lm[3] ?? '';
    const text = lm[4].replace(/<[^>]*>/g, ' ').toLowerCase();
    if (/^(mailto:|tel:|#|javascript:)/i.test(href)) continue;
    const score = (/contact/i.test(href) ? 3 : 0) + (/quote|estimate|inquir|enquir/i.test(href) ? 3 : 0)
      + (/contact/i.test(text) ? 2 : 0) + (/quote|estimate/i.test(text) ? 2 : 0);
    if (score >= 2) candidates.push({ href, score });
  }
  candidates.sort((a, b) => b.score - a.score);

  const landingForm = extractSimpleForm(probe.body, probe.finalUrl);
  trace('html ' + (probe.body || '').length + 'B, landing form: ' + Boolean(landingForm), t0);
  // Only the landing page is fetched. Real-lead sampling showed 2% of contact
  // forms are plain HTML, so fetching the contact page here to look for one
  // just adds a round trip before the browser loads that same page.
  const form = landingForm;
  const pageUrl = probe.finalUrl;

  let contactUrl = null;
  for (const candidate of candidates.slice(0, 3)) {
    try { contactUrl = new URL(candidate.href, probe.finalUrl).toString(); } catch (_) { continue; }
    break;
  }

  const lightProbe = {
    ok: true,
    status: probe.status,
    finalUrl: probe.finalUrl,
    contactUrl,
    hasFormOnLanding: Boolean(landingForm),
    ms: Date.now() - t0,
  };

  if (probeOnly) return { handled: false, probe: lightProbe, ms: Date.now() - t0 };

  if (!form) {
    return { handled: false, reason: 'no simple form in HTML', probe: lightProbe, ms: Date.now() - t0, pageUrl };
  }

  const payload = buildPayload(form, profile, lead);
  if (payload.filter(([, v]) => String(v).trim() !== '').length < 2) {
    return { handled: false, reason: 'payload too thin', probe: lightProbe, ms: Date.now() - t0, pageUrl };
  }

  const origin = new URL(pageUrl).origin;
  const body = payload.map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&');
  const post = await request(form.action, {
    method: 'POST',
    body,
    timeout,
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Content-Length': Buffer.byteLength(body),
      'Referer': pageUrl,
      'Origin': origin,
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    },
    maxRedirects: 3,
    retryOnReset: false,
  });

  trace('post end (' + (post.error || post.status) + ')', t0);
  const ms = Date.now() - t0;

  // A response that echoes the submission back (JSON APIs, "copy of your
  // message" pages, form still populated) contains our own words — and our
  // message signs off with "Thank you for your time". Matching success signals
  // before removing our own payload produced a false "contacted" on
  // httpbin.org/forms/post, which echoes the payload verbatim.
  const normalise = (s) => String(s || '').toLowerCase()
    .replace(/\\r|\\n|\\"|\\t/g, ' ')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const own = payload.map(([, v]) => normalise(v)).filter(v => v.length >= 6);
  let haystack = normalise((post.body || '') + ' ' + (post.finalUrl || ''));
  for (const ownValue of own) {
    if (haystack.includes(ownValue)) haystack = haystack.split(ownValue).join(' ');
  }
  for (const sentence of String(profile.message || '').split(/[.!?]+/)) {
    const s = normalise(sentence);
    if (s.length >= 15 && haystack.includes(s)) haystack = haystack.split(s).join(' ');
  }

  if (process.env.LM_FASTLANE_TRACE === '1') {
    console.error('[fastlane] POST ' + form.action + ' -> ' + (post.status || post.error) + ' final=' + post.finalUrl);
    console.error('[fastlane] body: ' + JSON.stringify((post.body || '').slice(0, 200)));
    console.error('[fastlane] after stripping our own words: ' + JSON.stringify(haystack.slice(0, 200)));
  }
  const success = findSuccess(haystack);
  const failure = findError(haystack);

  if (success && post.ok) {
    return { handled: true, contacted: true, outcome: 'contacted', ms, detail: 'HTTP fast lane: ' + success, pageUrl, action: form.action, probe: lightProbe };
  }
  // A 5xx means the server took the request and failed while handling it. We
  // cannot know whether it stored the enquiry, so we must NOT resubmit through
  // the browser — a double submission to a real business is worse than an
  // unconfirmed lead.
  if (post.status >= 500) {
    return { handled: true, contacted: false, outcome: 'form_submit_error', ms, detail: 'HTTP fast lane server error ' + post.status + ' (not retried)', pageUrl, action: form.action, probe: lightProbe };
  }
  if (!post.ok || failure) {
    // Provably not accepted: the browser may still succeed (JS validation, tokens).
    return { handled: false, reason: 'post ' + (post.status || post.error) + (failure ? ' / ' + failure : ''), probe: lightProbe, ms, pageUrl, action: form.action };
  }
  // Ambiguous 200 with no confirmation text: never risk a double submission.
  return { handled: true, contacted: false, outcome: 'form_submit_error', ms, detail: 'HTTP fast lane unconfirmed (HTTP ' + post.status + ')', pageUrl, action: form.action, probe: lightProbe };
}

