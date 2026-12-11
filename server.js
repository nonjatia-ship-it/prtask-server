
const http = require("http");

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.PR_SOCIAL_API_KEY;
const API_BASE = "https://api.pr.social/api/v1";

const INSTAGRAM_ACCOUNT =
  process.env.INSTAGRAM_USERNAME || "mihkwelyrfds";

const server = http.createServer(async (req, res) => {
  console.log("REQUEST:", req.method, req.url);

  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    return res.end();
  }

  function send(status, data) {
    res.writeHead(status);
    res.end(JSON.stringify(data));
  }

  async function readBody() {
    let raw = "";

    for await (const chunk of req) {
      raw += chunk;

      if (raw.length > 1000000) {
        throw new Error("body_too_large");
      }
    }

    return raw ? JSON.parse(raw) : {};
  }

  // PR SOCIAL API CONNECTION + DIAGNOSTIC LOGS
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
    } catch (e) {
      data = {
        error: "invalid_api_response",
        details: responseText
      };
    }

    console.log("PR SOCIAL STATUS:", response.status);
    console.log("PR SOCIAL RESPONSE:", JSON.stringify(data));

    return data;
  }

  try {
    const url = new URL(req.url, "http://localhost");
    const path = url.pathname;

    // HEALTH
    if (path === "/health" && req.method === "GET") {
      return send(200, {
        ok: true,
        platform: "PR Social",
        server: "PR Task Assistant"
      });
    }

    // SERVICES
    if (path === "/api/services" && req.method === "GET") {
      return send(200, await prSocial("/services"));
    }

    // LIST ACCOUNTS
    if (path === "/api/accounts" && req.method === "GET") {
      const params = new URLSearchParams();

      params.set(
        "platform",
        url.searchParams.get("platform") || "instagram"
      );

      params.set("page", url.searchParams.get("page") || "1");
      params.set("limit", url.searchParams.get("limit") || "100");

      return send(
        200,
        await prSocial("/accounts?" + params.toString())
      );
    }

    // RECHECK ACCOUNT
    if (path === "/api/accounts/recheck" && req.method === "POST") {
      const body = await readBody();
      const username = body.username || INSTAGRAM_ACCOUNT;

      return send(
        200,
        await prSocial("/accounts/add", "POST", {
          platform: "instagram",
          usernames: [username]
        })
      );
    }

    // INSTAGRAM CONFIRMATION STATUS
    if (path === "/api/accounts/confirm" && req.method === "GET") {
      const params = new URLSearchParams();

      params.set(
        "usernames",
        url.searchParams.get("username") || INSTAGRAM_ACCOUNT
      );

      if (url.searchParams.get("post") === "1") {
        params.set("post", "1");
      }

      return send(
        200,
        await prSocial("/accounts/confirm?" + params.toString())
      );
    }

    // ACCOUNT LIMITS
    if (path === "/api/accounts/limits" && req.method === "GET") {
      return send(
        200,
        await prSocial(
          "/accounts/limits?usernames=" +
          encodeURIComponent(INSTAGRAM_ACCOUNT)
        )
      );
    }

    // BATCH ORDERS
    if (path === "/api/orders" && req.method === "POST") {
      const body = await readBody();

      const serviceId = Number(body.service_id);

      const count = Math.min(
        200,
        Math.max(1, Number(body.count) || 1)
      );

      if (!Number.isInteger(serviceId) || serviceId < 1) {
        return send(400, {
          error: "invalid_service_id"
        });
      }

      return send(
        200,
        await prSocial("/getOrders", "POST", {
          service_id: serviceId,
          count: count
        })
      );
    }

    // SINGLE ORDER
    if (path === "/api/order/single" && req.method === "POST") {
      const body = await readBody();

      const serviceId = Number(body.service_id);
      const account = body.account_identity || INSTAGRAM_ACCOUNT;

      if (!Number.isInteger(serviceId) || serviceId < 1) {
        return send(400, {
          error: "invalid_service_id"
        });
      }

      const params = new URLSearchParams({
        service_id: String(serviceId),
        account_identity: account
      });

      return send(
        200,
        await prSocial("/getOrder?" + params.toString())
      );
    }

    // CHECK SINGLE ORDER
    if (path === "/api/check" && req.method === "POST") {
      const body = await readBody();

      const orderId = Number(body.order_id);
      const account = body.account_identity || INSTAGRAM_ACCOUNT;

      if (!Number.isInteger(orderId) || orderId < 1) {
        return send(400, {
          error: "invalid_order_id"
        });
      }

      const params = new URLSearchParams({
        order_id: String(orderId),
        account_identity: account
      });

      return send(
        200,
        await prSocial("/check?" + params.toString())
      );
    }

    // REPORT BATCH
    if (path === "/api/report" && req.method === "POST") {
      const body = await readBody();

      if (!Array.isArray(body.reports) || body.reports.length === 0) {
        return send(400, {
          error: "reports_required"
        });
      }

      return send(
        200,
        await prSocial("/report", "POST", {
          reports: body.reports
        })
      );
    }

    // IGNORE ORDER
    if (path === "/api/ignore" && req.method === "POST") {
      const body = await readBody();

      const orderId = Number(body.order_id);
      const account = body.account_identity || INSTAGRAM_ACCOUNT;

      if (!Number.isInteger(orderId) || orderId < 1) {
        return send(400, {
          error: "invalid_order_id"
        });
      }

      const params = new URLSearchParams({
        order_id: String(orderId),
        account_identity: account
      });

      return send(
        200,
        await prSocial("/ignore?" + params.toString())
      );
    }

    // UNKNOWN ROUTE
    return send(404, {
      error: "not_found",
      path: path
    });

  } catch (error) {
    console.error("SERVER ERROR:", error);

    return send(500, {
      error: "server_error",
      message: error.message
    });
  }
});

server.listen(PORT, () => {
  console.log(
    "PR Task Assistant server running on port " + PORT
  );
});
