
const http = require('http');
const { Pool } = require('pg');

const PORT = Number(process.env.PORT) || 3000;
const API_KEY = process.env.PR_SOCIAL_API_KEY;
const API_BASE = 'https://api.pr.social/api/v1';
const DEFAULT_ACCOUNT = normalizeUsername(process.env.INSTAGRAM_USERNAME || 'mihkwelyrfds');
const SECOND_ACCOUNT = 'nomenjanaharyht';

function normalizeUsername(value) {
  return String(value || '').trim().replace(/^@/, '').toLowerCase();
}

function validUsername(value) {
  return /^[a-z0-9._]{1,30}$/.test(normalizeUsername(value));
}

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is missing');
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});

pool.on('error', (error) => {
  console.error('POSTGRESQL POOL ERROR:', error);
});

async function initDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS tasks (
      order_id TEXT PRIMARY KEY,
      service_id INTEGER,
      account_identity TEXT,
      reward NUMERIC(18,8) DEFAULT 0,
      status TEXT DEFAULT 'received',
      raw_data JSONB,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  await pool.query(`
    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS account_identity TEXT
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS gains (
      id BIGSERIAL PRIMARY KEY,
      order_id TEXT UNIQUE NOT NULL,
      amount NUMERIC(18,8) NOT NULL,
      source TEXT DEFAULT 'PR Social',
      earned_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS managed_accounts (
      username TEXT PRIMARY KEY,
      platform TEXT NOT NULL DEFAULT 'instagram',
      account_status TEXT NOT NULL DEFAULT 'configured',
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  await pool.query(`CREATE INDEX IF NOT EXISTS idx_tasks_account ON tasks(account_identity)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_tasks_created ON tasks(created_at DESC)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_gains_earned ON gains(earned_at DESC)`);

  await registerLocalAccount(DEFAULT_ACCOUNT);
  await registerLocalAccount(SECOND_ACCOUNT);
  console.log('POSTGRESQL TABLES READY');
}

async function registerLocalAccount(username) {
  const account = normalizeUsername(username);
  if (!validUsername(account)) throw new Error('invalid_instagram_username');
  await pool.query(`
    INSERT INTO managed_accounts (username)
    VALUES ($1)
    ON CONFLICT (username) DO UPDATE SET updated_at = NOW()
  `, [account]);
}

function resolveAccount(value) {
  const account = normalizeUsername(value || DEFAULT_ACCOUNT);
  if (!validUsername(account)) throw new Error('invalid_instagram_username');
  return account;
}

async function prSocial(path, method = 'GET', body = null) {
  if (!API_KEY) throw new Error('PR_SOCIAL_API_KEY_missing');

  const url = new URL(API_BASE + path);
  url.searchParams.set('api_token', API_KEY);

  const options = {
    method,
    headers: { 'Content-Type': 'application/json' }
  };
  if (body !== null) options.body = JSON.stringify(body);

  console.log('PR SOCIAL REQUEST:', method, path);
  const response = await fetch(url, options);
  const responseText = await response.text();
  let data;

  try {
    data = responseText ? JSON.parse(responseText) : {};
  } catch (_error) {
    data = { error: 'invalid_api_response', details: responseText };
  }

  console.log('PR SOCIAL STATUS:', response.status);
  if (!response.ok) {
    console.error('PR SOCIAL ERROR:', JSON.stringify(data));
    const error = new Error('PR_SOCIAL_HTTP_' + response.status);
    error.statusCode = 502;
    throw error;
  }
  return data;
}

function send(res, status, data) {
  if (res.writableEnded) return;
  res.writeHead(status);
  res.end(JSON.stringify(data));
}

async function readBody(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 1000000) throw new Error('body_too_large');
  }
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch (_error) {
    throw new Error('invalid_json_body');
  }
}

function validId(value) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0;
}

function extractOrders(data) {
  const found = [];
  const visited = new Set();

  function walk(value) {
    if (!value || typeof value !== 'object' || visited.has(value)) return;
    visited.add(value);

    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }

    const orderId = value.order_id ?? value.orderId ?? value.task_id ?? value.taskId;
    if (orderId !== undefined && orderId !== null) found.push(value);

    for (const child of Object.values(value)) {
      if (child && typeof child === 'object') walk(child);
    }
  }

  walk(data);
  const unique = new Map();
  for (const order of found) {
    const id = String(order.order_id ?? order.orderId ?? order.task_id ?? order.taskId);
    unique.set(id, order);
  }
  return Array.from(unique.values());
}

function getReward(order) {
  const number = Number(order.reward ?? order.amount ?? order.price ?? 0);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

async function saveOrders(data, serviceId, account) {
  const orders = extractOrders(data);
  for (const order of orders) {
    const orderId = String(order.order_id ?? order.orderId ?? order.task_id ?? order.taskId);
    await pool.query(`
      INSERT INTO tasks (order_id, service_id, account_identity, reward, raw_data)
      VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (order_id) DO UPDATE SET
        service_id = COALESCE(EXCLUDED.service_id, tasks.service_id),
        account_identity = COALESCE(tasks.account_identity, EXCLUDED.account_identity),
        reward = CASE WHEN EXCLUDED.reward > 0 THEN EXCLUDED.reward ELSE tasks.reward END,
        raw_data = EXCLUDED.raw_data,
        updated_at = NOW()
    `, [orderId, serviceId, account, getReward(order), JSON.stringify(order)]);
  }
  console.log('TASKS SAVED:', orders.length, 'ACCOUNT:', account);
  return orders.length;
}

async function updateTaskStatus(orderId, status) {
  await pool.query(`
    UPDATE tasks SET status = $1, updated_at = NOW() WHERE order_id = $2
  `, [status, String(orderId)]);
}

async function recordGain(orderId) {
  const result = await pool.query('SELECT reward FROM tasks WHERE order_id = $1', [String(orderId)]);
  if (!result.rows.length) return false;
  const amount = Number(result.rows[0].reward);
  if (!Number.isFinite(amount) || amount <= 0) return false;

  const inserted = await pool.query(`
    INSERT INTO gains (order_id, amount)
    VALUES ($1, $2)
    ON CONFLICT (order_id) DO NOTHING
    RETURNING id
  `, [String(orderId), amount]);
  return inserted.rowCount > 0;
}

function findStatus(data) {
  const visited = new Set();
  function walk(value) {
    if (!value || typeof value !== 'object' || visited.has(value)) return '';
    visited.add(value);
    if (typeof value.status === 'string' && value.status.trim()) return value.status;
    if (typeof value.state === 'string' && value.state.trim()) return value.state;
    const values = Array.isArray(value) ? value : Object.values(value);
    for (const child of values) {
      const status = walk(child);
      if (status) return status;
    }
    return '';
  }
  return walk(data);
}

function isCompleted(status) {
  return ['completed', 'success', 'approved', 'done', 'finished']
    .includes(String(status).toLowerCase());
}

const server = http.createServer(async (req, res) => {
  console.log('REQUEST:', req.method, req.url);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  try {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;

    if (path === '/health' && req.method === 'GET') {
      const db = await pool.query('SELECT NOW() AS database_time');
      return send(res, 200, {
        ok: true,
        platform: 'PR Social',
        server: 'PR Task Assistant',
        database: 'connected',
        database_time: db.rows[0].database_time
      });
    }

    if (path === '/api/services' && req.method === 'GET') {
      return send(res, 200, await prSocial('/services'));
    }

    if (path === '/api/accounts' && req.method === 'GET') {
      const params = new URLSearchParams({
        platform: url.searchParams.get('platform') || 'instagram',
        page: url.searchParams.get('page') || '1',
        limit: url.searchParams.get('limit') || '100'
      });
      return send(res, 200, await prSocial('/accounts?' + params.toString()));
    }

    if (path === '/api/accounts/managed' && req.method === 'GET') {
      const result = await pool.query(`
        SELECT username, platform, account_status, created_at, updated_at
        FROM managed_accounts ORDER BY created_at ASC
      `);
      return send(res, 200, { ok: true, total: result.rowCount, accounts: result.rows });
    }

    if ((path === '/api/accounts/add' || path === '/api/accounts/recheck') && req.method === 'POST') {
      const body = await readBody(req);
      const username = resolveAccount(body.username);
      const data = await prSocial('/accounts/add', 'POST', {
        platform: 'instagram',
        usernames: [username]
      });
      await registerLocalAccount(username);
      return send(res, 200, { ok: true, username, result: data });
    }

    if (path === '/api/accounts/confirm' && req.method === 'GET') {
      const username = resolveAccount(url.searchParams.get('username'));
      const params = new URLSearchParams({ usernames: username });
      if (url.searchParams.get('post') === '1') params.set('post', '1');
      return send(res, 200, await prSocial('/accounts/confirm?' + params.toString()));
    }

    if (path === '/api/accounts/limits' && req.method === 'GET') {
      const username = resolveAccount(url.searchParams.get('username'));
      return send(res, 200, await prSocial('/accounts/limits?usernames=' + encodeURIComponent(username)));
    }

    if (path === '/api/orders' && req.method === 'POST') {
      const body = await readBody(req);
      const serviceId = Number(body.service_id);
      const count = Math.min(200, Math.max(1, Number(body.count) || 1));
      const account = resolveAccount(body.account_identity);
      if (!validId(serviceId)) return send(res, 400, { error: 'invalid_service_id' });

      // The original PR Social getOrders payload is retained; account_identity is used for local attribution.
      const data = await prSocial('/getOrders', 'POST', { service_id: serviceId, count });
      await saveOrders(data, serviceId, account);
      return send(res, 200, data);
    }

    if (path === '/api/order/single' && req.method === 'POST') {
      const body = await readBody(req);
      const serviceId = Number(body.service_id);
      const account = resolveAccount(body.account_identity);
      if (!validId(serviceId)) return send(res, 400, { error: 'invalid_service_id' });
      const params = new URLSearchParams({ service_id: String(serviceId), account_identity: account });
      const data = await prSocial('/getOrder?' + params.toString());
      await saveOrders(data, serviceId, account);
      return send(res, 200, data);
    }

    if (path === '/api/check' && req.method === 'POST') {
      const body = await readBody(req);
      const orderId = body.order_id;
      const account = resolveAccount(body.account_identity);
      if (orderId === undefined || orderId === null || String(orderId).trim() === '') {
        return send(res, 400, { error: 'invalid_order_id' });
      }
      const params = new URLSearchParams({ order_id: String(orderId), account_identity: account });
      const data = await prSocial('/check?' + params.toString());
      const status = findStatus(data);
      if (status) {
        await updateTaskStatus(orderId, status);
        if (isCompleted(status)) await recordGain(orderId);
      }
      return send(res, 200, data);
    }

    if (path === '/api/report' && req.method === 'POST') {
      const body = await readBody(req);
      if (!Array.isArray(body.reports) || body.reports.length === 0) {
        return send(res, 400, { error: 'reports_required' });
      }
const http = require('http');
const { Pool } = require('pg');

const PORT = Number(process.env.PORT) || 3000;
const API_KEY = process.env.PR_SOCIAL_API_KEY;
const API_BASE = 'https://api.pr.social/api/v1';

function normalizeUsername(value) {
  return String(value || '')
    .trim()
    .replace(/^@/, '')
    .toLowerCase();
}

function validUsername(value) {
  return /^[a-zA-Z0-9._]{1,30}$/.test(value);
}

const DEFAULT_ACCOUNT = normalizeUsername(
  process.env.INSTAGRAM_USERNAME || 'mihkwelyrfds'
);

const SECOND_ACCOUNT = 'nomenjanaharyht';

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is missing');
  process.exit(1);
}

if (!API_KEY) {
  console.error('PR_SOCIAL_API_KEY is missing');
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});

pool.on('error', (err) => {
  console.error('DATABASE POOL ERROR:', err.message);
});

async function initDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS tasks (
      order_id TEXT PRIMARY KEY,
      service_id TEXT,
      account_identity TEXT,
      reward NUMERIC DEFAULT 0,
      status TEXT DEFAULT 'pending',
      raw_data JSONB,
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW()
    )
  `);

  await pool.query(`
    ALTER TABLE tasks
    ADD COLUMN IF NOT EXISTS account_identity TEXT
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS gains (
      id SERIAL PRIMARY KEY,
      order_id TEXT UNIQUE,
      account_identity TEXT,
      reward NUMERIC DEFAULT 0,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS managed_accounts (
      id SERIAL PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      platform TEXT DEFAULT 'instagram',
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_tasks_account
    ON tasks(account_identity)
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_tasks_status
    ON tasks(status)
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_gains_account
    ON gains(account_identity)
  `);

  await registerLocalAccount(DEFAULT_ACCOUNT);
  await registerLocalAccount(SECOND_ACCOUNT);

  console.log('DATABASE INITIALIZED');
}

