import http from "node:http";

export interface MockSellerOptions {
  port?: number;
}

export function createMockSellerServer() {
  return http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    if (url.pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok", service: "payproof-mock-seller" }));
      return;
    }

    if (url.pathname === "/api/quote") {
      const symbol = (url.searchParams.get("symbol") ?? "BTC").toUpperCase();
      const mode = url.searchParams.get("mode") ?? "ok";

      if (mode === "error") {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Upstream data provider failed" }));
        return;
      }

      if (mode === "garbage") {
        // Dangerous real-world case: HTTP 200 OK, but empty/useless payload
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: null, message: "temporarily unavailable" }));
        return;
      }

      if (mode === "slow") {
        const delayMs = Number(url.searchParams.get("delayMs") ?? 2500);
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                symbol,
                priceUsd: 44800,
                timestamp: new Date().toISOString(),
                source: "mock-seller",
              })
            );
          }
        }, delayMs);
        return;
      }

      // Default: valid, complete response
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          symbol,
          priceUsd: symbol === "ETH" ? 1452 : 44800,
          currency: "USD",
          timestamp: new Date().toISOString(),
          source: "mock-seller",
        })
      );
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.MOCK_SELLER_PORT ?? 4100);
  const server = createMockSellerServer();
  server.listen(port, "127.0.0.1", () => {
    console.log(`Mock seller listening on http://127.0.0.1:${port}`);
  });
}
