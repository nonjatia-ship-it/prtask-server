
const http = require("http");

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.PR_SOCIAL_API_KEY;

const server = http.createServer(async (req, res) => {
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    return res.end();
  }

  console.log("REQUEST:", req.method, req.url);

  if (req.url.startsWith("/health")) {
    res.writeHead(200);
    return res.end(JSON.stringify({ ok: true }));
  }

  if (!API_KEY && req.url.startsWith("/api/")) {
    res.writeHead(500);
    return res.end(JSON.stringify({ error: "API key not configured" }));
  }

  // LISTE DES SERVICES
  if (req.url.startsWith("/api/services")) {
    try {
      const response = await fetch(
        "https://api.pr.social/api/v1/services?api_token=" +
        encodeURIComponent(API_KEY)
      );

      const data = await response.json();
      res.writeHead(response.ok ? 200 : 502);
      return res.end(JSON.stringify(data));
    } catch (error) {
      res.writeHead(502);
      return res.end(JSON.stringify({ error: "PR.social connection failed" }));
    }
  }
  
  // DEMANDER UNE PUBLICATION POUR CONFIRMER INSTAGRAM
  if (req.url.startsWith("/api/accounts/confirm") && req.method === "GET") {
    try {
      const response = await fetch(
        "https://api.pr.social/api/v1/accounts/confirm?api_token=" +
        encodeURIComponent(API_KEY) +
        "&post=1"
      );

      const data = await response.json();
      res.writeHead(response.ok ? 200 : 502);
      return res.end(JSON.stringify(data));
    } catch (error) {
      res.writeHead(502);
      return res.end(JSON.stringify({
        error: "Instagram confirmation request failed"
      }));
    }
  }
  
  // LISTE DES COMPTES LIES
  if (req.url.startsWith("/api/accounts") && req.method === "GET") {
    try {
      const response = await fetch(
        "https://api.pr.social/api/v1/accounts?api_token=" +
        encodeURIComponent(API_KEY)
      );

      const data = await response.json();

      res.writeHead(response.ok ? 200 : 502);
      return res.end(JSON.stringify(data));

    } catch (error) {
      res.writeHead(502);
      return res.end(JSON.stringify({
        error: "Accounts request failed"
      }));
    }
  }
  
  // RECHECK INSTAGRAM ACCOUNT
  if (req.url.startsWith("/api/accounts/recheck") && req.method === "POST") {
    try {
      const response = await fetch(
        "https://api.pr.social/api/v1/accounts/add?api_token=" +
        encodeURIComponent(API_KEY),
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            platform: "instagram",
            usernames: ["mihkwelyrfds"]
          })
        }
      );

      const data = await response.json();
      res.writeHead(response.ok ? 200 : 502);
      return res.end(JSON.stringify(data));

    } catch (error) {
      res.writeHead(502);
      return res.end(JSON.stringify({ error: "Account recheck failed" }));
    }
  }
  
  // RECUPERER LES TACHES
  if (req.url.startsWith("/api/orders") && req.method === "POST") {
    try {
      let body = "";
      for await (const chunk of req) {
        body += chunk;
      }

      const input = JSON.parse(body || "{}");
      const serviceId = Number(input.service_id);
      const count = Number(input.count || 1);

      if (!Number.isInteger(serviceId) || serviceId <= 0 ||
          !Number.isInteger(count) || count < 1 || count > 200) {
        res.writeHead(400);
        return res.end(JSON.stringify({ error: "Invalid service_id or count" }));
      }

      const response = await fetch(
        "https://api.pr.social/api/v1/getOrders?api_token=" +
        encodeURIComponent(API_KEY),
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            service_id: serviceId,
            count: count
          })
        }
      );

      const data = await response.json();
      res.writeHead(response.ok ? 200 : 502);
      return res.end(JSON.stringify(data));

    } catch (error) {
      res.writeHead(502);
      return res.end(JSON.stringify({ error: "PR Social order request failed" }));
    }
  }

  // ENVOYER LE RAPPORT DES TACHES TERMINEES
  if (req.url.startsWith("/api/report") && req.method === "POST") {
    try {
      let body = "";
      for await (const chunk of req) {
        body += chunk;
      }

      const input = JSON.parse(body || "{}");

      if (!Array.isArray(input.reports) ||
          input.reports.length < 1 ||
          input.reports.length > 500) {
        res.writeHead(400);
        return res.end(JSON.stringify({ error: "Invalid reports" }));
      }

      const valid = input.reports.every(item =>
        Number.isInteger(Number(item.order_id)) &&
        typeof item.account === "string" &&
        item.account.trim().length > 0
      );

      if (!valid) {
        res.writeHead(400);
        return res.end(JSON.stringify({ error: "Invalid report item" }));
      }

      const response = await fetch(
        "https://api.pr.social/api/v1/report?api_token=" +
        encodeURIComponent(API_KEY),
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ reports: input.reports })
        }
      );

      const data = await response.json();
      res.writeHead(response.ok ? 200 : 502);
      return res.end(JSON.stringify(data));

    } catch (error) {
      res.writeHead(502);
      return res.end(JSON.stringify({ error: "Report request failed" }));
    }
  }

  res.writeHead(404);
  res.end(JSON.stringify({ error: "Not found" }));
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("PRTask server running on port " + PORT);
});