async function registerLocalAccount(username) {
  const normalized = normalizeUsername(username);

  if (!validUsername(normalized)) {
    throw new Error('Invalid Instagram username: ' + username);
  }

  await pool.query(
    `INSERT INTO managed_accounts (username, platform)
     VALUES ($1, 'instagram')
     ON CONFLICT (username) DO NOTHING`,
    [normalized]
  );
}

async function resolveAccount(username) {
  const normalized = normalizeUsername(username || DEFAULT_ACCOUNT);

  if (!validUsername(normalized)) {
    throw new Error('Invalid account_identity');
  }

  const result = await pool.query(
    'SELECT username FROM managed_accounts WHERE username = $1',
    [normalized]
  );

  if (result.rowCount === 0) {
    throw new Error('Account not registered: ' + normalized);
  }

  return normalized;
}

async function prSocial(path, method = 'GET', body = null) {
  const separator = path.includes('?') ? '&' : '?';
  const url = `${API_BASE}${path}${separator}api_token=${encodeURIComponent(API_KEY)}`;

  const options = {
    method,
    headers: {
      'Accept': 'application/json',
      'Content-Type': 'application/json'
    }
  };

  if (body !== null) {
    options.body = JSON.stringify(body);
  }

  console.log('PR SOCIAL REQUEST:', method, path);

  if (body !== null) {
    console.log('PR SOCIAL BODY:', JSON.stringify(body));
  }

  const response = await fetch(url, options);
  const responseText = await response.text();

  console.log('PR SOCIAL STATUS:', response.status);

  // Afficher la réponse réelle de /getOrders dans les logs Render
  if (path.split('?')[0] === '/getOrders') {
    console.log(
      'PR SOCIAL RESPONSE:',
      responseText.slice(0, 12000)
    );
  }

  let data;

  try {
    data = responseText ? JSON.parse(responseText) : {};
  } catch (err) {
    console.error('PR SOCIAL INVALID JSON:', responseText.slice(0, 3000));
    throw new Error('PR Social returned invalid JSON');
  }

  if (!response.ok) {
    console.error('PR SOCIAL ERROR:', JSON.stringify(data));
    throw new Error(
      data.message || data.error || `PR Social HTTP ${response.status}`
    );
  }

  return data;
}

