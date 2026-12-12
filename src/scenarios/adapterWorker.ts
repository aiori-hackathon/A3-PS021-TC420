import fs from "node:fs";
import { AdapterAMcpClient } from "../adapters/adapterA.js";

/**
 * Standalone Adapter A (MCP) child-process worker for Scenario 3 (R3).
 * Persists its correlated { dialog_id, task_id } to a local checkpoint file so that
 * when this adapter process is killed (SIGKILL) and restarted, it recovers task identity
 * and resumes the exact same dialog against the engine.
 */
interface AdapterCheckpoint {
  dialog_id: string;
  task_id: string;
  next_seq: number;
}

async function main() {
  const baseUrl = process.env.BASE_URL || "http://127.0.0.1:4203";
  const stateFile = process.env.STATE_FILE;
  const mode = process.env.MODE; // "init" | "resume"

  if (!stateFile || !mode) {
    throw new Error("STATE_FILE and MODE environment variables are required.");
  }

  const clientA = new AdapterAMcpClient(baseUrl);

  if (mode === "init") {
    const dialogId = process.env.DIALOG_ID;
    const taskId = process.env.TASK_ID;
    if (!dialogId || !taskId) {
      throw new Error("DIALOG_ID and TASK_ID are required in init mode.");
    }

    // Save correlated identity to local adapter store before sending
    const checkpoint: AdapterCheckpoint = { dialog_id: dialogId, task_id: taskId, next_seq: 0 };
    fs.writeFileSync(stateFile, JSON.stringify(checkpoint), "utf-8");

    await clientA.send({
      jsonrpc: "2.0",
      id: "req-scen3-mcp-submit",
      method: "dialog/submit",
      params: {
        dialog_id: dialogId,
        task_id: taskId,
        seq: 0,
        arguments: { prompt: "Generate Quarterly Compliance Report" }
      }
    });

    await clientA.send({
      jsonrpc: "2.0",
      id: "req-scen3-mcp-ack",
      method: "dialog/ack",
      params: {
        dialog_id: dialogId,
        task_id: taskId,
        seq: 1,
        arguments: { worker: "mcp-agent-lead" }
      }
    });

    const workRes = await clientA.send({
      jsonrpc: "2.0",
      id: "req-scen3-mcp-work",
      method: "dialog/start_work",
      params: {
        dialog_id: dialogId,
        task_id: taskId,
        seq: 2,
        arguments: { priority: "HIGH", memory_budget: "8GB" }
      }
    });

    if (workRes.error || workRes.result?.state !== "WORKING") {
      throw new Error(`Adapter A worker failed to reach WORKING: ${JSON.stringify(workRes)}`);
    }

    // Persist seq progress and stay alive until killed by Scenario 3 harness
    fs.writeFileSync(
      stateFile,
      JSON.stringify({ dialog_id: dialogId, task_id: taskId, next_seq: 3 }),
      "utf-8"
    );

    console.log(`[ADAPTER_A_PROCESS] PID=${process.pid} reached state=WORKING for dialog=${dialogId}, task=${taskId}`);
    process.send?.({ ready: true, state: workRes.result.state });

    // Keep process alive so parent can SIGKILL it mid-WORKING
    setInterval(() => {}, 1000);
    return;
  }

  if (mode === "resume") {
    // Recover dialog_id and task_id exclusively from persisted adapter checkpoint
    const saved = JSON.parse(fs.readFileSync(stateFile, "utf-8")) as AdapterCheckpoint;
    console.log(
      `[ADAPTER_A_PROCESS] Restarted PID=${process.pid}; recovered from local store: dialog=${saved.dialog_id}, task=${saved.task_id}`
    );

    // Continue the exact same dialog after both adapter and engine restarts
    const inputReqRes = await clientA.send({
      jsonrpc: "2.0",
      id: "req-scen3-mcp-input",
      method: "dialog/request_input",
      params: {
        dialog_id: saved.dialog_id,
        task_id: saved.task_id,
        seq: saved.next_seq,
        arguments: { clarification: "Confirm compliance sign-off after adapter restart" }
      }
    });

    if (inputReqRes.error || inputReqRes.result?.state !== "INPUT_REQUIRED") {
      throw new Error(`Restarted Adapter A failed to resume dialog: ${JSON.stringify(inputReqRes)}`);
    }

    console.log(
      `[ADAPTER_A_PROCESS] Restarted PID=${process.pid} transitioned dialog=${saved.dialog_id} to state=${inputReqRes.result.state} (task_id=${inputReqRes.result.task_id})`
    );
    process.send?.({
      resumed: true,
      dialogId: inputReqRes.result.dialog_id,
      taskId: inputReqRes.result.task_id,
      state: inputReqRes.result.state
    });
    process.exit(0);
  }

  throw new Error(`Unsupported MODE='${mode}'`);
}

main().catch((err) => {
  console.error(`[ADAPTER_A_PROCESS_ERROR]`, err);
  process.exit(1);
});
