
const http = require("http");
const { Pool } = require("pg");

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.PR_SOCIAL_API_KEY;
const API_BASE = "https://api.pr.social/api/v1";

const DEFAULT_ACCOUNT = normalizeUsername(
  process.env.INSTAGRAM_USERNAME || "mihkwelyrfds"
);

const SECOND_ACCOUNT = "nomenjanaharyht";

// DATABASE
if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is missing");
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});

pool.on("error", error => {
  console.error("POSTGRESQL POOL ERROR:", error);
});

// NORMALIZE INSTAGRAM USERNAME
function normalizeUsername(value) {
  return String(value || "")
    .trim()
    .replace(/^@/, "")
    .toLowerCase();
}

function validUsername(value) {
  return /^[a-z0-9._]{1,30}$/.test(normalizeUsername(value));
}

// DATABASE INITIALIZATION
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
    ALTER TABLE tasks
    ADD COLUMN IF NOT EXISTS account_identity TEXT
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

  // LOCAL ACCOUNT REGISTRY
  await pool.query(`
    CREATE TABLE IF NOT EXISTS managed_accounts (
      username TEXT PRIMARY KEY,
      platform TEXT DEFAULT 'instagram',
      account_status TEXT DEFAULT 'configured',
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_tasks_account
    ON tasks(account_identity)
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_tasks_created
    ON tasks(created_at DESC)
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_gains_earned
    ON gains(earned_at DESC)
  `);

  // REGISTER DEFAULT ACCOUNT
  await registerLocalAccount(DEFAULT_ACCOUNT);

  // REGISTER SECOND ACCOUNT
  await registerLocalAccount(SECOND_ACCOUNT);

  console.log("POSTGRESQL TABLES READY");
  console.log("DEFAULT ACCOUNT:", DEFAULT_ACCOUNT);
  console.log("SECOND ACCOUNT:", SECOND_ACCOUNT);
}

// REGISTER LOCAL ACCOUNT
async function registerLocalAccount(username) {
  const account = normalizeUsername(username);

  if (!validUsername(account)) {
    throw new Error("invalid_instagram_username");
  }

  await pool.query(`
    INSERT INTO managed_accounts (username)
    VALUES ($1)
    ON CONFLICT (username)
    DO UPDATE SET updated_at = NOW()
  `, [account]);
}

// GET ACCOUNT
async function getAccount(value) {
  const username = normalizeUsername(value || DEFAULT_ACCOUNT);

  if (!validUsername(username)) {
    throw new Error("invalid_instagram_username");
  }

  return username;
}

// PR SOCIAL API
async function prSocial(path, method = "GET", body = null) {
  if (!API_KEY) {
    throw new Error("PR_SOCIAL_API_KEY_missing");
  }

  const url = new URL(API_BASE + path);

  url.searchParams.set("api_token", API_KEY);

  const options = {
    method,
    headers: {
      "Content-Type": "application/json"
    }
  };

  if (body !== null) {
    options.body = JSON.stringify(body);
  }

  console.log("PR SOCIAL REQUEST:", method, path);

  const response = await fetch(url, options);
  const responseText = await response.text();

  let data;

  try {
    data = JSON.parse(responseText);
  } catch {
    data = {
      error: "invalid_api_response",
      details: responseText
    };
  }

  console.log("PR SOCIAL STATUS:", response.status);

  if (!response.ok) {
    console.error("PR SOCIAL ERROR:", JSON.stringify(data));
    throw new Error("PR_SOCIAL_HTTP_" + response.status);
  }

  return data;
}

// HTTP HELPERS
function send(res, status, data) {
  if (res.writableEnded) return;

  res.writeHead(status);
  res.end(JSON.stringify(data));
}

async function readBody(req) {
  let raw = "";

  for await (const chunk of req) {
    raw += chunk;

    if (raw.length > 1000000) {
      throw new Error("body_too_large");
    }
  }

  if (!raw) return {};

  try {
    return JSON.parse(raw);
  } catch {
    throw new Error("invalid_json_body");
  }
}

function validId(value) {
  const number = Number(value);

  return Number.isInteger(number) && number > 0;
}