function send(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization'
  });

  res.end(JSON.stringify(data));
}

async function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let size = 0;

    req.on('data', chunk => {
      size += chunk.length;

      if (size > 1024 * 1024) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }

      raw += chunk.toString();
    });

    req.on('end', () => {
      if (!raw.trim()) {
        resolve({});
        return;
      }

      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error('Invalid JSON body'));
      }
    });

    req.on('error', reject);
  });
}

function validId(value) {
  return value !== undefined &&
    value !== null &&
    String(value).trim() !== '';
}

function extractOrders(data) {
  const found = [];
  const seen = new Set();

  function walk(value) {
    if (!value) return;

    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }

    if (typeof value !== 'object') return;

    const orderId =
      value.order_id ??
      value.orderId ??
      value.task_id ??
      value.taskId;

    if (validId(orderId)) {
      const id = String(orderId);

      if (!seen.has(id)) {
        seen.add(id);
        found.push(value);
      }
    }

    for (const key of Object.keys(value)) {
      if (typeof value[key] === 'object' && value[key] !== null) {
        walk(value[key]);
      }
    }
  }

  walk(data);
  return found;
}

function getReward(order) {
  const possible = [
    order.reward,
    order.amount,
    order.price,
    order.charge,
    order.earning,
    order.rate
  ];

  for (const value of possible) {
    const number = Number(value);

    if (Number.isFinite(number) && number > 0) {
      return number;
    }
  }

  return 0;
}

