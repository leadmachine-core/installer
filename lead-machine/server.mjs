import http from 'http';
import https from 'https';
import dns from 'dns';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { execSync } from 'child_process';
import { fileURLToPath } from 'url';
import zlib from 'zlib';
import crypto from 'crypto';
import { orchestrator } from './orchestrator.mjs';
import { checkExtractorStatus, syncExtractorLeads } from './extractor_sync.mjs';
import { batchCheckWebsites } from './reachability.mjs';
import { leadHunter } from './hunter.mjs';
import { parseRawWebsites, importWebsitesToDb, crawlDirectoryPage } from './url_importer.mjs';
import { getConfigPath, getScreenshotsDir, getPortFilePath, getUserDataDir } from './paths.mjs';
import { getMigrationStatus, claimLegacyData, startFreshWorkspace, getWorkspaceDiagnostics, recoverLegacyData } from './migration.mjs';
import { resourceGovernor } from './resource_governor.mjs';

// Prioritize IPv4 on virtualized / VM networks (fixes UTM/QEMU/Hyper-V IPv6 timeout)
try {
  dns.setDefaultResultOrder('ipv4first');
} catch (_) {}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = parseInt(process.env.PORT, 10) || 3333;
const PUBLIC_DIR = path.join(__dirname, 'public');

// Tiny in-memory static cache. The dashboard is a local app, so the same three
// files are requested on every boot; reading them from disk each time is pure
// overhead. mtime/size are checked so edits are still picked up immediately.
const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};
const staticCache = new Map();

function serveStaticFile(req, res, filePath) {
  try {
    const stat = fs.statSync(filePath);
    let entry = staticCache.get(filePath);
    if (!entry || entry.mtimeMs !== stat.mtimeMs || entry.size !== stat.size) {
      entry = { data: fs.readFileSync(filePath), mtimeMs: stat.mtimeMs, size: stat.size, gzip: null };
      staticCache.set(filePath, entry);
    }

    const etag = `"${entry.size.toString(16)}-${Math.floor(entry.mtimeMs).toString(16)}"`;
    const headers = {
      'Content-Type': STATIC_MIME[path.extname(filePath)] || 'text/plain; charset=utf-8',
      'Cache-Control': path.extname(filePath) === '.woff2' ? 'public, max-age=31536000, immutable' : 'no-cache',
      'ETag': etag,
      'Vary': 'Accept-Encoding',
    };

    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, headers);
      res.end();
      return;
    }

    let body = entry.data;
    if (entry.data.length > 1024 && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
      if (!entry.gzip) entry.gzip = zlib.gzipSync(entry.data, { level: 6 });
      body = entry.gzip;
      headers['Content-Encoding'] = 'gzip';
    }
    headers['Content-Length'] = body.length;

    res.writeHead(200, headers);
    res.end(body);
  } catch (err) {
    if (err.code === 'ENOENT') {
      res.writeHead(404);
      res.end('Not Found');
    } else {
      res.writeHead(500);
      res.end('Server Error: ' + err.code);
    }
  }
}
const MAILWATCH_LOG = path.join(getUserDataDir(), 'data', 'mailwatch-events.jsonl');

// Remote update metadata is fetched from GitHub. Cache the result so opening the
// dashboard never blocks on a 1s network round trip; the cache is refreshed in
// the background and only the explicit "Check for Updates" button waits.
let versionCache = { payload: null, at: 0, inflight: false };

function appendMailwatchEvent(event) {
  try {
    fs.mkdirSync(path.dirname(MAILWATCH_LOG), { recursive: true });
    fs.appendFileSync(MAILWATCH_LOG, JSON.stringify(event) + '\n', 'utf8');
    const lines = fs.readFileSync(MAILWATCH_LOG, 'utf8').trim().split('\n').filter(Boolean);
    if (lines.length > 1000) {
      fs.writeFileSync(MAILWATCH_LOG, lines.slice(-500).join('\n') + '\n', 'utf8');
    }
  } catch (_) {}
}

/**
 * Minimal stored-entry (no compression) ZIP writer.
 * The extension is ~60 KB of plain text, so this keeps us dependency-free.
 */
function buildExtensionZip(extDir) {
  const files = [];
  const walk = (dir, prefix) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'test' || entry.name === 'manifest.test.json') continue;
      const full = path.join(dir, entry.name);
      const rel = prefix ? prefix + '/' + entry.name : entry.name;
      if (entry.isDirectory()) walk(full, rel);
      else files.push({ name: rel, data: fs.readFileSync(full) });
    }
  };
  walk(extDir, '');

  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.name, 'utf8');
    const crc = zlib.crc32(file.data) >>> 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(file.data.length, 18);
    local.writeUInt32LE(file.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, file.data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(file.data.length, 20);
    central.writeUInt32LE(file.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + file.data.length;
  }

  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, centralBuf, end]);
}

function readMailwatchEvents(limit = 50) {
  try {
    const lines = fs.readFileSync(MAILWATCH_LOG, 'utf8').trim().split('\n').filter(Boolean);
    return lines
      .slice(-limit)
      .map((line) => {
        try { return JSON.parse(line); } catch (_) { return null; }
      })
      .filter(Boolean)
      .reverse();
  } catch (_) {
    return [];
  }
}

export function readUserConfig() {
  try {
    const cfgPath = getConfigPath();
    if (fs.existsSync(cfgPath)) {
      const raw = fs.readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, '');
      return JSON.parse(raw);
    }
  } catch (_) {}
  return {};
}

async function fetchRemote(urlStr, options = {}) {
  const timeoutMs = options.timeout || 10000;
  if (typeof fetch === 'function') {
    try {
      const res = await fetch(urlStr, {
        headers: {
          'User-Agent': 'LeadMachine-Enterprise-Updater',
          'Accept': 'application/vnd.github.v3+json',
          ...options.headers
        },
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'follow'
      });
      return {
        ok: res.ok,
        status: res.status,
        text: () => res.text(),
        json: () => res.json().catch(() => null),
        arrayBuffer: () => res.arrayBuffer()
      };
    } catch (_) {
      return {
        ok: false,
        status: 0,
        text: () => Promise.resolve(''),
        json: () => Promise.resolve(null),
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(0))
      };
    }
  }

  // Fallback for older Node environments without fetch
  const resFromHttps = await new Promise((resolve) => {
    try {
      const parsed = new URL(urlStr);
      const req = https.get(parsed, {
        headers: {
          'User-Agent': 'LeadMachine-Enterprise-Updater',
          'Accept': 'application/vnd.github.v3+json',
          ...options.headers
        },
        timeout: timeoutMs
      }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          return fetchRemote(res.headers.location, options).then(resolve);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return resolve({
            ok: false,
            status: res.statusCode,
            text: () => Promise.resolve(''),
            json: () => Promise.resolve(null),
            arrayBuffer: () => Promise.resolve(new ArrayBuffer(0))
          });
        }
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          resolve({
            ok: true,
            status: 200,
            text: () => Promise.resolve(body),
            json: () => {
              try { return Promise.resolve(JSON.parse(body)); }
              catch (_) { return Promise.resolve(null); }
            },
            arrayBuffer: () => Promise.resolve(Buffer.concat(chunks))
          });
        });
      });
      req.on('error', () => resolve({ ok: false, status: 0, text: () => Promise.resolve(''), json: () => Promise.resolve(null) }));
      req.on('timeout', () => {
        req.destroy();
        resolve({ ok: false, status: 0, text: () => Promise.resolve(''), json: () => Promise.resolve(null) });
      });
    } catch (_) {
      resolve({ ok: false, status: 0, text: () => Promise.resolve(''), json: () => Promise.resolve(null) });
    }
  });

  if (resFromHttps && resFromHttps.ok) return resFromHttps;

  // OS curl fallback if Node network sockets were restricted by VM / NAT virtualization
  try {
    const cmd = process.platform === 'win32'
      ? `curl.exe -s -L --max-time 8 -A "LeadMachine-Enterprise-Updater" "${urlStr}"`
      : `curl -s -L --max-time 8 -A "LeadMachine-Enterprise-Updater" "${urlStr}"`;
    const out = execSync(cmd, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] });
    if (out && out.length > 0) {
      return {
        ok: true,
        status: 200,
        text: () => Promise.resolve(out),
        json: () => {
          try { return Promise.resolve(JSON.parse(out)); }
          catch (_) { return Promise.resolve(null); }
        }
      };
    }
  } catch (_) {}

  return resFromHttps;
}

