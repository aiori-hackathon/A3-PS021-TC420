import path from "node:path";
import { fileURLToPath } from "node:url";
import express, { Express, Request, Response, Router } from "express";
import { DatabaseInstance } from "../core/db.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function createDashboardRouter(db: DatabaseInstance): Router {
  const router = Router();

  // GET /api/dialogs - Returns all dialogs from SQLite
  router.get("/api/dialogs", (req: Request, res: Response) => {
    try {
      const stmt = db.prepare(
        "SELECT dialog_id, task_id, state, seq, origin_adapter, schema_version, created_at, updated_at FROM dialogs ORDER BY created_at DESC"
      );
      const rows = stmt.all();

      const effectsStmt = db.prepare("SELECT COUNT(*) as cnt FROM side_effects");
      const sideEffectsCount = (effectsStmt.get() as { cnt: number })?.cnt || 0;

      if (req.query.format === "array") {
        res.json(rows);
        return;
      }

      res.json({
        dialogs: rows,
        side_effects_count: sideEffectsCount
      });
    } catch (err: any) {
      res.status(500).json({ error: "DB_ERROR", message: err.message });
    }
  });

  // GET /api/requests - Returns all requests from SQLite
  router.get("/api/requests", (req: Request, res: Response) => {
    try {
      const stmt = db.prepare(
        "SELECT dialog_id, request_id, payload_hash, response_json, attempts, first_seen_at FROM requests ORDER BY first_seen_at DESC"
      );
      const rows = stmt.all();

      const effectsStmt = db.prepare("SELECT COUNT(*) as cnt FROM side_effects");
      const sideEffectsCount = (effectsStmt.get() as { cnt: number })?.cnt || 0;

      if (req.query.format === "array") {
        res.json(rows);
        return;
      }

      res.json({
        requests: rows,
        side_effects_count: sideEffectsCount
      });
    } catch (err: any) {
      res.status(500).json({ error: "DB_ERROR", message: err.message });
    }
  });

  // GET /api/side-effects - Returns total side effects count and list
  router.get("/api/side-effects", (_req: Request, res: Response) => {
    try {
      const stmt = db.prepare(
        "SELECT effect_id, dialog_id, request_id, effect_type, effect_data, created_at FROM side_effects ORDER BY created_at DESC"
      );
      const rows = stmt.all();
      const countStmt = db.prepare("SELECT COUNT(*) as cnt FROM side_effects");
      const count = (countStmt.get() as { cnt: number })?.cnt || 0;

      res.json({ count, effects: rows });
    } catch (err: any) {
      res.status(500).json({ error: "DB_ERROR", message: err.message });
    }
  });

  return router;
}

export function attachDashboard(app: Express, db: DatabaseInstance) {
  // CORS middleware for dashboard access across ports / local files
  app.use((req, res, next) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    if (req.method === "OPTIONS") {
      res.sendStatus(200);
      return;
    }
    next();
  });

  // Mount API endpoints
  app.use(createDashboardRouter(db));

  // Serve static dashboard HTML page
  const dashboardDir = __dirname;
  app.use("/dashboard", express.static(dashboardDir));
  app.get("/dashboard", (_req: Request, res: Response) => {
    res.sendFile(path.join(dashboardDir, "index.html"));
  });
}