async function saveOrders(orders, serviceId, accountIdentity) {
  let saved = 0;

  for (const order of orders) {
    const orderId =
      order.order_id ??
      order.orderId ??
      order.task_id ??
      order.taskId;

    if (!validId(orderId)) continue;

    const reward = getReward(order);

    await pool.query(
      `INSERT INTO tasks
       (order_id, service_id, account_identity, reward, status, raw_data)
       VALUES ($1, $2, $3, $4, 'pending', $5)
       ON CONFLICT (order_id)
       DO UPDATE SET
         service_id = EXCLUDED.service_id,
         account_identity = EXCLUDED.account_identity,
         reward = EXCLUDED.reward,
         raw_data = EXCLUDED.raw_data,
         updated_at = NOW()`,
      [
        String(orderId),
        String(serviceId || ''),
        accountIdentity,
        reward,
        JSON.stringify(order)
      ]
    );

    saved++;
  }

  console.log(
    'TASKS SAVED:',
    saved,
    'ACCOUNT:',
    accountIdentity
  );

  return saved;
           }
      async function updateTaskStatus(orderId, status) {
  await pool.query(
    `UPDATE tasks
     SET status = $2, updated_at = NOW()
     WHERE order_id = $1`,
    [String(orderId), String(status)]
  );
}