// Ensure auth.mjs exists (self-healing for installations updating from v2.1.x)
const authPath = path.join(__dirname, 'auth.mjs');
if (!fs.existsSync(authPath)) {
  try {
    const remoteUrl = 'https://raw.githubusercontent.com/leadmachine-core/installer/main/auth.mjs';
    const res = await fetchRemote(remoteUrl);
    if (res.ok) {
      const code = await res.text();
      if (code && code.length > 100) {
        fs.writeFileSync(authPath, code, 'utf8');
      }
    }
  } catch (_) {}
}

let getAuthStatus = () => ({ authenticated: false, clientName: null, keyMask: null, status: 'unactivated', error: null, limits: null });
let activateLicense = async () => ({ success: false, error: 'Auth module initializing' });
let deactivateLicense = () => ({ success: true });
let startLicenseHeartbeat = () => {};
let getTierLimits = () => ({ maxHunterLeads: 100000, maxWorkers: 6, canExportCsv: true, label: 'Enterprise' });
let TIER_LIMITS = {};

try {
  const authMod = await import('./auth.mjs');
  getAuthStatus = authMod.getAuthStatus;
  activateLicense = authMod.activateLicense;
  deactivateLicense = authMod.deactivateLicense;
  startLicenseHeartbeat = authMod.startLicenseHeartbeat;
  if (authMod.getTierLimits) getTierLimits = authMod.getTierLimits;
  if (authMod.TIER_LIMITS) TIER_LIMITS = authMod.TIER_LIMITS;
  if (authMod.enforceSecurityPurge) {
    authMod.enforceSecurityPurge();
  }
} catch (e) {
  console.warn('[Server] Auth module import deferred:', e.message);
}

let systemSpecsCache = { payload: null, at: 0 };
let leadCountsCache = { at: 0, counts: null };
let leadCaptchaCache = { at: 0, rows: null };

// better-sqlite3 compiles each statement on prepare(); reusing them removes that
// cost from every dashboard poll. Keyed by DB instance so a workspace switch
// cannot reuse statements from the old connection.
const preparedStatements = new WeakMap();
function stmt(db, sql) {
  let bySql = preparedStatements.get(db);
  if (!bySql) {
    bySql = new Map();
    preparedStatements.set(db, bySql);
  }
  let prepared = bySql.get(sql);
  if (!prepared) {
    prepared = db.prepare(sql);
    bySql.set(sql, prepared);
  }
  return prepared;
}

function getSystemSpecs() {
  const cachedAt = Date.now();
  if (systemSpecsCache.payload && cachedAt - systemSpecsCache.at < 1000) {
    return systemSpecsCache.payload;
  }

  const cpus = os.cpus() || [];
  const cpuCount = cpus.length;
  const cpuModel = cpus[0]?.model || 'Standard CPU';
  const totalMemBytes = os.totalmem();
  const freeMemBytes = os.freemem();
  const totalMemGb = Number((totalMemBytes / (1024 ** 3)).toFixed(1));
  const freeMemGb = Number((freeMemBytes / (1024 ** 3)).toFixed(1));

  // Recommendation logic powered by System Resource Governor
  let maxWorkers = 12;
  let hardwareTier = 'Standard';

  if (totalMemGb >= 16 && cpuCount >= 8) {
    maxWorkers = 16;
    hardwareTier = 'High Performance';
  } else if (totalMemGb >= 8 && cpuCount >= 6) {
    maxWorkers = 10;
    hardwareTier = 'Balanced';
  } else if (totalMemGb <= 4 || cpuCount <= 4) {
    maxWorkers = 6;
    hardwareTier = 'Lightweight (4GB)';
  }

  const govSnap = resourceGovernor.getSnapshot();
  const govEval = resourceGovernor.evaluateConcurrency(maxWorkers);
  const recommendedWorkers = govEval.targetWorkers;

  const config = readUserConfig();

  const settings = config.settings || {};
  if (settings.debugMode === undefined) settings.debugMode = false;
  if (settings.adaptiveMode === undefined) settings.adaptiveMode = true;

  const db = orchestrator.getDb();
  const counts = db.prepare(`
    SELECT 
      COUNT(*) as total,
      SUM(CASE WHEN status = 'not_contacted' THEN 1 ELSE 0 END) as not_contacted,
      SUM(CASE WHEN status = 'contacted' THEN 1 ELSE 0 END) as contacted,
      SUM(CASE WHEN status = 'unable_to_reach' THEN 1 ELSE 0 END) as unable_to_reach
    FROM leads
  `).get();
  const notContacted = counts?.not_contacted || 0;
  const contacted = counts?.contacted || 0;
  const unableToReach = counts?.unable_to_reach || 0;
  const total = counts?.total || 0;
  const states = db.prepare("SELECT state, count(*) as count FROM leads WHERE status = 'not_contacted' AND state IS NOT NULL GROUP BY state ORDER BY count DESC").all();

  const payload = {
    cpuCount,
    cpuModel,
    totalMemGb,
    freeMemGb,
    platform: os.platform(),
    arch: os.arch(),
    hardwareTier,
    recommendedWorkers,
    maxWorkers,
    resourceGovernor: {
      freeMb: govSnap.freeMb,
      totalMb: govSnap.totalMb,
      safetyBufferMb: govSnap.safetyBufferMb,
      pressureLevel: govEval.pressureLevel,
      reason: govEval.reason,
      targetWorkers: govEval.targetWorkers
    },
    senderProfile: config.sender || null,
    settings,
    extractor: checkExtractorStatus(),
    dbStats: {
      notContacted,
      contacted,
      unableToReach,
      total,
      topStates: states
    }
  };
  systemSpecsCache = { payload, at: Date.now(), json: JSON.stringify(payload) };
  return payload;
}

