import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { z } from "zod";

const result = z.object({
  exitCode: z.int(),
  stdout: z.string().max(8192),
  stderr: z.string().max(8192),
});

// Only the interpreter bundle is readable. Pass untrusted commands and files
// over stdin so neither appears in process listings or executable source.
const interpreter = `
const { Bash } = require(process.argv[1]);
globalThis.fetch = undefined;
globalThis.WebSocket = undefined;
process.stdin.setEncoding("utf8");
let source = "";
process.stdin.on("data", chunk => source += chunk);
process.stdin.on("end", async () => {
  const { files, command } = JSON.parse(source);
  const shell = new Bash({
    files, cwd: "/workspace", python: false, javascript: false,
    commands: [
      "cat", "ls", "find", "grep", "sort", "head", "tail", "wc", "uniq",
      "cut", "tr", "sed", "awk", "jq", "echo", "printf", "pwd", "mkdir", "cp",
      "mv", "rm", "touch", "basename", "dirname", "diff", "seq", "env", "sleep"
    ],
    executionLimits: {
      maxCommandCount: 512, maxLoopIterations: 1024, maxExecutionTimeMs: 2000,
      maxFileSystemBytes: 4194304, maxOutputSize: 8192, maxStringLength: 1048576
    }
  });
  const { exitCode, stdout, stderr } = await shell.exec(command);
  process.stdout.write(JSON.stringify({ exitCode, stdout, stderr }));
});
`;

export function executeCommand(command: string, files: Record<string, string>, signal: AbortSignal) {
  signal.throwIfAborted();
  const bundle = createRequire(import.meta.url).resolve("just-bash");
  const args = [
    "--permission",
    "--allow-fs-read=" + bundle,
    "--disallow-code-generation-from-strings",
    "--max-old-space-size=64",
    "-e",
    interpreter,
    bundle,
  ];
  const snapshot = Object.fromEntries(
    Object.entries(files).map(([path, content]) => ["/workspace/" + path, content]),
  );
  return new Promise<z.infer<typeof result>>((resolve, reject) => {
    const child = execFile(
      process.execPath,
      args,
      {
        cwd: "/",
        env: { NODE_ENV: "production" },
        encoding: "utf8",
        timeout: 3000,
        killSignal: "SIGKILL",
        maxBuffer: 65536,
        signal,
      },
      (error, stdout) => {
        if (signal.aborted) return reject(signal.reason);
        if (error) {
          resolve({ exitCode: 125, stdout: "", stderr: "Virtual command stopped or exceeded limits" });
          return;
        }
        try {
          resolve(result.parse(JSON.parse(stdout)));
        } catch (cause) {
          reject(new Error("Invalid virtual command response", { cause }));
        }
      },
    );
    child.stdin?.on("error", (error) => {
      if (!signal.aborted && !("code" in error && error.code === "EPIPE")) reject(error);
    });
    child.stdin?.end(JSON.stringify({ command, files: snapshot }));
  });
}
