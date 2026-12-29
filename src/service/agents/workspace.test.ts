import { executeCommand } from "./workspace-shell";
import { expect, it } from "vitest";
import { delegation, relative } from "./workspace-grants";

it("denies ambiguous paths and unknown delegated tools", () => {
  for (const path of ["/etc", "x/../y", "abc//def", "./x", "x\\y", "x\0"]) {
    expect(relative.safeParse(path).success).toBe(false);
  }
  expect(delegation.safeParse({ path: "src", tools: ["execute_command"] }).success).toBe(false);
});

it("runs pipelines with temporary writes and blocks host access and bridges", async () => {
  const signal = new AbortController().signal;
  const command = 'grep a notes | sort > result; cat result; echo "\$AGENT_TEST_DATABASE_URL"';
  expect(await executeCommand(command, { notes: "z\nba\naa\n" }, signal)).toEqual({
    exitCode: 0,
    stdout: "aa\nba\n\n",
    stderr: "",
  });
  for (const probe of [
    "cat result",
    "cat /etc/passwd",
    "node -v",
    "python -V",
    "js-exec 1",
    "curl https://example.invalid",
  ]) {
    const blocked = await executeCommand(probe, {}, signal);
    expect(blocked.exitCode).toBeGreaterThan(0);
    expect(blocked.stdout).toBe("");
  }
  expect((await executeCommand("while :; do :; done", {}, signal)).exitCode).toBeGreaterThan(0);
  expect((await executeCommand("yes x | head -c 99999", {}, signal)).stdout.length).toBeLessThanOrEqual(8192);
  const controller = new AbortController();
  const running = executeCommand("while :; do :; done", {}, controller.signal);
  controller.abort();
  await expect(running).rejects.toMatchObject({ name: "AbortError" });
}, 15000);
