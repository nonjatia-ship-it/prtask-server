
const http = require("http");

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.PR_SOCIAL_API_KEY;

const server = http.createServer(async (req, res) => {
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Access-Control-Allow-Origin", "*");

  console.log("REQUEST:", req.method, req.url);

if (req.url.startsWith("/health")) {
    res.writeHead(200);
    return res.end(JSON.stringify({ ok: true }));
  }

  if (req.url.startsWith("/api/services")) {
    if (!API_KEY) {
      res.writeHead(500);
      return res.end(JSON.stringify({ error: "API key not configured" }));
    }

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
  if (req.url.startsWith("/api/orders") && req.method === "POST") {
  if (!API_KEY) {
    res.writeHead(500);
    return res.end(JSON.stringify({ error: "API key not configured" }));
  }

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
  res.writeHead(404);
  res.end(JSON.stringify({ error: "Not found" }));
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("PRTask server running on port " + PORT);
});