async function recordGain(orderId, accountIdentity, reward) {
  const amount = Number(reward) || 0;

  if (amount <= 0) return false;

  const result = await pool.query(
    `INSERT INTO gains (order_id, account_identity, reward)
     VALUES ($1, $2, $3)
     ON CONFLICT (order_id) DO NOTHING
     RETURNING id`,
    [String(orderId), accountIdentity, amount]
  );

  return result.rowCount > 0;
}

function findStatus(data) {
  if (!data || typeof data !== 'object') return null;

  if (Array.isArray(data)) {
    for (const item of data) {
      const result = findStatus(item);
      if (result !== null) return result;
    }
    return null;
  }

  const possible = [
    data.status,
    data.order_status,
    data.task_status,
    data.state
  ];

  for (const value of possible) {
    if (typeof value === 'string' || typeof value === 'number') {
      return String(value).toLowerCase();
    }
  }

  for (const key of Object.keys(data)) {
    if (data[key] && typeof data[key] === 'object') {
      const result = findStatus(data[key]);
      if (result !== null) return result;
    }
  }

  return null;
}

function isCompleted(status) {
  const value = String(status || '').toLowerCase();

  return [
    'completed',
    'complete',
    'success',
    'successful',
    'done',
    'finished',
    'approved'
  ].includes(value);
}

