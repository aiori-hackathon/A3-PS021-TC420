import path from "node:path";
import util from "node:util";
import { fileURLToPath } from "node:url";
import express, { Express, Request, Response, Router } from "express";
import { DatabaseInstance } from "../core/db.js";
import { faultInjector } from "../faults/faultInjector.js";
import { runScenario1 } from "../scenarios/scenario1.js";
import { runScenario2 } from "../scenarios/scenario2.js";
import { runScenario3 } from "../scenarios/scenario3.js";
import { runScenario4 } from "../scenarios/scenario4.js";
import { runScenario5 } from "../scenarios/scenario5.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function getLocalBaseUrl(req: Request): string {
  const port = req.socket?.localPort || 4200;
  return `http://127.0.0.1:${port}`;
}

export function createDashboardRouter(db: DatabaseInstance): Router {
  const router = Router();
  let duplicateRejections = 0;
  let lastRejectedRequestId: string | null = null;
  let scenarioLock: Promise<void> = Promise.resolve();

  const withScenarioLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    const previous = scenarioLock;
    let release!: () => void;
    scenarioLock = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  };

  const captureLogs = async <T>(fn: () => Promise<T>): Promise<{ result: T; logs: string[] }> => {
    const logs: string[] = [];
    const origLog = console.log;
    const origWarn = console.warn;
    const origError = console.error;

    const pushFormatted = (args: unknown[]) => {
      const formatted = util.format(...args);
      for (const line of formatted.split(/\r?\n/)) {
        if (line.trim().length > 0) {
          logs.push(line);
        }
      }
    };

    console.log = (...args: unknown[]) => {
      pushFormatted(args);
      origLog.apply(console, args);
    };
    console.warn = (...args: unknown[]) => {
      pushFormatted(args);
      origWarn.apply(console, args);
    };
    console.error = (...args: unknown[]) => {
      pushFormatted(args);
      origError.apply(console, args);
    };

    try {
      const result = await fn();
      return { result, logs };
    } finally {
      console.log = origLog;
      console.warn = origWarn;
      console.error = origError;
    }
  };

  // GET /api/dialogs - Returns all dialogs from SQLite
  router.get("/api/dialogs", (_req: Request, res: Response) => {
    try {
      const stmt = db.prepare(
        "SELECT dialog_id, task_id, state, seq, origin_adapter, schema_version, created_at, updated_at FROM dialogs ORDER BY created_at DESC"
      );
      const rows = stmt.all();
      res.json({ dialogs: rows });
    } catch (err: any) {
      res.status(500).json({ error: "DB_ERROR", message: err.message });
    }
  });

  // GET /api/requests - Returns all requests from SQLite with per-request side_effects count
  router.get("/api/requests", (_req: Request, res: Response) => {
    try {
      const stmt = db.prepare(
        `SELECT r.dialog_id,
                r.request_id,
                r.payload_hash,
                r.attempts,
                r.first_seen_at,
                (SELECT COUNT(*) FROM side_effects s WHERE s.dialog_id = r.dialog_id AND s.request_id = r.request_id) AS side_effects_count
         FROM requests r
         ORDER BY r.first_seen_at DESC`
      );
      const rows = stmt.all();
      res.json({ requests: rows });
    } catch (err: any) {
      res.status(500).json({ error: "DB_ERROR", message: err.message });
    }
  });

  // GET /api/side-effects - Returns side effects count, list, and duplicate rejection indicator
  router.get("/api/side-effects", (_req: Request, res: Response) => {
    try {
      const stmt = db.prepare(
        "SELECT effect_id, dialog_id, request_id, effect_type, effect_data, created_at FROM side_effects ORDER BY effect_id DESC"
      );
      const rows = stmt.all();
      const countStmt = db.prepare("SELECT COUNT(*) as cnt FROM side_effects");
      const count = (countStmt.get() as { cnt: number })?.cnt || 0;

      const supStmt = db.prepare(
        "SELECT COALESCE(SUM(attempts - 1), 0) as cnt FROM requests WHERE attempts > 1"
      );
      const duplicatesSuppressed = (supStmt.get() as { cnt: number })?.cnt || 0;
      const totalDuplicatesRejected = duplicatesSuppressed + duplicateRejections;

      let resolvedLastRejected = lastRejectedRequestId;
      if (!resolvedLastRejected && duplicatesSuppressed > 0) {
        const lastDupRow = db
          .prepare("SELECT request_id FROM requests WHERE attempts > 1 ORDER BY first_seen_at DESC LIMIT 1")
          .get() as { request_id: string } | undefined;
        resolvedLastRejected = lastDupRow?.request_id || null;
      }

      res.json({
        count,
        effects: rows,
        duplicates_suppressed: duplicatesSuppressed,
        conflict_rejections: duplicateRejections,
        duplicate_rejected: totalDuplicatesRejected > 0,
        duplicates_rejected_count: totalDuplicatesRejected,
        last_rejected_request_id: resolvedLastRejected
      });
    } catch (err: any) {
      res.status(500).json({ error: "DB_ERROR", message: err.message });
    }
  });

  // POST /api/scenarios/:n/run - Runs scenario n (1..5) and returns step-by-step log lines
  router.post("/api/scenarios/:n/run", async (req: Request, res: Response) => {
    const n = String(req.params.n);
    if (!["1", "2", "3", "4", "5"].includes(n)) {
      res.status(400).json({ error: "INVALID_SCENARIO", message: `Unknown scenario '${n}'. Expected 1..5.` });
      return;
    }

    const baseUrl = getLocalBaseUrl(req);

    try {
      const output = await withScenarioLock(async () => {
        faultInjector.reset();
        return captureLogs(async () => {
          if (n === "1") return runScenario1(baseUrl);
          if (n === "2") return runScenario2(baseUrl);
          if (n === "3") return runScenario3(4204, "./demo_ui_scenario3.db");
          if (n === "4") return runScenario4(baseUrl);
          return runScenario5(baseUrl);
        });
      });

      for (const line of output.logs) {
        if (line.includes("[ENGINE_IDEMPOTENCY]") || line.includes("[ENGINE_CONFLICT]")) {
          const reqMatch = line.match(/request='([^']+)'/);
          if (reqMatch?.[1]) {
            lastRejectedRequestId = reqMatch[1];
          }
          if (line.includes("[ENGINE_CONFLICT]")) {
            duplicateRejections += 1;
          }
        }
      }

      res.json({
        scenario: Number(n),
        success: Boolean(output.result?.success),
        result: output.result,
        logs: output.logs
      });
    } catch (err: any) {
      res.status(500).json({
        scenario: Number(n),
        success: false,
        error: "SCENARIO_FAILED",
        message: err.message,
        logs: [`[ERROR] Scenario ${n} failed: ${err.message}`]
      });
    }
  });

  // POST /api/reset - Clears the demo database
  router.post("/api/reset", (_req: Request, res: Response) => {
    try {
      db.exec("DELETE FROM side_effects; DELETE FROM requests; DELETE FROM dialogs;");
      faultInjector.reset();
      duplicateRejections = 0;
      lastRejectedRequestId = null;
      res.json({ status: "ok", message: "Demo database cleared." });
    } catch (err: any) {
      res.status(500).json({ error: "RESET_ERROR", message: err.message });
    }
  });

  return router;
}

export function attachDashboard(app: Express, db: DatabaseInstance) {
  // CORS middleware for dashboard access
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

  // Mount dashboard API endpoints
  app.use(createDashboardRouter(db));

  // Redirect root to dashboard
  app.get("/", (_req: Request, res: Response) => {
    res.redirect("/dashboard");
  });

  // Serve static dashboard HTML page
  const dashboardDir = __dirname;
  app.use("/dashboard", express.static(dashboardDir));
  app.get("/dashboard", (_req: Request, res: Response) => {
    res.sendFile(path.join(dashboardDir, "index.html"));
  });
}