const sseClients = new Set();
export function broadcastSSE(event) {
  const data = `data: ${JSON.stringify(event)}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(data);
    } catch (_) {
      sseClients.delete(client);
    }
  }
}
orchestrator.on('telemetry', (event) => broadcastSSE(event));


const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  // CORS preflight for the browser extension (json POSTs trigger OPTIONS).
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
    });
    res.end();
    return;
  }
  const pathname = url.pathname;

  // CORS headers
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // 1. Authentication & Licensing Endpoints (Public)
  if (pathname === '/api/auth/status' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(getAuthStatus()));
    return;
  }

  if (pathname === '/api/auth/activate' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body || '{}');
        const result = await activateLicense(payload.key);
        if (result.success) {
          broadcastSSE({ type: 'auth_activated', clientName: result.clientName, tier: result.tier });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(result));
        } else {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(result));
        }
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  if (pathname === '/api/auth/deactivate' && req.method === 'POST') {
    deactivateLicense();
    broadcastSSE({ type: 'auth_revoked', reason: 'User logged out' });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true }));
    return;
  }

  // Migration & Workspace Isolation Endpoints (Public)
  if (pathname === '/api/migration/status' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(getMigrationStatus()));
    return;
  }

  if (pathname === '/api/migration/claim' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body || '{}');
        const result = await claimLegacyData(payload.key);
        if (result.success) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(result));
        } else {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(result));
        }
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  if (pathname === '/api/migration/start-fresh' && req.method === 'POST') {
    try {
      const result = startFreshWorkspace();
      if (result.success) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } else {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      }
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: err.message }));
    }
    return;
  }

  if (pathname === '/api/workspace/diagnostics' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(getWorkspaceDiagnostics()));
    return;
  }

  if (pathname === '/api/workspace/recover' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body || '{}');
        const result = await recoverLegacyData(payload.key, payload.sourceDbPath);
        if (result.success) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(result));
        } else {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(result));
        }
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // 2. ZERO-TRUST GLOBAL AUTH GUARD FOR ALL OTHER API ROUTES & SSE STREAMS
  // (Permits /api/system/version, /api/system/update, /api/system/shutdown, /api/system/restart, /api/migration/*, and /api/workspace/* so instances can inspect/migrate/exit)
  const isPublicApi = pathname === '/api/system/version' || 
                      pathname === '/api/system/update' || 
                      pathname === '/api/system/shutdown' || 
                      pathname === '/api/system/restart' || 
                      pathname.startsWith('/api/migration/') ||
                      pathname.startsWith('/api/workspace/');
  if ((pathname.startsWith('/api/') || pathname === '/api/stream' || pathname === '/events') && !isPublicApi) {
    const auth = getAuthStatus();
    if (!auth.authenticated) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        success: false,
        authenticated: false,
        status: auth.status || 'unactivated',
        error: auth.error || 'Enterprise license activation required. Access blocked.',
        tier: auth.tier || null
      }));
      return;
    }
  }

  // Mail Alerts: ingest from the browser extension (Telegram already fired there).
  if (pathname === '/api/mailwatch/ingest' && req.method === 'POST') {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      try {
        const payload = JSON.parse(body || '{}');
        if (!payload.subject && !payload.sender) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'subject or sender is required' }));
          return;
        }
        const event = {
          at: typeof payload.at === 'string' ? payload.at : new Date().toISOString(),
          account: String(payload.account || '').slice(0, 254),
          folder: String(payload.folder || '').slice(0, 40),
          rule: String(payload.rule || '').slice(0, 80),
          sender: String(payload.sender || '').slice(0, 254),
          subject: String(payload.subject || '').slice(0, 500),
          preview: String(payload.preview || '').slice(0, 1000),
          time: String(payload.time || '').slice(0, 40),
          source: 'mailwatch-extension',
          receivedAt: new Date().toISOString(),
        };
        appendMailwatchEvent(event);
        broadcastSSE({ type: 'mailwatch', ...event });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'Invalid JSON payload' }));
      }
    });
    return;
  }

  if (pathname === '/api/mailwatch/events' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({ success: true, events: readMailwatchEvents(100) }));
    return;
  }

  if (pathname === '/api/mailwatch/status' && req.method === 'GET') {
    const events = readMailwatchEvents(500);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({
      success: true,
      count: events.length,
      last: events[0] || null,
      accounts: Array.from(new Set(events.map((e) => e.account).filter(Boolean))),
    }));
    return;
  }

  // Mail Alerts helper files: expose the exact extension path + a ready-to-load zip.
  // Chrome forbids a page from installing an unpacked extension, so the best a web
  // app can do is hand the user the folder and the extensions page in one step.
  if (pathname === '/api/mailwatch/extension-info' && req.method === 'GET') {
    const extDir = path.join(__dirname, 'mailwatch-ext');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      success: true,
      extensionPath: extDir,
      exists: fs.existsSync(path.join(extDir, 'manifest.json')),
      platform: process.platform,
      extensionsUrl: process.platform === 'darwin' ? 'chrome://extensions' : 'edge://extensions',
    }));
    return;
  }

  // Hands back the active licence key so the helper card can copy it for the
  // extension options page. Authenticated users only (global guard already ran).
  if (pathname === '/api/mailwatch/license-key' && req.method === 'GET') {
    try {
      const cfg = JSON.parse(fs.readFileSync(getConfigPath(), 'utf8').replace(/^\uFEFF/, ''));
      const key = cfg?.license?.key || '';
      // Ask the vault whether this key carries the mailwatch feature, so the card
      // can tell the user why the extension would refuse a key.
      const MASTER_KEYS = new Set(['LM-MASTER-DEV-OVERRIDE', 'LM-ADMIN-RESCUE-2026']);
      let hasMailwatch = null;
      if (MASTER_KEYS.has(key.trim().toUpperCase())) hasMailwatch = true;
      if (key && hasMailwatch === null) {
        try {
          const hash = crypto.createHash('sha256').update(key.trim().toUpperCase()).digest('hex');
          const vaultRes = await fetch(`https://raw.githubusercontent.com/leadmachine-core/licenses/main/${hash}.json?nocache=${Date.now()}`, { cache: 'no-store' });
          if (vaultRes.ok) {
            const payload = await vaultRes.json();
            hasMailwatch = Array.isArray(payload.features)
              ? payload.features.includes('mailwatch')
              : payload.tier === 'Master';
          }
        } catch (_) {}
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, key, hasMailwatch }));
    } catch (err) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, key: '', error: err.message }));
    }
    return;
  }

  // Pages cannot navigate to chrome:// or edge:// (the browser blocks it), so the
  // server opens the extensions page through the OS instead.
  if (pathname === '/api/mailwatch/open-extensions-page' && req.method === 'POST') {
    const url = process.platform === 'win32' ? 'edge://extensions/' : 'chrome://extensions/';
    try {
      if (process.platform === 'darwin') {
        execSync('open -a "Google Chrome" ' + JSON.stringify(url), { stdio: 'ignore' });
      } else if (process.platform === 'win32') {
        execSync('start msedge "' + url + '"', { shell: 'cmd.exe', stdio: 'ignore' });
      } else {
        execSync('xdg-open ' + JSON.stringify(url), { stdio: 'ignore' });
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, url }));
    } catch (err) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, url, error: err.message }));
    }
    return;
  }

  if (pathname === '/api/mailwatch/extension-zip' && req.method === 'GET') {
    try {
      const zip = buildExtensionZip(path.join(__dirname, 'mailwatch-ext'));
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': 'attachment; filename="lead-machine-mail-alerts.zip"',
        'Content-Length': zip.length,
      });
      res.end(zip);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'Could not build extension zip: ' + err.message }));
    }
    return;
  }

  if (pathname === '/api/mailwatch/reveal-folder' && req.method === 'POST') {
    const extDir = path.join(__dirname, 'mailwatch-ext');
    try {
      if (process.platform === 'darwin') {
        execSync('open -R ' + JSON.stringify(path.join(extDir, 'manifest.json')));
      } else if (process.platform === 'win32') {
        execSync('explorer /select,"' + path.join(extDir, 'manifest.json') + '"');
      } else {
        execSync('xdg-open ' + JSON.stringify(extDir));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, extensionPath: extDir }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: err.message, extensionPath: extDir }));
    }
    return;
  }

  // SSE Stream (Guaranteed authenticated now)
  if (pathname === '/api/stream') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive'
    });
    res.write(`data: ${JSON.stringify({ type: 'initial_state', state: orchestrator.getStatus() })}\n\n`);
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return;
  }

  // API Endpoints (All protected by global auth guard)
  if (pathname === '/api/system-specs' && req.method === 'GET') {
    const specs = getSystemSpecs();
    const body = systemSpecsCache.payload === specs && systemSpecsCache.json
      ? systemSpecsCache.json
      : JSON.stringify(specs);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(body);
    return;
  }

  if (pathname === '/api/status' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(orchestrator.getStatus()));
    return;
  }

  if (pathname === '/api/start' && req.method === 'POST') {
    const auth = getAuthStatus();
    const limits = getTierLimits(auth.tier);

    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body || '{}');
        const status = await orchestrator.startCampaign(payload);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, status }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  if (pathname === '/api/pause' && req.method === 'POST') {
    orchestrator.pauseCampaign();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, status: orchestrator.getStatus() }));
    return;
  }

  if (pathname === '/api/resume' && req.method === 'POST') {
    orchestrator.resumeCampaign();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, status: orchestrator.getStatus() }));
    return;
  }

  if (pathname === '/api/stop' && req.method === 'POST') {
    orchestrator.stopCampaign();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, status: orchestrator.getStatus() }));
    return;
  }

  if (pathname === '/api/profile' && req.method === 'GET') {
    const cfg = readUserConfig();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, profile: cfg.sender || {} }));
    return;
  }

  if (pathname === '/api/profile' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const profile = JSON.parse(body || '{}');
        const cfgPath = getConfigPath();
        const cfg = readUserConfig();

        // Two-way name synthesis
        let fullName = (profile.fullName || '').trim();
        let firstName = (profile.firstName || '').trim();
        let lastName = (profile.lastName || '').trim();

        if (fullName && (!firstName || !lastName)) {
          const parts = fullName.split(/\s+/);
          if (!firstName) firstName = parts[0] || '';
          if (!lastName) lastName = parts.slice(1).join(' ') || '';
        } else if (!fullName && (firstName || lastName)) {
          fullName = `${firstName} ${lastName}`.trim();
        }

        const updatedProfile = {
          ...cfg.sender,
          ...profile,
          fullName,
          firstName,
          lastName
        };

        cfg.sender = updatedProfile;
        fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
        fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, profile: updatedProfile }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // Lead Hunter Endpoints
  if (pathname === '/api/hunter/start' && req.method === 'POST') {
    const auth = getAuthStatus();
    const limits = getTierLimits(auth.tier);

    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body || '{}');
        const requestedLimit = Number(payload.limit) || 20;

        if (requestedLimit > limits.maxHunterLeads) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            success: false,
            error: `Your current ${limits.label} license is limited to a maximum of ${limits.maxHunterLeads.toLocaleString()} leads per search. Please upgrade your license to unlock higher volumes.`
          }));
          return;
        }

        leadHunter.startHunting({
          query: payload.query || 'Manufacturing',
          state: payload.state || 'Illinois',
          city: payload.city || '',
          source: payload.source || 'maps',
          limit: requestedLimit,
          onEvent: (evt) => {
            broadcastSSE(evt);
          }
        }).catch(err => {
          console.error('Lead Hunter background error:', err);
        });

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, status: leadHunter.getStatus() }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  if (pathname === '/api/hunter/status' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, status: leadHunter.getStatus() }));
    return;
  }

  if (pathname === '/api/hunter/stop' && req.method === 'POST') {
    leadHunter.stopHunting();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, status: leadHunter.getStatus() }));
    return;
  }

  // System Version & Updates
  if (pathname === '/api/system/version' && req.method === 'GET') {
    const cfg = readUserConfig();
    const currentVer = cfg.settings?.version || '2.6.0';
    const currentCommit = cfg.settings?.buildCommit || 'master';
    const repo = 'leadmachine-core/installer';
    const branch = 'main';

    const forceRefresh = url.searchParams.get('refresh') === '1';
    const cacheFresh = versionCache.payload && (Date.now() - versionCache.at) < 5 * 60 * 1000;

    if (!forceRefresh && cacheFresh) {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({
        ...versionCache.payload,
        version: currentVer,
        commit: currentCommit,
        channel: cfg.settings?.updateChannel || 'stable',
      }));
      return;
    }

    if (!forceRefresh) {
      // Never block the dashboard on GitHub. Hand back the last known answer
      // immediately and let a background request fill the cache.
      const cachedPayload = versionCache.payload;
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(cachedPayload ? {
        ...cachedPayload,
        version: currentVer,
        commit: currentCommit,
        channel: cfg.settings?.updateChannel || 'stable',
        checking: true,
      } : {
        success: true,
        repo,
        branch,
        channel: cfg.settings?.updateChannel || 'stable',
        version: currentVer,
        commit: currentCommit,
        latestVersion: currentVer,
        latestCommit: currentCommit,
        commitMessage: 'Checking for updates in the background...',
        commitDate: null,
        updateAvailable: false,
        offline: false,
        checking: true,
        checkedAt: null,
      }));

      if (!versionCache.inflight) {
        versionCache.inflight = true;
        const selfPort = server.address()?.port || PORT;
        fetch(`http://127.0.0.1:${selfPort}/api/system/version?refresh=1`, { signal: AbortSignal.timeout(20000) })
          .catch(() => {})
          .finally(() => { versionCache.inflight = false; });
      }
      return;
    }

    let remoteCommit = null;
    let remoteShort = null;
    let commitMessage = null;
    let commitDate = null;
    let remoteVer = currentVer;
    let updateAvailable = false;
    let isOffline = false;
    let internetVerified = false;

    // 1. Primary: Atom feed (Instant real-time HEAD of master branch, ZERO rate limits, always points directly to latest HEAD)
    try {
      const atomRes = await fetchRemote(`https://github.com/${repo}/commits/${branch}.atom?_t=${Date.now()}`, { timeout: 6000 });
      if (atomRes.ok) {
        internetVerified = true;
        const atomText = await atomRes.text();
        const m = atomText.match(/Commit\/([0-9a-f]{40})/);
        if (m) {
          remoteCommit = m[1];
          remoteShort = remoteCommit.substring(0, 7);
        }
        const titles = [...atomText.matchAll(/<title>([\s\S]*?)<\/title>/g)].map(x => x[1].trim());
        if (titles[1]) commitMessage = titles[1];
        const dates = [...atomText.matchAll(/<updated>([\s\S]*?)<\/updated>/g)].map(x => x[1].trim());
        if (dates[0]) commitDate = dates[0];
      }
    } catch (_) {}

    // 2. Secondary: GitHub API commits
    if (!remoteShort) {
      try {
        const commitRes = await fetchRemote(`https://api.github.com/repos/${repo}/commits/${branch}`, { timeout: 6000 });
        if (commitRes.ok) {
          internetVerified = true;
          const commitData = await commitRes.json();
          if (commitData?.sha) {
            remoteCommit = commitData.sha;
            remoteShort = remoteCommit.substring(0, 7);
          }
          if (!commitMessage && commitData?.commit?.message) {
            commitMessage = commitData.commit.message.split('\n')[0];
          }
          if (!commitDate && commitData?.commit?.author?.date) {
            commitDate = commitData.commit.author.date;
          }
        }
      } catch (_) {}
    }

    // 3. Fetch remote package.json / config.json for semver (with cache buster)
    try {
      const rawRes = await fetchRemote(`https://raw.githubusercontent.com/${repo}/${remoteCommit || branch}/package.json?_t=${Date.now()}`, { timeout: 6000 });
      if (rawRes.ok) {
        internetVerified = true;
        const rawData = await rawRes.json();
        if (rawData?.version) remoteVer = rawData.version;
      }
    } catch (_) {}

    if (!remoteShort) {
      try {
        const rawCfgRes = await fetchRemote(`https://raw.githubusercontent.com/${repo}/${branch}/lead-machine/config.json?_t=${Date.now()}`, { timeout: 6000 });
        if (rawCfgRes.ok) {
          internetVerified = true;
          const rawCfg = await rawCfgRes.json();
          if (rawCfg?.settings?.buildCommit) {
            remoteCommit = rawCfg.settings.buildCommit;
            remoteShort = remoteCommit.substring(0, 7);
          }
          if (rawCfg?.settings?.version) remoteVer = rawCfg.settings.version;
        }
      } catch (_) {}
    }

    // 4. Fallback connectivity probe
    if (!internetVerified) {
      try {
        const probeRes = await fetchRemote('https://dns.google/resolve?name=github.com', { timeout: 4000 });
        if (probeRes.ok) {
          internetVerified = true;
        } else {
          isOffline = true;
        }
      } catch (_) {
        isOffline = true;
      }
    }

    const isRemoteVerNewer = (rVer, cVer) => {
      try {
        const rParts = (rVer || '0').split('.').map(p => parseInt(p, 10) || 0);
        const cParts = (cVer || '0').split('.').map(p => parseInt(p, 10) || 0);
        for (let i = 0; i < Math.max(rParts.length, cParts.length); i++) {
          const r = rParts[i] || 0;
          const c = cParts[i] || 0;
          if (r > c) return true;
          if (r < c) return false;
        }
        return false;
      } catch (_) {
        return false;
      }
    };

    if (remoteShort) {
      if (currentCommit && remoteShort && !remoteCommit.startsWith(currentCommit) && !currentCommit.startsWith(remoteShort)) {
        if (!isRemoteVerNewer(currentVer, remoteVer)) {
          updateAvailable = true;
        }
      } else if (isRemoteVerNewer(remoteVer, currentVer)) {
        updateAvailable = true;
      }
    } else if (isRemoteVerNewer(remoteVer, currentVer)) {
      updateAvailable = true;
    }

    const payload = {
      success: true,
      repo,
      branch,
      channel: cfg.settings?.updateChannel || 'stable',
      version: currentVer,
      commit: currentCommit,
      latestVersion: remoteVer,
      latestCommit: remoteShort || currentCommit,
      commitMessage: commitMessage || 'Latest enterprise build verified with GitHub master.',
      commitDate,
      updateAvailable,
      offline: isOffline,
      checkedAt: new Date().toISOString()
    };
    versionCache = { payload, at: Date.now(), inflight: false };

    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(payload));
    return;
  }

  if (pathname === '/api/system/update' && req.method === 'POST') {
    let body = {};
    try {
      const buffers = [];
      for await (const chunk of req) buffers.push(chunk);
      const raw = Buffer.concat(buffers).toString();
      if (raw) body = JSON.parse(raw);
    } catch (_) {}

    const repo = 'leadmachine-core/installer';
    const branch = 'main';

    try {
      let latestCommit = '';
      let remoteVer = '2.6.0';

      // 1. Resolve absolute latest HEAD of master branch (bypasses any intermediate commit)
      try {
        const atomRes = await fetchRemote(`https://github.com/${repo}/commits/${branch}.atom?_t=${Date.now()}`, { timeout: 6000 });
        if (atomRes.ok) {
          const atomText = await atomRes.text();
          const m = atomText.match(/Commit\/([0-9a-f]{40})/);
          if (m) latestCommit = m[1];
        }
      } catch (_) {}

      if (!latestCommit) {
        try {
          const cRes = await fetchRemote(`https://api.github.com/repos/${repo}/commits/${branch}`, { timeout: 6000 });
          if (cRes.ok) {
            const cData = await cRes.json();
            if (cData?.sha) latestCommit = cData.sha;
          }
        } catch (_) {}
      }

      // Check remote package.json for semver
      try {
        const pkgRes = await fetchRemote(`https://raw.githubusercontent.com/${repo}/${latestCommit || branch}/package.json?_t=${Date.now()}`, { timeout: 6000 });
        if (pkgRes.ok) {
          const pData = await pkgRes.json();
          if (pData?.version) remoteVer = pData.version;
        }
      } catch (_) {}

      const syncRef = latestCommit || branch;
      const shortCommit = latestCommit ? latestCommit.substring(0, 7) : branch;
      const baseUrl = `https://raw.githubusercontent.com/${repo}/${syncRef}`;
      const cacheBust = `?_nocache=${Date.now()}`;

      const filesToSync = [
        { remote: `${baseUrl}/lead-machine/server.mjs${cacheBust}`, local: path.join(__dirname, 'server.mjs') },
        { remote: `${baseUrl}/lead-machine/paths.mjs${cacheBust}`, local: path.join(__dirname, 'paths.mjs') },
        { remote: `${baseUrl}/lead-machine/migration.mjs${cacheBust}`, local: path.join(__dirname, 'migration.mjs') },
        { remote: `${baseUrl}/lead-machine/db_migration.mjs${cacheBust}`, local: path.join(__dirname, 'db_migration.mjs') },
        { remote: `${baseUrl}/lead-machine/geo_data.mjs${cacheBust}`, local: path.join(__dirname, 'geo_data.mjs') },
        { remote: `${baseUrl}/lead-machine/auth.mjs${cacheBust}`, local: path.join(__dirname, 'auth.mjs') },
        { remote: `${baseUrl}/lead-machine/hunter.mjs${cacheBust}`, local: path.join(__dirname, 'hunter.mjs') },
        { remote: `${baseUrl}/lead-machine/orchestrator.mjs${cacheBust}`, local: path.join(__dirname, 'orchestrator.mjs') },
        { remote: `${baseUrl}/lead-machine/resource_governor.mjs${cacheBust}`, local: path.join(__dirname, 'resource_governor.mjs') },
        { remote: `${baseUrl}/lead-machine/worker.mjs${cacheBust}`, local: path.join(__dirname, 'worker.mjs') },
        { remote: `${baseUrl}/lead-machine/extractor_sync.mjs${cacheBust}`, local: path.join(__dirname, 'extractor_sync.mjs') },
        { remote: `${baseUrl}/lead-machine/reachability.mjs${cacheBust}`, local: path.join(__dirname, 'reachability.mjs') },
        { remote: `${baseUrl}/lead-machine/fastlane.mjs${cacheBust}`, local: path.join(__dirname, 'fastlane.mjs') },
        { remote: `${baseUrl}/lead-machine/signals.mjs${cacheBust}`, local: path.join(__dirname, 'signals.mjs') },
        { remote: `${baseUrl}/lead-machine/url_importer.mjs${cacheBust}`, local: path.join(__dirname, 'url_importer.mjs') },
        { remote: `${baseUrl}/lead-machine/launch.ps1${cacheBust}`, local: path.join(__dirname, 'launch.ps1') },
        { remote: `${baseUrl}/lead-machine/public/index.html${cacheBust}`, local: path.join(__dirname, 'public', 'index.html') },
        { remote: `${baseUrl}/lead-machine/public/style.css${cacheBust}`, local: path.join(__dirname, 'public', 'style.css') },
        { remote: `${baseUrl}/lead-machine/public/app.js${cacheBust}`, local: path.join(__dirname, 'public', 'app.js') },
        { remote: `${baseUrl}/lead-machine/public/fonts/geist-latin.woff2${cacheBust}`, local: path.join(__dirname, 'public', 'fonts', 'geist-latin.woff2'), binary: true },
        { remote: `${baseUrl}/lead-machine/public/fonts/geist-mono-latin.woff2${cacheBust}`, local: path.join(__dirname, 'public', 'fonts', 'geist-mono-latin.woff2'), binary: true },
        { remote: `${baseUrl}/install.ps1${cacheBust}`, local: path.join(__dirname, '..', 'install.ps1') },
        { remote: `${baseUrl}/lead-machine/mailwatch-ext/manifest.json${cacheBust}`, local: path.join(__dirname, 'mailwatch-ext', 'manifest.json') },
        { remote: `${baseUrl}/lead-machine/mailwatch-ext/background.js${cacheBust}`, local: path.join(__dirname, 'mailwatch-ext', 'background.js') },
        { remote: `${baseUrl}/lead-machine/mailwatch-ext/content.js${cacheBust}`, local: path.join(__dirname, 'mailwatch-ext', 'content.js') },
        { remote: `${baseUrl}/lead-machine/mailwatch-ext/options.html${cacheBust}`, local: path.join(__dirname, 'mailwatch-ext', 'options.html') },
        { remote: `${baseUrl}/lead-machine/mailwatch-ext/options.css${cacheBust}`, local: path.join(__dirname, 'mailwatch-ext', 'options.css') },
        { remote: `${baseUrl}/lead-machine/mailwatch-ext/options.js${cacheBust}`, local: path.join(__dirname, 'mailwatch-ext', 'options.js') },
        { remote: `${baseUrl}/Launch_LeadMachine.bat${cacheBust}`, local: path.join(__dirname, '..', 'Launch_LeadMachine.bat') },
        { remote: `${baseUrl}/Launch_MailAlerts_Edge.bat${cacheBust}`, local: path.join(__dirname, '..', 'Launch_MailAlerts_Edge.bat') }
      ];

      // Bounded parallel downloads (4 concurrent requests)
      const downloadBatch = async (items, concurrency = 4) => {
        const results = [];
        for (let i = 0; i < items.length; i += concurrency) {
          const batch = items.slice(i, i + concurrency);
          const batchResults = await Promise.all(batch.map(async (item) => {
            try {
              const fileRes = await fetchRemote(item.remote);
              if (!fileRes.ok) return null;

              const dir = path.dirname(item.local);
              if (!fs.existsSync(dir)) {
                fs.mkdirSync(dir, { recursive: true });
              }

              // Fonts and other binary assets must never be round-tripped through
              // text; read and compare raw bytes instead.
              if (item.binary) {
                const buffer = Buffer.from(await fileRes.arrayBuffer());
                if (!buffer.length) return null;
                let isIdentical = false;
                if (fs.existsSync(item.local)) {
                  try { isIdentical = fs.readFileSync(item.local).equals(buffer); } catch (_) {}
                }
                if (!isIdentical) {
                  fs.writeFileSync(item.local, buffer);
                  return path.basename(item.local);
                }
                return null;
              }

              const content = await fileRes.text();
              if (!content || content.length <= 50) return null;
              let isIdentical = false;
              if (fs.existsSync(item.local)) {
                try { isIdentical = fs.readFileSync(item.local, 'utf8') === content; } catch (_) {}
              }
              if (!isIdentical) {
                fs.writeFileSync(item.local, content, 'utf8');
                return path.basename(item.local);
              }
            } catch (fileErr) {
              console.error(`[Updater] Failed to sync ${item.remote}:`, fileErr.message);
            }
            return null;
          }));
          for (const res of batchResults) {
            if (res) results.push(res);
          }
        }
        return results;
      };

      const updatedFiles = await downloadBatch(filesToSync, 4);

      // Update config.json build metadata while preserving user profile & database
      const cfgPath = getConfigPath();
      try {
        const cfg = readUserConfig();
        if (!cfg.settings) cfg.settings = {};
        if (shortCommit) cfg.settings.buildCommit = shortCommit;
        if (remoteVer) cfg.settings.version = remoteVer;
        cfg.settings.lastUpdated = new Date().toISOString();
        fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
      } catch (_) {}

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        success: true,
        updatedCount: updatedFiles.length,
        updatedFiles,
        commit: shortCommit,
        message: `Successfully updated directly to latest master release (${shortCommit}). Restarting engine...`
      }));

      // Automatically release resources, checkpoint WAL, and spawn replacement process
      setTimeout(() => {
        restartGracefully();
      }, 1000);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: err.message }));
    }
    return;
  }

  // Graceful System Restart
  if (pathname === '/api/system/restart' && req.method === 'POST') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, message: 'Restarting Lead Machine cleanly...' }));
    setTimeout(() => restartGracefully(), 200);
    return;
  }

  // Graceful System Shutdown
  if (pathname === '/api/system/shutdown' && req.method === 'POST') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, message: 'Shutting down Lead Machine cleanly...' }));
    setTimeout(() => shutdownGracefully(0), 200);
    return;
  }

  // Leads List (paged: the dashboard only renders the newest 100 rows, so never
  // ship the full table. Server-side search/filter keeps behaviour identical
  // while cutting a 13 MB response down to a few KB.)
  if (pathname === '/api/leads' && req.method === 'GET') {
    try {
      const db = orchestrator.getDb();
      const q = (url.searchParams.get('q') || '').trim();
      const statusFilter = url.searchParams.get('status') || 'all';
      const limit = Math.min(500, Math.max(1, parseInt(url.searchParams.get('limit'), 10) || 100));
      const offset = Math.max(0, parseInt(url.searchParams.get('offset'), 10) || 0);

      const where = [];
      const params = [];

      if (statusFilter && statusFilter !== 'all') {
        if (statusFilter === 'unreachable') {
          where.push("status IN ('unreachable', 'unable_to_reach')");
        } else {
          where.push('status = ?');
          params.push(statusFilter);
        }
      }

      if (q) {
        const escaped = q.replace(/[\\%_]/g, (m) => '\\' + m);
        const like = '%' + escaped + '%';
        where.push(`(
          company_name LIKE ? ESCAPE '\\' OR website LIKE ? ESCAPE '\\' OR
          city LIKE ? ESCAPE '\\' OR state LIKE ? ESCAPE '\\' OR country LIKE ? ESCAPE '\\' OR
          notes LIKE ? ESCAPE '\\' OR failure_reason LIKE ? ESCAPE '\\' OR phone LIKE ? ESCAPE '\\'
        )`);
        for (let i = 0; i < 8; i++) params.push(like);
      }

      const whereSql = where.length ? ' WHERE ' + where.join(' AND ') : '';
      const filtered = stmt(db, 'SELECT COUNT(*) AS total FROM leads' + whereSql).get(...params);
      const rows = stmt(db,
        'SELECT id, company_name, website, city, state, country, phone, email, status, notes, failure_reason, debug_screenshot, created_at FROM leads' +
        whereSql + ' ORDER BY id DESC LIMIT ? OFFSET ?'
      ).all(...params, limit, offset);

      // Global counters for the three summary tiles. Independent of filters.
      // One second of staleness is invisible in the UI and avoids a 32k-row scan
      // on every poll, filter click and search keystroke.
      let counts = leadCountsCache.counts;
      if (!counts || Date.now() - leadCountsCache.at > 1000) {
        counts = stmt(db, `
          SELECT
            COUNT(*) AS total,
            COALESCE(SUM(CASE WHEN status = 'not_contacted' THEN 1 ELSE 0 END), 0) AS not_contacted,
            COALESCE(SUM(CASE WHEN status = 'contacted' THEN 1 ELSE 0 END), 0) AS contacted,
            COALESCE(SUM(CASE WHEN status IN ('unreachable', 'unable_to_reach') THEN 1 ELSE 0 END), 0) AS unreachable
          FROM leads
        `).get();
        leadCountsCache = { at: Date.now(), counts };
      }

      // Small queue used by the CAPTCHA assist dock; no need for the full table.
      let captchaLeads = leadCaptchaCache.rows;
      if (!captchaLeads || Date.now() - leadCaptchaCache.at > 1000) {
        captchaLeads = stmt(db,
          "SELECT id, company_name, website, city, state, country, status, notes, failure_reason FROM leads WHERE status = 'captcha_blocked' ORDER BY id DESC LIMIT 100"
        ).all();
        leadCaptchaCache = { at: Date.now(), rows: captchaLeads };
      }

      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({
        success: true,
        leads: rows,
        total: filtered?.total || 0,
        limit,
        offset,
        counts: {
          total: counts?.total || 0,
          notContacted: counts?.not_contacted || 0,
          contacted: counts?.contacted || 0,
          unreachable: counts?.unreachable || 0,
        },
        captchaLeads,
      }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: err.message }));
    }
    return;
  }

  // Update Single Lead
  if (pathname === '/api/leads/update' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        const id = Number(payload.id);
        if (!id) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Valid lead ID is required.' }));
          return;
        }

        const db = orchestrator.getDb();
        const existing = db.prepare('SELECT id, status, notes FROM leads WHERE id = ?').get(id);
        if (!existing) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Lead not found.' }));
          return;
        }

        const company = payload.company_name !== undefined ? String(payload.company_name).trim() : null;
        const website = payload.website !== undefined ? String(payload.website).trim() : null;
        const city = payload.city !== undefined ? String(payload.city).trim() : null;
        const state = payload.state !== undefined ? String(payload.state).trim() : null;
        const country = payload.country !== undefined ? String(payload.country).trim() : null;
        const phone = payload.phone !== undefined ? String(payload.phone).trim() : null;
        const email = payload.email !== undefined ? String(payload.email).trim() : null;
        const status = payload.status !== undefined ? String(payload.status).trim() : null;
        const notes = payload.notes !== undefined ? String(payload.notes).trim() : null;

        db.prepare(`
          UPDATE leads
          SET company_name = COALESCE(?, company_name),
              website = COALESCE(?, website),
              city = COALESCE(?, city),
              state = COALESCE(?, state),
              country = COALESCE(?, country),
              phone = COALESCE(?, phone),
              email = COALESCE(?, email),
              status = COALESCE(?, status),
              notes = COALESCE(?, notes),
              updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(company, website, city, state, country, phone, email, status, notes, id);

        const updated = db.prepare('SELECT id, company_name, website, city, state, country, phone, email, status, notes, failure_reason, debug_screenshot, created_at FROM leads WHERE id = ?').get(id);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, lead: updated }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // Delete Single Lead
  if (pathname === '/api/leads/delete' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        const id = Number(payload.id);
        if (!id) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Valid lead ID is required.' }));
          return;
        }

        const db = orchestrator.getDb();
        db.transaction(() => {
          try { db.prepare('DELETE FROM contact_logs WHERE lead_id = ?').run(id); } catch (_) {}
          db.prepare('DELETE FROM leads WHERE id = ?').run(id);
        })();

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, id }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // Batch Delete Leads
  if (pathname === '/api/leads/batch-delete' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        const ids = Array.isArray(payload.ids) ? payload.ids.map(Number).filter(n => Boolean(n) && !isNaN(n)) : [];
        if (ids.length === 0) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Array of lead IDs is required.' }));
          return;
        }

        const db = orchestrator.getDb();
        const placeholders = ids.map(() => '?').join(',');
        db.transaction(() => {
          try { db.prepare(`DELETE FROM contact_logs WHERE lead_id IN (${placeholders})`).run(...ids); } catch (_) {}
          db.prepare(`DELETE FROM leads WHERE id IN (${placeholders})`).run(...ids);
        })();

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, count: ids.length, deletedIds: ids }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // Batch Update Status
  if (pathname === '/api/leads/batch-status' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        const ids = Array.isArray(payload.ids) ? payload.ids.map(Number).filter(n => Boolean(n) && !isNaN(n)) : [];
        const status = (payload.status || '').trim();
        if (ids.length === 0 || !status) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Array of lead IDs and target status are required.' }));
          return;
        }

        const db = orchestrator.getDb();
        const placeholders = ids.map(() => '?').join(',');
        db.prepare(`
          UPDATE leads
          SET status = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id IN (${placeholders})
        `).run(status, ...ids);

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, count: ids.length, status }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // Clear Entire Database (Wipe All Leads)
  if (pathname === '/api/leads/clear-db' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const parsed = JSON.parse(body || '{}');
        if (parsed.confirm !== 'CLEAR') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Confirmation phrase "CLEAR" required to purge database.' }));
          return;
        }

        const db = orchestrator.getDb();
        db.transaction(() => {
          try { db.exec('DELETE FROM contact_logs;'); } catch (_) {}
          db.exec('DELETE FROM leads;');
        })();
        try { db.exec('VACUUM;'); } catch (_) {}

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, message: 'All leads and campaign records cleared successfully.' }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // Bulk Website / Link Importer
  if (pathname === '/api/leads/import-urls' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        const rawText = payload.rawText || (Array.isArray(payload.urls) ? payload.urls.join('\n') : '');
        
        if (!rawText || typeof rawText !== 'string' || !rawText.trim()) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'No URLs or text provided for import.' }));
          return;
        }

        const parsed = parseRawWebsites(rawText);
        if (parsed.length === 0) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'No valid websites recognized in the provided input.' }));
          return;
        }

        const db = orchestrator.getDb();
        const result = importWebsitesToDb(db, parsed);

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          totalParsed: parsed.length,
          added: result.added,
          duplicatesSkipped: result.skippedDuplicates,
          leads: result.importedLeads
        }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // Crawl Webpage or Directory URL for External Company Links
  if (pathname === '/api/leads/crawl-directory' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body || '{}');
        const targetUrl = (payload.url || '').trim();
        if (!targetUrl) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'A directory or webpage URL is required.' }));
          return;
        }

        const crawlResult = await crawlDirectoryPage(targetUrl);
        if (!crawlResult.success) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(crawlResult));
          return;
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          targetUrl: crawlResult.targetUrl,
          totalFound: crawlResult.totalFound,
          companies: crawlResult.companies
        }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // Debug Screenshot Image Server
  if (pathname.startsWith('/api/debug/screenshot/') && req.method === 'GET') {
    const rawFile = pathname.replace('/api/debug/screenshot/', '');
    const filename = path.basename(rawFile);
    if (!filename || !filename.endsWith('.png')) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'Invalid screenshot filename.' }));
      return;
    }

    const shotPath = path.join(getScreenshotsDir(), filename);
    if (!fs.existsSync(shotPath)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'Screenshot not found.' }));
      return;
    }

    try {
      const stat = fs.statSync(shotPath);
      res.writeHead(200, {
        'Content-Type': 'image/png',
        'Content-Length': stat.size,
        'Cache-Control': 'public, max-age=86400'
      });
      fs.createReadStream(shotPath).pipe(res);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: err.message }));
    }
    return;
  }

  // List Stored Debug Screenshots
  if (pathname === '/api/debug/screenshots' && req.method === 'GET') {
    try {
      const shotsDir = getScreenshotsDir();
      const files = fs.existsSync(shotsDir) ? fs.readdirSync(shotsDir).filter(f => f.endsWith('.png')) : [];
      let totalBytes = 0;

      const db = orchestrator.getDb();
      const screenshots = files.map(file => {
        const filePath = path.join(shotsDir, file);
        let stat = { size: 0, mtime: new Date() };
        try { stat = fs.statSync(filePath); } catch (_) {}
        totalBytes += stat.size;

        let leadId = null;
        let company = null;
        let website = null;
        const match = file.match(/^lead_(\d+)_/);
        if (match) {
          leadId = parseInt(match[1], 10);
          try {
            const row = db.prepare('SELECT company_name, website FROM leads WHERE id = ?').get(leadId);
            if (row) {
              company = row.company_name;
              website = row.website;
            }
          } catch (_) {}
        }

        const sizeKb = Number((stat.size / 1024).toFixed(1));
        const sizeFormatted = sizeKb >= 1024 ? `${(sizeKb / 1024).toFixed(2)} MB` : `${sizeKb} KB`;

        return {
          filename: file,
          leadId,
          company,
          website,
          sizeBytes: stat.size,
          sizeFormatted,
          createdAt: stat.mtime ? stat.mtime.toISOString() : null,
          url: `/api/debug/screenshot/${encodeURIComponent(file)}`
        };
      }).sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));

      const totalKb = Number((totalBytes / 1024).toFixed(1));
      const totalFormatted = totalKb >= 1024 ? `${(totalKb / 1024).toFixed(2)} MB` : `${totalKb} KB`;

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        success: true,
        count: screenshots.length,
        totalBytes,
        totalFormatted,
        screenshots
      }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: err.message }));
    }
    return;
  }

  // Delete Individual Debug Screenshot
  if (pathname.startsWith('/api/debug/screenshot/') && req.method === 'DELETE') {
    const rawFile = pathname.replace('/api/debug/screenshot/', '');
    const filename = path.basename(rawFile);
    try {
      const shotPath = path.join(getScreenshotsDir(), filename);
      if (fs.existsSync(shotPath)) {
        fs.unlinkSync(shotPath);
      }
      try {
        const db = orchestrator.getDb();
        db.prepare('UPDATE leads SET debug_screenshot = NULL WHERE debug_screenshot = ?').run(filename);
      } catch (_) {}

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, filename, message: 'Screenshot deleted successfully.' }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: err.message }));
    }
    return;
  }

  // Purge All Debug Screenshots
  if (pathname === '/api/debug/screenshots' && req.method === 'DELETE') {
    try {
      const shotsDir = getScreenshotsDir();
      const files = fs.existsSync(shotsDir) ? fs.readdirSync(shotsDir).filter(f => f.endsWith('.png')) : [];
      let freedBytes = 0;
      let deletedCount = 0;

      for (const file of files) {
        try {
          const filePath = path.join(shotsDir, file);
          const stat = fs.statSync(filePath);
          freedBytes += stat.size;
          fs.unlinkSync(filePath);
          deletedCount++;
        } catch (_) {}
      }

      try {
        const db = orchestrator.getDb();
        db.prepare('UPDATE leads SET debug_screenshot = NULL WHERE debug_screenshot IS NOT NULL').run();
      } catch (_) {}

      const freedKb = Number((freedBytes / 1024).toFixed(1));
      const freedFormatted = freedKb >= 1024 ? `${(freedKb / 1024).toFixed(2)} MB` : `${freedKb} KB`;

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        success: true,
        deletedCount,
        freedBytes,
        freedFormatted,
        message: `Purged ${deletedCount} diagnostic screenshots (${freedFormatted} freed).`
      }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: err.message }));
    }
    return;
  }

  // System Settings (Debug Mode, Concurrency, etc.)
  if (pathname === '/api/settings' && req.method === 'GET') {
    const cfg = readUserConfig();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, settings: cfg.settings || {} }));
    return;
  }

  if (pathname === '/api/settings' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        const cfgPath = getConfigPath();
        const cfg = readUserConfig();
        if (!cfg.settings) cfg.settings = {};
        if (payload.debugMode !== undefined) cfg.settings.debugMode = Boolean(payload.debugMode);
        if (payload.adaptiveMode !== undefined) cfg.settings.adaptiveMode = Boolean(payload.adaptiveMode);
        if (payload.defaultSpeedMode !== undefined) cfg.settings.defaultSpeedMode = payload.defaultSpeedMode;
        if (payload.sandboxMode !== undefined) cfg.settings.sandboxMode = Boolean(payload.sandboxMode);
        if (payload.concurrency !== undefined) cfg.settings.concurrency = Number(payload.concurrency);
        
        fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
        fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, settings: cfg.settings }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }


  // Leads CSV Export
  if (pathname === '/api/leads/export' && req.method === 'GET') {
    const auth = getAuthStatus();
    const limits = getTierLimits(auth.tier);
    if (limits.canExportCsv === false) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        success: false,
        error: `CSV database export is not permitted on ${limits.label} tier. Please upgrade to Pro or Enterprise.`
      }));
      return;
    }

    try {
      const db = orchestrator.getDb();
      const rows = db.prepare("SELECT id, company_name, website, phone, status, notes, created_at FROM leads ORDER BY id ASC").all();

      res.writeHead(200, {
        'Content-Type': 'text/csv',
        'Content-Disposition': 'attachment; filename="lead_machine_export.csv"'
      });

      res.write('ID,Company Name,Website,Phone,Status,Notes,Created At\r\n');
      for (const r of rows) {
        const line = [
          r.id,
          `"${(r.company_name || '').replace(/"/g, '""')}"`,
          `"${(r.website || '').replace(/"/g, '""')}"`,
          `"${(r.phone || '').replace(/"/g, '""')}"`,
          r.status,
          `"${(r.notes || '').replace(/"/g, '""')}"`,
          r.created_at
        ].join(',') + '\r\n';
        res.write(line);
      }
      res.end();
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: err.message }));
    }
    return;
  }


  if (pathname === '/api/import-leads' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body || '{}');
        const rows = payload.leads || [];
        const db = orchestrator.getDb();
        const insertStmt = db.prepare(`
          INSERT OR IGNORE INTO leads (company_name, website, city, state, phone, status, notes)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `);

        let skipped = 0;
        const validRows = [];
        for (const l of rows) {
          if (!l.website || !l.company_name) {
            skipped++;
            continue;
          }
          let web = l.website.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0];
          validRows.push({ ...l, website: web });
        }

        // Check reachability before marking as not_contacted
        const verified = await batchCheckWebsites(validRows, 15);

        let inserted = 0;
        let insertedReachable = 0;
        let insertedUnreachable = 0;

        const tx = db.transaction((leads) => {
          for (const l of leads) {
            const isAlive = l.reachability?.ok;
            const targetStatus = isAlive ? 'not_contacted' : 'unable_to_reach';
            const notes = isAlive ? 'Imported via Lead Machine' : `Imported (Unreachable: ${l.reachability?.reason || 'Dead site'})`;
            const info = insertStmt.run(l.company_name.trim(), l.website, l.city || null, l.state || null, l.phone || null, targetStatus, notes);
            if (info.changes > 0) {
              if (isAlive) insertedReachable++;
              else insertedUnreachable++;
              inserted++;
            } else {
              skipped++;
            }
          }
        });
        tx(verified);

        const newNotContacted = db.prepare("SELECT count(*) as c FROM leads WHERE status = 'not_contacted'").get().c;

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          inserted,
          insertedReachable,
          insertedUnreachable,
          skipped,
          totalNotContacted: newNotContacted
        }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  if (pathname === '/api/verify-reachability' && req.method === 'POST') {
    try {
      const db = orchestrator.getDb();
      const leads = db.prepare("SELECT id, website, notes FROM leads WHERE status = 'not_contacted' LIMIT 500").all();
      const verified = await batchCheckWebsites(leads, 20);

      let markedUnreachable = 0;
      let verifiedReachable = 0;
      const updateStmt = db.prepare("UPDATE leads SET status = 'unable_to_reach', notes = ? WHERE id = ?");

      const tx = db.transaction((items) => {
        for (const it of items) {
          if (!it.reachability?.ok) {
            const reason = it.reachability?.reason || 'Dead domain/404';
            const note = it.notes ? `${it.notes} | Unreachable: ${reason}` : `Unreachable: ${reason}`;
            updateStmt.run(note, it.id);
            markedUnreachable++;
          } else {
            verifiedReachable++;
          }
        }
      });
      tx(verified);

      const remainingNotContacted = db.prepare("SELECT count(*) as c FROM leads WHERE status = 'not_contacted'").get().c;

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        success: true,
        verifiedReachable,
        markedUnreachable,
        totalChecked: leads.length,
        totalNotContacted: remainingNotContacted
      }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: err.message }));
    }
    return;
  }

  if (pathname === '/api/retry-unable' && req.method === 'POST') {
    try {
      const db = orchestrator.getDb();
      const info = db.prepare("UPDATE leads SET status = 'not_contacted', notes = NULL WHERE status = 'unable_to_reach'").run();
      const notContacted = db.prepare("SELECT count(*) as c FROM leads WHERE status = 'not_contacted'").get().c;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, updated: info.changes, totalNotContacted: notContacted }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: err.message }));
    }
    return;
  }

  if (pathname === '/api/extractor-status' && req.method === 'GET') {
    const status = checkExtractorStatus();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, ...status }));
    return;
  }

  if (pathname === '/api/extractor-sync' && req.method === 'POST') {
    try {
      const result = await syncExtractorLeads();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: err.message }));
    }
    return;
  }

  // Static File Serving
  if (pathname === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }

  let filePath = path.join(PUBLIC_DIR, pathname === '/' ? 'index.html' : pathname);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  serveStaticFile(req, res, filePath);
});

