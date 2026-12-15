const http = require('http');
const { Pool } = require('pg');

const PORT = Number(process.env.PORT) || 3000;
const API_KEY = process.env.PR_SOCIAL_API_KEY;
const API_BASE = 'https://api.pr.social/api/v1';

function normalizeUsername(value) {
  return String(value || '').trim().replace(/^@/, '').toLowerCase();
}

function validUsername(value) {
  return /^[a-zA-Z0-9._]{1,30}$/.test(value);
}

const DEFAULT_ACCOUNT = normalizeUsername(
  process.env.INSTAGRAM_USERNAME || 'mihkwelyrfds'
);

const SECOND_ACCOUNT = 'nomenjanaharyht';

if (!process.env.DATABASE_URL) {
  console.error('ERROR: DATABASE_URL is missing');
  process.exit(1);
}

if (!API_KEY) {
  console.error('ERROR: PR_SOCIAL_API_KEY is missing');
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
  console.error('DATABASE ERROR:', err.message);
});

// ==========================================
// DATABASE
// ==========================================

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

  // Migrate existing gains tables created by older backend versions.
  await pool.query(`
    ALTER TABLE gains
    ADD COLUMN IF NOT EXISTS account_identity TEXT
  `);

  // Older databases may have a gains table without the reward column.
  await pool.query(`
    ALTER TABLE gains
    ADD COLUMN IF NOT EXISTS reward NUMERIC DEFAULT 0
  `);

  await pool.query(`
    UPDATE gains SET reward = 0 WHERE reward IS NULL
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

  console.log('POSTGRESQL TABLES READY');
}

async function registerLocalAccount(username) {
  const normalized = normalizeUsername(username);

  if (!validUsername(normalized)) {
    throw new Error('Invalid username: ' + username);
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
    throw new Error('Invalid account username');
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

// ==========================================
// PR SOCIAL API
// ==========================================

async function prSocial(path, method = 'GET', body = null) {
  const separator = path.includes('?') ? '&' : '?';

  const url =
    API_BASE +
    path +
    separator +
    'api_token=' +
    encodeURIComponent(API_KEY);

  const options = {
    method,
    headers: {
      Accept: 'application/json',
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

  // IMPORTANT: LOG THE REAL GETORDERS RESPONSE
  if (path.split('?')[0] === '/getOrders') {
    console.log(
      'PR SOCIAL RESPONSE:',
      responseText.slice(0, 12000)
    );
  }

  let data;

  try {
    data = responseText ? JSON.parse(responseText) : {};
  } catch (error) {
    console.error(
      'PR SOCIAL INVALID JSON:',
      responseText.slice(0, 3000)
    );

    throw new Error('PR Social returned invalid JSON');
  }

  if (!response.ok) {
    console.error('PR SOCIAL ERROR:', JSON.stringify(data));

    throw new Error(
      data.message ||
      data.error ||
      `PR Social HTTP ${response.status}`
    );
  }

  return data;
}

// ==========================================
// HTTP HELPERS
// ==========================================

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
      } catch (error) {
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

function getQueryAccount(url) {
  return normalizeUsername(
    url.searchParams.get('username') ||
    url.searchParams.get('account_identity') ||
    DEFAULT_ACCOUNT
  );
}

// ==========================================
// TASK HELPERS
// ==========================================

function extractOrders(data) {
  const found = [];
  const seen = new Set();

  function walk(value) {
    if (!value) return;

    if (Array.isArray(value)) {
      for (const item of value) {
        walk(item);
      }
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
      if (
        value[key] !== null &&
        typeof value[key] === 'object'
      ) {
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
  const savedAccounts = new Set();
  const fallbackAccount = await resolveAccount(accountIdentity);

  for (const order of orders) {
    const orderId =
      order.order_id ??
      order.orderId ??
      order.task_id ??
      order.taskId;

    if (!validId(orderId)) continue;

    // PR Social may return the Instagram account assigned to this order.
    // Prefer that account instead of attributing every order to the default one.
    const apiAccount = typeof order.account === 'string'
      ? normalizeUsername(order.account)
      : '';

    let assignedAccount = fallbackAccount;

    if (apiAccount) {
      if (!validUsername(apiAccount)) {
        throw new Error('PR Social returned an invalid account username: ' + apiAccount);
      }

      // Do not silently save an order under the wrong account.
      assignedAccount = await resolveAccount(apiAccount);
    }

    const reward = getReward(order);

    await pool.query(
      `INSERT INTO tasks (
        order_id,
        service_id,
        account_identity,
        reward,
        status,
        raw_data
      )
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
        assignedAccount,
        reward,
        JSON.stringify(order)
      ]
    );

    saved++;
    savedAccounts.add(assignedAccount);
  }

  console.log(
    'TASKS SAVED:',
    saved,
    'ACCOUNTS:',
    Array.from(savedAccounts).join(', ') || fallbackAccount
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
    `INSERT INTO gains (
      order_id,
      account_identity,
      reward
    )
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
    if (
      typeof value === 'string' ||
      typeof value === 'number'
    ) {
      return String(value).toLowerCase();
    }
  }

  for (const key of Object.keys(data)) {
    if (
      data[key] &&
      typeof data[key] === 'object'
    ) {
      const result = findStatus(data[key]);

      if (result !== null) return result;
    }
  }

  return null;
}

function isCompleted(status) {
  return [
    'completed',
    'complete',
    'success',
    'successful',
    'done',
    'finished',
    'approved'
  ].includes(String(status || '').toLowerCase());
}

// ==========================================
// MAIN SERVER
// ==========================================

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    send(res, 200, { ok: true });
    return;
  }

  const url = new URL(
    req.url,
    `http://${req.headers.host || 'localhost'}`
  );

  const path = url.pathname;

  try {

    // HEALTH
    if (req.method === 'GET' && path === '/health') {
      send(res, 200, {
        ok: true,
        service: 'PR TASK ASSISTANT',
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

    // ACCOUNTS
    if (req.method === 'GET' && path === '/api/accounts') {
      const platform =
        url.searchParams.get('platform') || 'instagram';

      const page =
        Number(url.searchParams.get('page')) || 1;

      const limit =
        Number(url.searchParams.get('limit')) || 100;

      const data = await prSocial(
        `/accounts?platform=${encodeURIComponent(platform)}&page=${page}&limit=${limit}`
      );

      send(res, 200, data);
      return;
    }

    // MANAGED ACCOUNTS
    if (
      req.method === 'GET' &&
      path === '/api/accounts/managed'
    ) {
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

    // ADD ACCOUNT / RECHECK
    if (
      req.method === 'POST' &&
      (
        path === '/api/accounts/add' ||
        path === '/api/accounts/recheck'
      )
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

      const data = await prSocial(
        '/accounts/add',
        'POST',
        {
          platform: 'instagram',
          usernames: [username]
        }
      );

      await registerLocalAccount(username);

      send(res, 200, {
        ok: true,
        username,
        result: data
      });

      return;
    }

    // CONFIRM ACCOUNT
    if (
      req.method === 'GET' &&
      path === '/api/accounts/confirm'
    ) {
      const username = getQueryAccount(url);

      const post = url.searchParams.get('post') === '1';

      if (!validUsername(username)) {
        send(res, 400, {
          ok: false,
          error: 'invalid_username'
        });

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
    if (
      req.method === 'GET' &&
      path === '/api/accounts/limits'
    ) {
      const username = getQueryAccount(url);

      if (!validUsername(username)) {
        send(res, 400, {
          ok: false,
          error: 'invalid_username'
        });

        return;
      }

      const data = await prSocial(
        `/accounts/limits?username=${encodeURIComponent(username)}`
      );

      send(res, 200, data);
      return;
    }

    // GET ORDERS
    if (
      req.method === 'POST' &&
      path === '/api/orders'
    ) {
      const body = await readBody(req);

      const serviceId = body.service_id;

      const count = Math.min(
        200,
        Math.max(1, Number(body.count) || 1)
      );

      if (!validId(serviceId)) {
        send(res, 400, {
          ok: false,
          error: 'service_id_required'
        });

        return;
      }

      const accountIdentity = await resolveAccount(
        body.account_identity || DEFAULT_ACCOUNT
      );

      // account_identity is used for local attribution.
      // It is not sent to PR Social /getOrders.

      const data = await prSocial(
        '/getOrders',
        'POST',
        {
          service_id: serviceId,
          count
        }
      );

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

    // SINGLE ORDER
    if (
      req.method === 'POST' &&
      path === '/api/order/single'
    ) {
      const body = await readBody(req);

      if (!validId(body.service_id)) {
        send(res, 400, {
          ok: false,
          error: 'service_id_required'
        });

        return;
      }

      const accountIdentity = await resolveAccount(
        body.account_identity || DEFAULT_ACCOUNT
      );

      const data = await prSocial(
        `/getOrder?service_id=${encodeURIComponent(body.service_id)}&account_identity=${encodeURIComponent(accountIdentity)}`
      );

      send(res, 200, {
        ok: true,
        account_identity: accountIdentity,
        data
      });

      return;
    }

    // CHECK ORDER
    if (
      req.method === 'POST' &&
      path === '/api/check'
    ) {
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

      // The saved task account is authoritative; do not override it
      // with the app's default account when checking task completion.
      const accountIdentity = await resolveAccount(
        task.account_identity ||
        body.account_identity ||
        DEFAULT_ACCOUNT
      );

      const data = await prSocial(
        `/check?order_id=${encodeURIComponent(body.order_id)}&account_identity=${encodeURIComponent(accountIdentity)}`
      );
      console.log('PR SOCIAL CHECK RESPONSE:', JSON.stringify(data));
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

    // REPORT
    if (
      req.method === 'POST' &&
      path === '/api/report'
    ) {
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

      await updateTaskStatus(
        body.order_id,
        'reported'
      );

      send(res, 200, {
        ok: true,
        data
      });

      return;
    }

    // IGNORE
    if (
      req.method === 'POST' &&
      path === '/api/ignore'
    ) {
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

      await updateTaskStatus(
        body.order_id,
        'ignored'
      );

      send(res, 200, {
        ok: true,
        data
      });

      return;
    }

    // TASK HISTORY
    if (
      req.method === 'GET' &&
      path === '/api/history/tasks'
    ) {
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
    if (
      req.method === 'GET' &&
      path === '/api/history/gains'
    ) {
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
    if (
      req.method === 'GET' &&
      path === '/api/history/stats'
    ) {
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

    // NOT FOUND
    send(res, 404, {
      ok: false,
      error: 'route_not_found',
      path
    });

  } catch (error) {
    console.error('SERVER ERROR:', error);

    send(res, 500, {
      ok: false,
      error: 'server_error',
      message: error.message
    });
  }
});

// ==========================================
// SHUTDOWN
// ==========================================

async function shutdown(signal) {
  console.log(signal, 'RECEIVED. SHUTTING DOWN...');

  server.close(async () => {
    try {
      await pool.end();

      console.log('DATABASE CONNECTION CLOSED');

      process.exit(0);
    } catch (error) {
      console.error('SHUTDOWN ERROR:', error);

      process.exit(1);
    }
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// ==========================================
// START SERVER
// ==========================================

initDatabase()
  .then(() => {
    server.listen(PORT, () => {
      console.log('PR TASK ASSISTANT SERVER RUNNING');
      console.log('PORT:', PORT);
      console.log('DEFAULT ACCOUNT:', DEFAULT_ACCOUNT);
      console.log('SECOND ACCOUNT:', SECOND_ACCOUNT);
    });
  })
  .catch(error => {
    console.error('DATABASE INITIALIZATION FAILED:', error);

    process.exit(1);
  });
    