// EXTRACT ORDERS
function extractOrders(data) {
  const found = [];
  const visited = new Set();

  function walk(value) {
    if (!value || typeof value !== "object") return;
    if (visited.has(value)) return;

    visited.add(value);

    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }

    const orderId =
      value.order_id ??
      value.orderId ??
      value.task_id ??
      value.taskId;

    if (orderId !== undefined && orderId !== null) {
      found.push(value);
    }

    for (const key of Object.keys(value)) {
      if (value[key] && typeof value[key] === "object") {
        walk(value[key]);
      }
    }
  }

  walk(data);

  const unique = new Map();

  for (const order of found) {
    const id = String(
      order.order_id ??
      order.orderId ??
      order.task_id ??
      order.taskId
    );

    unique.set(id, order);
  }

  return Array.from(unique.values());
}

// EXTRACT REWARD
function getReward(order) {
  const value =
    order.reward ??
    order.amount ??
    order.price ??
    0;

  const number = Number(value);

  return Number.isFinite(number) && number > 0
    ? number
    : 0;
}

// SAVE ORDERS
async function saveOrders(data, serviceId, account) {
  const orders = extractOrders(data);

  for (const order of orders) {
    const orderId = String(
      order.order_id ??
      order.orderId ??
      order.task_id ??
      order.taskId
    );

    await pool.query(`
      INSERT INTO tasks (
        order_id,
        service_id,
        account_identity,
        reward,
        raw_data
      )
      VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (order_id)
      DO UPDATE SET
        service_id = COALESCE(
          EXCLUDED.service_id,
          tasks.service_id
        ),
        account_identity = COALESCE(
          EXCLUDED.account_identity,
          tasks.account_identity
        ),
        reward = CASE
          WHEN EXCLUDED.reward > 0
          THEN EXCLUDED.reward
          ELSE tasks.reward
        END,
        raw_data = EXCLUDED.raw_data,
        updated_at = NOW()
    `, [
      orderId,
      serviceId,
      account,
      getReward(order),
      JSON.stringify(order)
    ]);
  }

  console.log(
    "TASKS SAVED:",
    orders.length,
    "ACCOUNT:",
    account
  );

  return orders.length;
}

// UPDATE TASK STATUS
async function updateTaskStatus(orderId, status) {
  await pool.query(`
    UPDATE tasks
    SET status = $1,
        updated_at = NOW()
    WHERE order_id = $2
  `, [status, String(orderId)]);
}

// RECORD GAINS
async function recordGain(orderId) {
  const result = await pool.query(`
    SELECT reward
    FROM tasks
    WHERE order_id = $1
  `, [String(orderId)]);

  if (!result.rows.length) return false;

  const amount = Number(result.rows[0].reward);

  if (!Number.isFinite(amount) || amount <= 0) {
    return false;
  }

  const inserted = await pool.query(`
    INSERT INTO gains (order_id, amount)
    VALUES ($1, $2)
    ON CONFLICT (order_id) DO NOTHING
    RETURNING id
  `, [String(orderId), amount]);

  return inserted.rowCount > 0;
}

// FIND STATUS
function findStatus(data) {
  const visited = new Set();

  function walk(value) {
    if (!value || typeof value !== "object") return "";

    if (visited.has(value)) return "";

    visited.add(value);

    if (
      typeof value.status === "string" &&
      value.status.trim()
    ) {
      return value.status;
    }

    if (
      typeof value.state === "string" &&
      value.state.trim()
    ) {
      return value.state;
    }

    if (Array.isArray(value)) {
      for (const item of value) {
        const status = walk(item);
        if (status) return status;
      }
    } else {
      for (const key of Object.keys(value)) {
        const status = walk(value[key]);
        if (status) return status;
      }
    }

    return "";
  }

  return walk(data);
}

// COMPLETION CHECK
function isCompleted(status) {
  return [
    "completed",
    "success",
    "approved",
    "done",
    "finished"
  ].includes(String(status).toLowerCase());
}

