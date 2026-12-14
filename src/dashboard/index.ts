import fs from "node:fs";
import path from "node:path";
import util from "node:util";
import { DatabaseSync } from "node:sqlite";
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

const SCENARIO_3_DB_PATH = "./demo_ui_scenario3.db";

function getLocalBaseUrl(req: Request): string {
  const port = req.socket?.localPort || 4200;
  return `http://127.0.0.1:${port}`;
}

function createSnapshotDatabase(): DatabaseSync {
  const memDb = new DatabaseSync(":memory:");
  const schemaPath = path.join(__dirname, "../core/schema.sql");
  const schemaSql = fs.readFileSync(schemaPath, "utf-8");
  memDb.exec(schemaSql);
  return memDb;
}

function copyScenario3RowsInto(targetDb: DatabaseSync, sourceDbPath: string): void {
  if (!fs.existsSync(sourceDbPath)) return;
  const srcDb = new DatabaseSync(sourceDbPath, { readOnly: true });
  try {
    const dialogs = srcDb.prepare("SELECT * FROM dialogs").all() as Array<Record<string, any>>;
    const requests = srcDb.prepare("SELECT * FROM requests").all() as Array<Record<string, any>>;
    const effects = srcDb.prepare("SELECT * FROM side_effects").all() as Array<Record<string, any>>;

    targetDb.exec("DELETE FROM side_effects; DELETE FROM requests; DELETE FROM dialogs;");

    const insDialog = targetDb.prepare(
      "INSERT INTO dialogs (dialog_id, task_id, state, seq, origin_adapter, schema_version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    );
    for (const d of dialogs) {
      insDialog.run(d.dialog_id, d.task_id, d.state, d.seq, d.origin_adapter, d.schema_version, d.created_at, d.updated_at);
    }

    const insEffect = targetDb.prepare(
      "INSERT INTO side_effects (effect_id, dialog_id, request_id, effect_type, effect_data, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    );
    for (const e of effects) {
      insEffect.run(e.effect_id, e.dialog_id, e.request_id, e.effect_type, e.effect_data, e.created_at);
    }

    const insReq = targetDb.prepare(
      "INSERT INTO requests (dialog_id, request_id, payload_hash, response_json, attempts, first_seen_at) VALUES (?, ?, ?, ?, ?, ?)"
    );
    for (const r of requests) {
      insReq.run(r.dialog_id, r.request_id, r.payload_hash, r.response_json, r.attempts, r.first_seen_at);
    }
  } finally {
    srcDb.close();
  }
}

export function createDashboardRouter(db: DatabaseInstance): Router {
  const router = Router();
  const scenario3Db = createSnapshotDatabase();

  let activeScenario: number | null = null;
  let mainConflicts = 0;
  let mainIllegalTransitions = 0;
  let mainLastRejectedId: string | null = null;
  let scen3Conflicts = 0;
  let scen3IllegalTransitions = 0;
  let scen3LastRejectedId: string | null = null;
  let scenarioLock: Promise<void> = Promise.resolve();

  const getActiveDb = (): DatabaseSync => (activeScenario === 3 ? scenario3Db : db);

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

  const captureLogs = async <T>(
    fn: () => Promise<T>,
    onLine?: (line: string) => void
  ): Promise<{ result: T; logs: string[] }> => {
    const logs: string[] = [];
    const origLog = console.log;
    const origWarn = console.warn;
    const origError = console.error;

    const pushFormatted = (args: unknown[]) => {
      const formatted = util.format(...args);
      for (const line of formatted.split(/\r?\n/)) {
        if (line.trim().length > 0) {
          logs.push(line);
          onLine?.(line);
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

  // GET /api/dialogs - Returns dialogs from the active scenario's SQLite database
  router.get("/api/dialogs", (_req: Request, res: Response) => {
    try {
      const targetDb = getActiveDb();
      const stmt = targetDb.prepare(
        "SELECT dialog_id, task_id, state, seq, origin_adapter, schema_version, created_at, updated_at FROM dialogs ORDER BY created_at DESC"
      );
      const rows = stmt.all();
      res.json({
        active_scenario: activeScenario,
        db_source: activeScenario === 3 ? SCENARIO_3_DB_PATH : "engine default DB",
        dialogs: rows
      });
    } catch (err: any) {
      res.status(500).json({ error: "DB_ERROR", message: err.message });
    }
  });

  // GET /api/requests - Returns requests from the active scenario's SQLite DB with per-request side_effects count
  router.get("/api/requests", (_req: Request, res: Response) => {
    try {
      const targetDb = getActiveDb();
      const stmt = targetDb.prepare(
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
      res.json({
        active_scenario: activeScenario,
        requests: rows
      });
    } catch (err: any) {
      res.status(500).json({ error: "DB_ERROR", message: err.message });
    }
  });

  // GET /api/side-effects - Returns side effects count, list, and per-type rejection counts
  router.get("/api/side-effects", (_req: Request, res: Response) => {
    try {
      const targetDb = getActiveDb();
      const stmt = targetDb.prepare(
        "SELECT effect_id, dialog_id, request_id, effect_type, effect_data, created_at FROM side_effects ORDER BY effect_id DESC"
      );
      const rows = stmt.all();
      const countStmt = targetDb.prepare("SELECT COUNT(*) as cnt FROM side_effects");
      const count = (countStmt.get() as { cnt: number })?.cnt || 0;

      const supStmt = targetDb.prepare(
        "SELECT COALESCE(SUM(attempts - 1), 0) as cnt FROM requests WHERE attempts > 1"
      );
      const duplicates = (supStmt.get() as { cnt: number })?.cnt || 0;

      const conflicts = activeScenario === 3 ? scen3Conflicts : mainConflicts;
      const illegalTransitions = activeScenario === 3 ? scen3IllegalTransitions : mainIllegalTransitions;
      let lastRejectedId = activeScenario === 3 ? scen3LastRejectedId : mainLastRejectedId;

      if (!lastRejectedId && duplicates > 0) {
        const lastDupRow = targetDb
          .prepare("SELECT request_id FROM requests WHERE attempts > 1 ORDER BY first_seen_at DESC LIMIT 1")
          .get() as { request_id: string } | undefined;
        lastRejectedId = lastDupRow?.request_id || null;
      }

      const totalRejected = duplicates + conflicts + illegalTransitions;

      res.json({
        active_scenario: activeScenario,
        count,
        effects: rows,
        rejections: {
          duplicates,
          conflicts,
          illegal_transitions: illegalTransitions,
          total: totalRejected,
          last_rejected_request_id: lastRejectedId
        },
        // Keep flat aliases for backward compatibility
        duplicates_rejected_count: totalRejected,
        duplicate_rejected: totalRejected > 0,
        last_rejected_request_id: lastRejectedId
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
    const scenarioNum = Number(n);

    try {
      const output = await withScenarioLock(async () => {
        faultInjector.reset();
        return captureLogs(
          async () => {
            if (n === "1") return runScenario1(baseUrl);
            if (n === "2") return runScenario2(baseUrl);
            if (n === "3") return runScenario3(4204, SCENARIO_3_DB_PATH);
            if (n === "4") return runScenario4(baseUrl);
            return runScenario5(baseUrl);
          },
          (line) => {
            // Snapshot Scenario 3's SQLite DB right after assertions log, before runScenario3 unlinks it
            if (n === "3" && line.includes("[SCENARIO_3] Scenario 3 result:")) {
              try {
                copyScenario3RowsInto(scenario3Db, SCENARIO_3_DB_PATH);
              } catch (snapErr) {
                console.error("[DASHBOARD_SNAPSHOT_WARN] Failed to snapshot Scenario 3 DB:", snapErr);
              }
            }
          }
        );
      });

      activeScenario = scenarioNum;

      for (const line of output.logs) {
        if (line.includes("[ENGINE_IDEMPOTENCY]")) {
          const reqMatch = line.match(/request='([^']+)'/);
          if (reqMatch?.[1]) {
            if (scenarioNum === 3) scen3LastRejectedId = reqMatch[1];
            else mainLastRejectedId = reqMatch[1];
          }
        }
        if (line.includes("[ENGINE_CONFLICT]")) {
          const reqMatch = line.match(/request='([^']+)'/);
          if (scenarioNum === 3) {
            scen3Conflicts += 1;
            if (reqMatch?.[1]) scen3LastRejectedId = reqMatch[1];
          } else {
            mainConflicts += 1;
            if (reqMatch?.[1]) mainLastRejectedId = reqMatch[1];
          }
        }
        if (line.includes("[ENGINE_REJECT]")) {
          if (scenarioNum === 3) scen3IllegalTransitions += 1;
          else mainIllegalTransitions += 1;
        }
        // Scenario 5 logs the rejected late request_id in correlation_id
        if (n === "5" && line.includes("correlation_id:")) {
          const corrMatch = line.match(/correlation_id:\s*'([^']+)'/);
          if (corrMatch?.[1]) {
            mainLastRejectedId = corrMatch[1];
          }
        }
      }

      res.json({
        scenario: scenarioNum,
        success: Boolean(output.result?.success),
        result: output.result,
        logs: output.logs
      });
    } catch (err: any) {
      res.status(500).json({
        scenario: scenarioNum,
        success: false,
        error: "SCENARIO_FAILED",
        message: err.message,
        logs: [`[ERROR] Scenario ${n} failed: ${err.message}`]
      });
    }
  });

  // POST /api/reset - Clears the demo databases and counters
  router.post("/api/reset", (_req: Request, res: Response) => {
    try {
      db.exec("DELETE FROM side_effects; DELETE FROM requests; DELETE FROM dialogs;");
      scenario3Db.exec("DELETE FROM side_effects; DELETE FROM requests; DELETE FROM dialogs;");
      faultInjector.reset();
      activeScenario = null;
      mainConflicts = 0;
      mainIllegalTransitions = 0;
      mainLastRejectedId = null;
      scen3Conflicts = 0;
      scen3IllegalTransitions = 0;
      scen3LastRejectedId = null;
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
