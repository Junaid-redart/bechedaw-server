import { Router } from "express";
import { getDatabaseStatus } from "../../config/database.js";

export const healthRouter = Router();

healthRouter.get("/", (_request, response) => {
  response.status(200).json({
    status: "ok",
    service: "bechedaw-api",
    database: getDatabaseStatus(),
    timestamp: new Date().toISOString(),
  });
});

healthRouter.get("/ready", (_request, response) => {
  const database = getDatabaseStatus();
  const ready = database === "connected";

  response.status(ready ? 200 : 503).json({
    status: ready ? "ready" : "not-ready",
    service: "bechedaw-api",
    database,
    timestamp: new Date().toISOString(),
  });
});