// SERVER
const server = http.createServer(async (req, res) => {
  console.log("REQUEST:", req.method, req.url);

  res.setHeader(
    "Content-Type",
    "application/json; charset=utf-8"
  );

  res.setHeader("Access-Control-Allow-Origin", "*");

  res.setHeader(
    "Access-Control-Allow-Methods",
    "GET, POST, OPTIONS"
  );

  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type"
  );

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    return res.end();
  }

  try {
    const url = new URL(req.url, "http://localhost");
    const path = url.pathname;

    // HEALTH
    if (path === "/health" && req.method === "GET") {
      const db = await pool.query(
        "SELECT NOW() AS database_time"
      );

      return send(res, 200, {
        ok: true,
        platform: "PR Social",
        server: "PR Task Assistant",
        database: "connected",
        database_time: db.rows[0].database_time
      });
    }

    // PR SOCIAL SERVICES
    if (path === "/api/services" && req.method === "GET") {
      return send(
        res,
        200,
        await prSocial("/services")
      );
    }

    // REMOTE ACCOUNTS
    if (path === "/api/accounts" && req.method === "GET") {
      const params = new URLSearchParams();

      params.set(
        "platform",
        url.searchParams.get("platform") || "instagram"
      );

      params.set(
        "page",
        url.searchParams.get("page") || "1"
      );

      params.set(
        "limit",
        url.searchParams.get("limit") || "100"
      );

      return send(
        res,
        200,
        await prSocial("/accounts?" + params.toString())
      );
    }

    // LOCAL MANAGED ACCOUNTS
    if (
      path === "/api/accounts/managed" &&
      req.method === "GET"
    ) {
      const result = await pool.query(`
        SELECT username, platform, account_status,
               created_at, updated_at
        FROM managed_accounts
        ORDER BY created_at ASC
      `);

      return send(res, 200, {
        ok: true,
        total: result.rowCount,
        accounts: result.rows
      });
    }

    // ADD INSTAGRAM ACCOUNT
    if (
      path === "/api/accounts/add" &&
      req.method === "POST"
    ) {
      const body = await readBody(req);
      const username = await getAccount(body.username);

      const data = await prSocial(
        "/accounts/add",
        "POST",
        {
          platform: "instagram",
          usernames: [username]
        }
      );

      await registerLocalAccount(username);

      return send(res, 200, {
        ok: true,
        username,
        result: data
      });
    }

    // RECHECK ACCOUNT - LEGACY ROUTE PRESERVED
    if (
      path === "/api/accounts/recheck" &&
      req.method === "POST"
    ) {
      const body = await readBody(req);
      const username = await getAccount(body.username);

      const data = await prSocial(
        "/accounts/add",
        "POST",
        {
          platform: "instagram",
          usernames: [username]
        }
      );

      await registerLocalAccount(username);

      return send(res, 200, {
        ok: true,
        username,
        result: data
      });
    }

    // CONFIRM ACCOUNT
    if (
      path === "/api/accounts/confirm" &&
      req.method === "GET"
    ) {
      const username = await getAccount(
        url.searchParams.get("username")
      );

      const params = new URLSearchParams();

      params.set("usernames", username);

      if (url.searchParams.get("post") === "1") {
        params.set("post", "1");
      }

      const data = await prSocial(
        "/accounts/confirm?" + params.toString()
      );

      return send(res, 200, data);
    }

    // ACCOUNT LIMITS
    if (
      path === "/api/accounts/limits" &&
      req.method === "GET"
    ) {
      const username = await getAccount(
        url.searchParams.get("username")
      );

      return send(
        res,
        200,
        await prSocial(
          "/accounts/limits?usernames=" +
          encodeURIComponent(username)
        )
      );
    }

    // BATCH ORDERS
    if (
      path === "/api/orders" &&
      req.method === "POST"
    ) {
      const body = await readBody(req);

      const serviceId = Number(body.service_id);

      const count = Math.min(
        200,
        Math.max(1, Number(body.count) || 1)
      );

      const account = await getAccount(
        body.account_identity
      );

      if (!validId(serviceId)) {
        return send(res, 400, {
          error: "invalid_service_id"
        });
      }

      // Preserve original PR Social request format.
      const data = await prSocial(
        "/getOrders",
        "POST",
        {
          service_id: serviceId,
          count
        }
      );

      await saveOrders(data, serviceId, account);

      return send(res, 200, data);
    }

    // SINGLE ORDER
    if (
      path === "/api/order/single" &&
      req.method === "POST"
    ) {
      const body = await readBody(req);

      const serviceId = Number(body.service_id);

      const account = await getAccount(
        body.account_identity
      );

      if (!validId(serviceId)) {
        return send(res, 400, {
          error: "invalid_service_id"
        });
      }

      const params = new URLSearchParams({
        service_id: String(serviceId),
        account_identity: account
      });

      const data = await prSocial(
        "/getOrder?" + params.toString()
      );

      await saveOrders(data, serviceId, account);

      return send(res, 200, data);
    }

    // CHECK SINGLE ORDER
    if (
      path === "/api/check" &&
      req.method === "POST"
    ) {
      const body = await readBody(req);

      const orderId = body.order_id;

      const account = await getAccount(
        body.account_identity
      );

      if (!orderId) {
        return send(res, 400, {
          error: "invalid_order_id"
        });
      }

      const params = new URLSearchParams({
        order_id: String(orderId),
        account_identity: account
      });

      const data = await prSocial(
        "/check?" + params.toString()
      );

      const status = findStatus(data);

      if (status) {
        await updateTaskStatus(orderId, status);

        if (isCompleted(status)) {
          await recordGain(orderId);
        }
      }

      return send(res, 200, data);
    }

    // REPORT BATCH
    if (
      path === "/api/report" &&
      req.method === "POST"
    ) {
      const body = await readBody(req);

      if (
        !Array.isArray(body.reports) ||
        body.reports.length === 0
      ) {
        return send(res, 400, {
          error: "reports_required"
        });
      }

      const data = await prSocial(
        "/report",
        "POST",
        {
          reports: body.reports
        }
      );

      for (const report of body.reports) {
        const orderId =
          report.order_id ?? report.orderId;

        if (orderId !== undefined && orderId !== null) {
          await updateTaskStatus(orderId, "reported");
        }
      }

      return send(res, 200, data);
    }

    // IGNORE ORDER
    if (
      path === "/api/ignore" &&
      req.method === "POST"
    ) {
      const body = await readBody(req);

      const orderId = body.order_id;

      const account = await getAccount(
        body.account_identity
      );

      if (!orderId) {
        return send(res, 400, {
          error: "invalid_order_id"
        });
      }

      const params = new URLSearchParams({
        order_id: String(orderId),
        account_identity: account
      });

      const data = await prSocial(
        "/ignore?" + params.toString()
      );

      await updateTaskStatus(orderId, "ignored");

      return send(res, 200, data);
    }

    // TASK HISTORY
    if (
      path === "/api/history/tasks" &&
      req.method === "GET"
    ) {
      const limit = Math.min(
        200,
        Math.max(
          1,
          Number(url.searchParams.get("limit")) || 50
        )
      );

      const accountParam =
        url.searchParams.get("account_identity");

      let result;

      if (accountParam) {
        const account = await getAccount(accountParam);

        result = await pool.query(`
          SELECT order_id, service_id, account_identity,
                 reward, status, created_at, updated_at
          FROM tasks
          WHERE account_identity = $1
          ORDER BY created_at DESC
          LIMIT $2
        `, [account, limit]);
      } else {
        result = await pool.query(`
          SELECT order_id, service_id, account_identity,
                 reward, status, created_at, updated_at
          FROM tasks
          ORDER BY created_at DESC
          LIMIT $1
        `, [limit]);
      }

      return send(res, 200, {
        ok: true,
        total: result.rowCount,
        tasks: result.rows
      });
    }

    // GAINS HISTORY
    if (
      path === "/api/history/gains" &&
      req.method === "GET"
    ) {
      const limit = Math.min(
        200,
        Math.max(
          1,
          Number(url.searchParams.get("limit")) || 50
        )
      );

      const accountParam =
        url.searchParams.get("account_identity");

      let result;

      if (accountParam) {
        const account = await getAccount(accountParam);

        result = await pool.query(`
          SELECT g.order_id, g.amount, g.source, g.earned_at
          FROM gains g
          INNER JOIN tasks t ON t.order_id = g.order_id
          WHERE t.account_identity = $1
          ORDER BY g.earned_at DESC
          LIMIT $2
        `, [account, limit]);
      } else {
        result = await pool.query(`
          SELECT order_id, amount, source, earned_at
          FROM gains
          ORDER BY earned_at DESC
          LIMIT $1
        `, [limit]);
      }

      return send(res, 200, {
        ok: true,
        total: result.rowCount,
        gains: result.rows
      });
    }

    // HISTORY STATISTICS
    if (
      path === "/api/history/stats" &&
      req.method === "GET"
    ) {
      const accountParam =
        url.searchParams.get("account_identity");

      let result;

      if (accountParam) {
        const account = await getAccount(accountParam);

        result = await pool.query(`
          SELECT
            (
              SELECT COUNT(*)
              FROM tasks
              WHERE account_identity = $1
            ) AS total_tasks,

            (
              SELECT COUNT(*)
              FROM gains g
              INNER JOIN tasks t
              ON t.order_id = g.order_id
              WHERE t.account_identity = $1
            ) AS completed_tasks,

            (
              SELECT COALESCE(SUM(g.amount), 0)
              FROM gains g
              INNER JOIN tasks t
              ON t.order_id = g.order_id
              WHERE t.account_identity = $1
            ) AS total_gains
        `, [account]);
      } else {
        result = await pool.query(`
          SELECT
            (SELECT COUNT(*) FROM tasks) AS total_tasks,
            (SELECT COUNT(*) FROM gains) AS completed_tasks,