function getQueryAccount(url) {
  return normalizeUsername(
    url.searchParams.get('username') ||
    url.searchParams.get('account_identity') ||
    DEFAULT_ACCOUNT
  );
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    send(res, 200, { ok: true });
    return;
  }

  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const path = url.pathname;

  try {

    // HEALTH CHECK
    if (req.method === 'GET' && path === '/health') {
      send(res, 200, {
        ok: true,
        service: 'PR TASK ASSISTANT',
        database: 'connected',
        timestamp: new Date().toISOString()
      });
      return;
    }

    // SERVICES
    if (req.method === 'GET' && path === '/api/services') {
      const data = await prSocial('/services');
      send(res, 200, data);
      return;
    }

    // ACCOUNTS LIST
    if (req.method === 'GET' && path === '/api/accounts') {
      const platform = url.searchParams.get('platform') || 'instagram';
      const page = Number(url.searchParams.get('page')) || 1;
      const limit = Number(url.searchParams.get('limit')) || 100;

      const data = await prSocial(
        `/accounts?platform=${encodeURIComponent(platform)}&page=${page}&limit=${limit}`
      );

      send(res, 200, data);
      return;
    }

    // LOCAL MANAGED ACCOUNTS
    if (req.method === 'GET' && path === '/api/accounts/managed') {
      const result = await pool.query(
        `SELECT username, platform, created_at
         FROM managed_accounts
         ORDER BY created_at ASC`
      );

      send(res, 200, {
        ok: true,
        accounts: result.rows
      });
      return;
    }

    // ADD OR RECHECK ACCOUNT
    if (
      req.method === 'POST' &&
      (path === '/api/accounts/add' || path === '/api/accounts/recheck')
    ) {
      const body = await readBody(req);
      const username = normalizeUsername(body.username);

      if (!validUsername(username)) {
        send(res, 400, {
          ok: false,
          error: 'invalid_username'
        });
        return;
      }

      const data = await prSocial('/accounts/add', 'POST', {
        platform: 'instagram',
        usernames: [username]
      });

      await registerLocalAccount(username);

      send(res, 200, {
        ok: true,
        username,
        result: data
      });
      return;
    }

    // CONFIRM ACCOUNT
    if (req.method === 'GET' && path === '/api/accounts/confirm') {
      const username = getQueryAccount(url);
      const post = url.searchParams.get('post') === '1';

      if (!validUsername(username)) {
        send(res, 400, { ok: false, error: 'invalid_username' });
        return;
      }

      const suffix = post ? '&post=1' : '';
      const data = await prSocial(
        `/accounts/confirm?username=${encodeURIComponent(username)}${suffix}`
      );

      send(res, 200, data);
      return;
    }

    // ACCOUNT LIMITS
    if (req.method === 'GET' && path === '/api/accounts/limits') {
      const username = getQueryAccount(url);

      if (!validUsername(username)) {
        send(res, 400, { ok: false, error: 'invalid_username' });
        return;
      }

      const data = await prSocial(
        `/accounts/limits?username=${encodeURIComponent(username)}`
      );

      send(res, 200, data);
      return;
          }
    // GET ORDERS
    if (req.method === 'POST' && path === '/api/orders') {
      const body = await readBody(req);

      const serviceId = body.service_id;
      const count = Math.min(
        200,
        Math.max(1, Number(body.count) || 1)
      );

      const accountIdentity = await resolveAccount(
        body.account_identity || DEFAULT_ACCOUNT
      );

      if (!validId(serviceId)) {
        send(res, 400, {
          ok: false,
          error: 'service_id_required'
        });
        return;
      }

      // account_identity is used for local attribution.
      // It is NOT sent to PR Social /getOrders.
      const data = await prSocial('/getOrders', 'POST', {
        service_id: serviceId,
        count
      });

      const orders = extractOrders(data);

      const saved = await saveOrders(
        orders,
        serviceId,
        accountIdentity
      );

      send(res, 200, {
        ok: true,
        account_identity: accountIdentity,
        received: orders.length,
        saved,
        data
      });
      return;
    }

    // GET SINGLE ORDER
    if (req.method === 'POST' && path === '/api/order/single') {
      const body = await readBody(req);

      const serviceId = body.service_id;
      const accountIdentity = await resolveAccount(
        body.account_identity || DEFAULT_ACCOUNT
      );

      if (!validId(serviceId)) {
        send(res, 400, {
          ok: false,
          error: 'service_id_required'
        });
        return;
      }

      const data = await prSocial(
        `/getOrder?service_id=${encodeURIComponent(serviceId)}&account_identity=${encodeURIComponent(accountIdentity)}`
      );

      send(res, 200, {
        ok: true,
        account_identity: accountIdentity,
        data
      });
      return;
    }

    // CHECK ORDER
    if (req.method === 'POST' && path === '/api/check') {
      const body = await readBody(req);

      if (!validId(body.order_id)) {
        send(res, 400, {
          ok: false,
          error: 'order_id_required'
        });
        return;
      }

      const result = await pool.query(
        'SELECT * FROM tasks WHERE order_id = $1',
        [String(body.order_id)]
      );

      if (result.rowCount === 0) {
        send(res, 404, {
          ok: false,
          error: 'task_not_found'
        });
        return;
      }

      const task = result.rows[0];
      const accountIdentity = await resolveAccount(
        body.account_identity || task.account_identity || DEFAULT_ACCOUNT
      );

      const data = await prSocial(
        `/check?order_id=${encodeURIComponent(body.order_id)}&account_identity=${encodeURIComponent(accountIdentity)}`
      );

      const status = findStatus(data) || 'unknown';

      await updateTaskStatus(body.order_id, status);

      let gainRecorded = false;

      if (isCompleted(status)) {
        gainRecorded = await recordGain(
          body.order_id,
          accountIdentity,
          task.reward
        );
      }

      send(res, 200, {
        ok: true,
        order_id: String(body.order_id),
        account_identity: accountIdentity,
        status,
        completed: isCompleted(status),
        gain_recorded: gainRecorded,
        data
      });
      return;
    }

    // REPORT ORDER
    if (req.method === 'POST' && path === '/api/report') {
      const body = await readBody(req);

      if (!validId(body.order_id)) {
        send(res, 400, {
          ok: false,
          error: 'order_id_required'
        });
        return;
      }

      const accountIdentity = await resolveAccount(
        body.account_identity || DEFAULT_ACCOUNT
      );

      const reportBody = {
        order_id: body.order_id,
        account_identity: accountIdentity
      };

      if (body.reason) {
        reportBody.reason = body.reason;
      }

      if (body.message) {
        reportBody.message = body.message;
      }

      const data = await prSocial(
        '/report',
        'POST',
        reportBody
      );

      await updateTaskStatus(body.order_id, 'reported');

      send(res, 200, {
        ok: true,
        data
      });
      return;
    }

    // IGNORE ORDER
    if (req.method === 'POST' && path === '/api/ignore') {
      const body = await readBody(req);

      if (!validId(body.order_id)) {
        send(res, 400, {
          ok: false,
          error: 'order_id_required'
        });
        return;
      }

      const accountIdentity = await resolveAccount(
        body.account_identity || DEFAULT_ACCOUNT
      );

      const data = await prSocial(
        `/ignore?order_id=${encodeURIComponent(body.order_id)}&account_identity=${encodeURIComponent(accountIdentity)}`
      );

      await updateTaskStatus(body.order_id, 'ignored');

      send(res, 200, {
        ok: true,
        data
      });
      return;
    }

    // TASK HISTORY
    if (req.method === 'GET' && path === '/api/history/tasks') {
      const account = url.searchParams.get('account_identity');

      let result;

      if (account) {
        const username = await resolveAccount(account);

        result = await pool.query(
          `SELECT *
           FROM tasks
           WHERE account_identity = $1
           ORDER BY created_at DESC`,
          [username]
        );
      } else {
        result = await pool.query(
          `SELECT *
           FROM tasks
           ORDER BY created_at DESC`
        );
      }

      send(res, 200, {
        ok: true,
        total: result.rowCount,
        tasks: result.rows
      });
      return;
    }

    // GAINS HISTORY
    if (req.method === 'GET' && path === '/api/history/gains') {
      const account = url.searchParams.get('account_identity');

      let result;

      if (account) {
        const username = await resolveAccount(account);

        result = await pool.query(
          `SELECT *
           FROM gains
           WHERE account_identity = $1
           ORDER BY created_at DESC`,
          [username]
        );
      } else {
        result = await pool.query(
          `SELECT *
           FROM gains
           ORDER BY created_at DESC`
        );
      }

      send(res, 200, {
        ok: true,
        total: result.rowCount,
        gains: result.rows
      });
      return;
    }

    // STATISTICS
    if (req.method === 'GET' && path === '/api/history/stats') {
      const account = url.searchParams.get('account_identity');

      let taskStats;
      let gainStats;

      if (account) {
        const username = await resolveAccount(account);

        taskStats = await pool.query(
          `SELECT
             COUNT(*)::int AS total_tasks,
             COUNT(*) FILTER (
               WHERE LOWER(status) IN (
                 'completed',
                 'complete',
                 'success',
                 'successful',
                 'done',
                 'finished',
                 'approved'
               )
             )::int AS completed_tasks,
             COUNT(*) FILTER (
               WHERE LOWER(status) = 'pending'
             )::int AS pending_tasks
           FROM tasks
           WHERE account_identity = $1`,
          [username]
        );

        gainStats = await pool.query(
          `SELECT COALESCE(SUM(reward), 0)::numeric AS total_gains
           FROM gains
           WHERE account_identity = $1`,
          [username]
        );
      } else {
        taskStats = await pool.query(
          `SELECT
             COUNT(*)::int AS total_tasks,
             COUNT(*) FILTER (
               WHERE LOWER(status) IN (
                 'completed',
                 'complete',
                 'success',
                 'successful',
                 'done',
                 'finished',
                 'approved'
               )
             )::int AS completed_tasks,
             COUNT(*) FILTER (
               WHERE LOWER(status) = 'pending'
             )::int AS pending_tasks
           FROM tasks`
        );

        gainStats = await pool.query(
          `SELECT COALESCE(SUM(reward), 0)::numeric AS total_gains
           FROM gains`
        );
      }

      send(res, 200, {
        ok: true,
        account_identity: account || 'all',
        total_tasks: taskStats.rows[0].total_tasks,
        completed_tasks: taskStats.rows[0].completed_tasks,
        pending_tasks: taskStats.rows[0].pending_tasks,
        total_gains: Number(gainStats.rows[0].total_gains)
      });
      return;
    }

    // ROUTE NOT FOUND
    send(res, 404, {
      ok: false,
      error: 'route_not_found',
      path
    });

  } catch (err) {
    console.error('SERVER ERROR:', err);

    send(res, 500, {
      ok: false,
      error: 'server_error',
      message: err.message
    });
  }
});

// GRACEFUL SHUTDOWN
async function shutdown(signal) {
  console.log(`${signal} RECEIVED. SHUTTING DOWN...`);

  server.close(async () => {
    try {
      await pool.end();
      console.log('DATABASE CONNECTION CLOSED');
      process.exit(0);
    } catch (err) {
      console.error('SHUTDOWN ERROR:', err);
      process.exit(1);
    }
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// START SERVER
initDatabase()
  .then(() => {
    server.listen(PORT, () => {
      console.log(`SERVER RUNNING ON PORT ${PORT}`);
      console.log('DEFAULT ACCOUNT:', DEFAULT_ACCOUNT);
      console.log('SECOND ACCOUNT:', SECOND_ACCOUNT);
    });
  })
  .catch(err => {
    console.error('DATABASE INITIALIZATION FAILED:', err);
    process.exit(1);
  });