// Graceful Engine Shutdown Pipeline
let isShuttingDown = false;
export function shutdownGracefully(code = 0) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log('\n[System] Initiating graceful shutdown of Lead Machine engine...');

  // 1. Broadcast shutdown event and close all SSE streams
  try {
    broadcastSSE({ type: 'server_shutdown', message: 'Engine shutting down cleanly.' });
    for (const client of sseClients) {
      try { client.end(); } catch (_) {}
    }
    sseClients.clear();
  } catch (_) {}

  // 2. Stop orchestrator & child worker processes
  try {
    orchestrator.stop();
  } catch (_) {}

  // 3. Flush and checkpoint SQLite database, releasing all locks
  try {
    orchestrator.closeDb();
  } catch (_) {}

  // 4. Remove active port file
  try {
    const portFile = getPortFilePath();
    if (fs.existsSync(portFile)) fs.unlinkSync(portFile);
  } catch (_) {}

  // 5. Close HTTP server
  try {
    server.close();
  } catch (_) {}

  console.log('[System] All resources released cleanly. Goodbye!\n');
  setTimeout(() => process.exit(code), 150);
}

// Graceful Engine Restart Pipeline
let isRestarting = false;
export async function restartGracefully() {
  if (isRestarting || isShuttingDown) return;
  isRestarting = true;
  console.log('\n[System] Initiating graceful restart of Lead Machine engine...');

  // 1. Broadcast restart event and close all SSE streams
  try {
    broadcastSSE({ type: 'server_restarting', message: 'Engine restarting cleanly.' });
    for (const client of sseClients) {
      try { client.end(); } catch (_) {}
    }
    sseClients.clear();
  } catch (_) {}

  // 2. Stop orchestrator & child worker processes
  try {
    orchestrator.stop();
  } catch (_) {}

  // 3. Flush and checkpoint SQLite database, releasing all locks
  try {
    orchestrator.closeDb();
  } catch (_) {}

  // 4. Remove active port file so replacement process can claim cleanly
  try {
    const portFile = getPortFilePath();
    if (fs.existsSync(portFile)) fs.unlinkSync(portFile);
  } catch (_) {}

  // 5. Close HTTP server
  try {
    server.close();
  } catch (_) {}

  // 6. Respawn replacement engine process
  try {
    console.log('[System] Spawning replacement Lead Machine engine...');
    if (process.platform === 'win32') {
      const { exec } = await import('child_process');
      exec(`cmd.exe /c start "" "${process.execPath}" --max-old-space-size=384 --dns-result-order=ipv4first "${process.argv[1]}"`, {
        cwd: path.dirname(process.argv[1]),
        windowsHide: false
      });
    } else {
      const { spawn } = await import('child_process');
      const child = spawn(process.execPath, ['--max-old-space-size=384', '--dns-result-order=ipv4first', process.argv[1]], {
        detached: true,
        stdio: 'ignore',
        cwd: path.dirname(process.argv[1])
      });
      child.unref();
    }
    console.log('[System] Replacement engine process spawned successfully.');
  } catch (spawnErr) {
    console.error('[System] Failed to restart process:', spawnErr.message);
  }

  setTimeout(() => process.exit(0), 200);
}

