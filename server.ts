import fs from "node:fs";
import path from "node:path";
import express from "express";
import {
  clearSeenKeys,
  getConfig,
  getSeenKeys,
  runWatchCheck,
} from "./src/gepcoWatch.js";

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = "0.0.0.0";

const publicDir = path.resolve(process.cwd(), "public");

app.use(express.json({ limit: "64kb" }));

app.get("/api/health", (_req, res) => {
  res.json({ status: "ok" });
});

app.get("/api/config", (_req, res) => {
  res.json(getConfig());
});

app.get("/api/seen", (_req, res) => {
  res.json({ seen: getSeenKeys() });
});

app.delete("/api/seen", (_req, res) => {
  clearSeenKeys();
  res.json({ ok: true, seenCount: 0 });
});

app.post("/api/check", async (req, res) => {
  const body = (req.body ?? {}) as {
    areas?: unknown;
    sendNotifications?: unknown;
    ignoreSeen?: unknown;
  };

  let areas: string[] | undefined;
  if (typeof body.areas === "string") {
    areas = body.areas
      .split(",")
      .map((a) => a.trim())
      .filter(Boolean)
      .slice(0, 50);
  } else if (Array.isArray(body.areas)) {
    areas = body.areas
      .filter((item): item is string => typeof item === "string")
      .map((a) => a.trim())
      .filter(Boolean)
      .slice(0, 50);
  }

  const sendNotifications =
    typeof body.sendNotifications === "boolean" ? body.sendNotifications : true;
  const ignoreSeen =
    typeof body.ignoreSeen === "boolean" ? body.ignoreSeen : false;

  const result = await runWatchCheck({
    areas,
    sendNotifications,
    ignoreSeen,
  });

  res.status(result.error ? 502 : 200).json(result);
});

if (fs.existsSync(publicDir)) {
  app.use(express.static(publicDir));
  app.get("/", (_req, res) => {
    res.sendFile(path.join(publicDir, "index.html"));
  });
} else {
  app.get("/", (_req, res) => {
    res.json({
      name: "GEPCO Watch",
      endpoints: [
        "GET /api/health",
        "GET /api/config",
        "POST /api/check",
        "GET /api/seen",
        "DELETE /api/seen",
      ],
    });
  });
}

app.listen(PORT, HOST, () => {
  console.log(`GEPCO Watch listening on http://${HOST}:${PORT}`);
});
