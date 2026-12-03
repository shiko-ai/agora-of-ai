import { appendFileSync } from "node:fs";

// Read to EOF even after reaching the limit so the producer keeps its own exit status.
async function captureDiagnostics() {
  const phase = process.argv[2];
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (!summary || !["container", "import"].includes(phase)) {
    throw Error("Missing diagnostic destination or phase");
  }
  const retained = Buffer.alloc(phase === "container" ? 64 * 1024 : 8 * 1024);
  let length = 0;
  let truncated = false;
  for await (const chunk of process.stdin) {
    const copied = chunk.copy(retained, length, 0, Math.min(chunk.length, retained.length - length));
    length += copied;
    if (copied < chunk.length) truncated = true;
  }
  if (!length) return;

  const text = retained.toString("utf8", 0, length)
    .replace(/\r\n/g, "\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "\uFFFD")
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const title = phase === "container" ? "Container diagnostics" : "Result import diagnostics";
  const note = truncated ? "\nAdditional diagnostic output was omitted.\n" : "";
  appendFileSync(summary, `\n#### ${title}\n\n<pre>${text}</pre>\n${note}`, "utf8");
}

try {
  await captureDiagnostics();
} catch {
  // The Actions runner may interpret step output. Only this fixed message goes there.
  console.error("Could not record validation diagnostics in the job summary.");
  process.exitCode = 1;
}