// Hook process signals for clean shutdown
process.on('SIGINT', () => shutdownGracefully(0));
process.on('SIGTERM', () => shutdownGracefully(0));
process.on('exit', () => {
  try {
    const portFile = getPortFilePath();
    if (fs.existsSync(portFile)) fs.unlinkSync(portFile);
  } catch (_) {}
  try { orchestrator.closeDb(); } catch (_) {}
});

// Interactive terminal key handling: allow typing 'q', 'exit', 'r', or 'restart'
if (process.stdin && process.stdin.isTTY) {
  try {
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      const input = (chunk || '').toString().trim().toLowerCase();
      if (input === 'q' || input === 'exit' || input === 'quit') {
        shutdownGracefully(0);
      } else if (input === 'r' || input === 'restart') {
        restartGracefully();
      }
    });
  } catch (_) {}
}

// Start background license heartbeat check
try {
  startLicenseHeartbeat((reason) => {
    broadcastSSE({ type: 'auth_revoked', reason: reason || 'License suspended by administrator' });
  });
} catch (_) {}

function bindServerWithFallback(srv, initialPort, maxAttempts = 10) {
  let currentPort = initialPort;
  let attempts = 0;

  function tryPort() {
    srv.once('error', (err) => {
      if (err.code === 'EADDRINUSE' && attempts < maxAttempts) {
        console.warn(`[Server] Port ${currentPort} in use by another session. Trying port ${currentPort + 1}...`);
        currentPort++;
        attempts++;
        tryPort();
      } else {
        console.error(`[Server] Failed to bind server:`, err.message);
        process.exit(1);
      }
    });

    srv.listen(currentPort, async () => {
      // Record active port to user's private port file
      try {
        const portFile = getPortFilePath();
        fs.mkdirSync(path.dirname(portFile), { recursive: true });
        fs.writeFileSync(portFile, String(currentPort), 'utf8');
      } catch (_) {}

      console.log(`======================================================`);
      console.log(`🚀 LEAD MACHINE DASHBOARD ONLINE`);
      console.log(`📍 Web Interface: http://localhost:${currentPort}`);
      console.log(`⚡ Low-RAM Optimized Engine (384MB heap bound)`);
      console.log(`⌨️  Press 'q' or 'Ctrl+C' to exit cleanly`);
      console.log(`======================================================\n`);

      // Native instant browser launch
      if (process.env.LEADMACHINE_NO_BROWSER !== '1') {
        const url = `http://localhost:${currentPort}`;
        try {
          if (process.platform === 'win32') {
            const { exec } = await import('child_process');
            exec(`powershell.exe -NoProfile -Command "Start-Process '${url}'"`, (err) => {
              if (err) {
                exec(`cmd.exe /c start "" "${url}"`);
              }
            });
          } else if (process.platform === 'darwin') {
            const { exec } = await import('child_process');
            exec(`open "${url}"`);
          } else {
            const { exec } = await import('child_process');
            exec(`xdg-open "${url}"`);
          }
        } catch (_) {}
      }
    });
  }

  tryPort();
}

bindServerWithFallback(server, PORT);
