import { fork, ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AdapterBA2AClient } from "../adapters/adapterB.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function startServerProcess(port: number, dbPath: string): Promise<ChildProcess> {
  const serverPath = path.resolve(__dirname, "../core/server.ts");
  const child = fork(serverPath, [], {
    execArgv: ["--import", "tsx"],
    env: { ...process.env, PORT: String(port), DB_PATH: dbPath },
    stdio: "pipe"
  });

  // Wait for health endpoint to respond
  const startTime = Date.now();
  while (Date.now() - startTime < 10000) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.ok) {
        return child;
      }
    } catch {
      // Server not ready yet
    }
    await new Promise((r) => setTimeout(r, 200));
  }

  child.kill("SIGKILL");
  throw new Error(`Timeout waiting for engine server process to start on port ${port}`);
}

async function startAdapterAInitProcess(params: {
  baseUrl: string;
  stateFile: string;
  dialogId: string;
  taskId: string;
}): Promise<ChildProcess> {
  const workerPath = path.resolve(__dirname, "./adapterWorker.ts");
  const child = fork(workerPath, [], {
    execArgv: ["--import", "tsx"],
    env: {
      ...process.env,
      MODE: "init",
      BASE_URL: params.baseUrl,
      STATE_FILE: params.stateFile,
      DIALOG_ID: params.dialogId,
      TASK_ID: params.taskId
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"]
  });

  child.stdout?.on("data", (d) => process.stdout.write(d));
  child.stderr?.on("data", (d) => process.stderr.write(d));

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timeout waiting for Adapter A init worker")), 10000);
    child.on("message", (msg: any) => {
      if (msg?.ready) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Adapter A init worker exited prematurely with code ${code}`));
    });
  });

  return child;
}

async function runAdapterAResumeProcess(params: {
  baseUrl: string;
  stateFile: string;
}): Promise<{ dialogId: string; taskId: string; state: string }> {
  const workerPath = path.resolve(__dirname, "./adapterWorker.ts");
  // Note: DIALOG_ID and TASK_ID are intentionally NOT passed; the restarted adapter recovers them from STATE_FILE.
  const child = fork(workerPath, [], {
    execArgv: ["--import", "tsx"],
    env: {
      ...process.env,
      MODE: "resume",
      BASE_URL: params.baseUrl,
      STATE_FILE: params.stateFile
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"]
  });

  child.stdout?.on("data", (d) => process.stdout.write(d));
  child.stderr?.on("data", (d) => process.stderr.write(d));

  return new Promise((resolve, reject) => {
    let payload: { dialogId: string; taskId: string; state: string } | null = null;
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("Timeout waiting for Adapter A resume worker"));
    }, 10000);

    child.on("message", (msg: any) => {
      if (msg?.resumed) {
        payload = { dialogId: msg.dialogId, taskId: msg.taskId, state: msg.state };
      }
    });

    child.on("exit", (code) => {
      clearTimeout(timer);
      if (code === 0 && payload) {
        resolve(payload);
      } else {
        reject(new Error(`Adapter A resume worker failed with exit code ${code}`));
      }
    });
  });
}

async function stopProcess(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.killed || child.exitCode !== null) {
      resolve();
      return;
    }
    child.once("exit", () => resolve());
    child.kill("SIGKILL");
    // Fallback timer
    setTimeout(resolve, 1000);
  });
}

/**
 * Scenario 3: Real ungraceful process crashes (both Adapter A and Engine) mid-WORKING,
 * restart recovery, and cross-adapter continuation (Adapter A -> Adapter B).
 *
 * Sequence:
 * 1. Spawn engine process #1 and Adapter A child process #1.
 * 2. Adapter A submits, acks, and starts work -> State is WORKING.
 * 3. KILL Adapter A process #1 AND Engine process #1 with SIGKILL (hard crash simulation).
 * 4. Verify engine process #1 is dead.
 * 5. Spawn engine process #2 against the EXACT same SQLite database file.
 * 6. Spawn Adapter A process #2 (recovers dialog_id and task_id from adapter checkpoint) and requests input -> INPUT_REQUIRED.
 * 7. Adapter B (A2A-style) resumes and completes the dialog using the same dialog_id and task_id -> COMPLETED.
 */
export async function runScenario3(
  port: number = 4203,
  dbPath: string = "./scenario3_recovery.db"
): Promise<{
  success: boolean;
  dialogId: string;
  taskId: string;
  originAdapter: string;
  completingAdapter: string;
  finalState: string;
  details: string;
}> {
  console.log("\n================================================================================");
  console.log(">>> RUNNING SCENARIO 3: Hard Crash (Adapter + Engine) + Interoperability Between Our Two Mock Adapters (A -> B)");
  console.log("================================================================================");

  const adapterStateFile = `${dbPath}.adapterA.json`;

  // Clean previous DB and adapter checkpoint if existing
  for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, adapterStateFile]) {
    if (fs.existsSync(f)) fs.unlinkSync(f);
  }

  const baseUrl = `http://127.0.0.1:${port}`;
  const dialogId = `dlg-cross-adapt-${Date.now()}`;
  const taskId = `tsk-stable-${Date.now()}`;

  // Step 1: Start Engine Process #1
  console.log(`[SCENARIO_3] Step 1: Spawning Engine Process #1 on ${baseUrl} (PID tracked)...`);
  let serverProcess = await startServerProcess(port, dbPath);
  console.log(`[SCENARIO_3] Engine Process #1 active with PID: ${serverProcess.pid}`);

  // Step 2: Spawn Adapter A Process #1 and advance dialog to WORKING
  console.log(`[SCENARIO_3] Step 2: Spawning Adapter A (MCP) Process #1 to submit and reach WORKING...`);
  const adapterAProcess = await startAdapterAInitProcess({
    baseUrl,
    stateFile: adapterStateFile,
    dialogId,
    taskId
  });
  console.log(`[SCENARIO_3] Adapter A Process #1 active with PID: ${adapterAProcess.pid} at state WORKING`);

  // Step 3: Hard crash BOTH Adapter A process #1 and Engine process #1 mid-WORKING
  console.log(
    `[SCENARIO_3] Step 3: Simulating HARD PROCESS CRASH mid-WORKING (killing Adapter A PID ${adapterAProcess.pid} and Engine PID ${serverProcess.pid})...`
  );
  await stopProcess(adapterAProcess);
  await stopProcess(serverProcess);

  // Step 4: Verify engine process is terminated
  let isDown = false;
  try {
    await fetch(`${baseUrl}/health`);
  } catch {
    isDown = true;
  }
  console.log(`[SCENARIO_3] Verified engine process is dead: ${isDown}`);

  // Step 5: Restart Engine Process #2 pointing to the same SQLite DB
  console.log(`[SCENARIO_3] Step 5: Restarting Engine Process #2 against identical DB (${dbPath})...`);
  serverProcess = await startServerProcess(port, dbPath);
  console.log(`[SCENARIO_3] Engine Process #2 restarted with PID: ${serverProcess.pid}`);

  // Step 6: Verify persisted state on engine & restart Adapter A Process #2
  const diagRes = await fetch(`${baseUrl}/api/dialog/${dialogId}`);
  const recoveredDialog = (await diagRes.json()) as { dialog_id: string; task_id: string; state: string; seq: number };
  console.log(`[SCENARIO_3] Engine state recovered after reboot:`);
  console.log(` - Dialog ID: ${recoveredDialog.dialog_id}`);
  console.log(` - Stable Task ID: ${recoveredDialog.task_id}`);
  console.log(` - Preserved State: ${recoveredDialog.state} (Expected: WORKING)`);

  console.log(`[SCENARIO_3] Step 6: Restarting Adapter A Process #2 (recovering task identity from checkpoint)...`);
  const adapterResume = await runAdapterAResumeProcess({
    baseUrl,
    stateFile: adapterStateFile
  });
  console.log(
    `[SCENARIO_3] Restarted Adapter A preserved dialog=${adapterResume.dialogId}, task=${adapterResume.taskId}, transitioned to ${adapterResume.state}`
  );

  // Step 7: Adapter B (A2A-style) continues and completes the dialog
  console.log(`[SCENARIO_3] Step 7: Adapter B (A2A) continues the correlated dialog and completes it...`);
  const clientB = new AdapterBA2AClient(baseUrl);

  const resumeRes = await clientB.send({
    message_type: "task_resume",
    message_id: "req-scen3-a2a-resume",
    task_context: {
      dialog_id: dialogId,
      task_id: taskId,
      sequence_num: 4
    },
    body: {
      details: { approved_by: "compliance-reviewer" }
    }
  });

  const completeRes = await clientB.send({
    message_type: "task_complete",
    message_id: "req-scen3-a2a-complete",
    task_context: {
      dialog_id: dialogId,
      task_id: taskId,
      sequence_num: 5
    },
    body: {
      details: {
        output_report_uri: "s3://reports/q4_compliance.pdf",
        rows_processed: 452000
      }
    }
  });

  console.log(`[SCENARIO_3] Adapter B completion result:`);
  console.log(` - Status after resume: ${resumeRes.status}`);
  console.log(` - Final Status: ${completeRes.status}`);
  console.log(` - Correlation ID: ${completeRes.correlation_id}`);
  console.log(` - Side Effect Executed: ${completeRes.effect_executed}`);

  // Step 8: Final assertions
  const finalDiag = await (await fetch(`${baseUrl}/api/dialog/${dialogId}`)).json();
  const passed =
    recoveredDialog.state === "WORKING" &&
    recoveredDialog.task_id === taskId &&
    adapterResume.dialogId === dialogId &&
    adapterResume.taskId === taskId &&
    adapterResume.state === "INPUT_REQUIRED" &&
    completeRes.status === "COMPLETED" &&
    finalDiag.state === "COMPLETED";

  console.log(`[SCENARIO_3] Scenario 3 result: ${passed ? "PASSED" : "FAILED"}`);

  // Cleanup child process
  await stopProcess(serverProcess);

  // Cleanup temp DB and adapter checkpoint files
  try {
    for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, adapterStateFile]) {
      if (fs.existsSync(f)) fs.unlinkSync(f);
    }
  } catch {}

  return {
    success: passed,
    dialogId,
    taskId,
    originAdapter: "adapter-a-mcp",
    completingAdapter: "adapter-b-a2a",
    finalState: finalDiag.state,
    details: `Task survived both Adapter A and Engine crashes, recovered task_id, completed across adapters (A -> B)`
  };
}
