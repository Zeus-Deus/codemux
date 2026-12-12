// EOF alone doesn't cancel a pending HTTP response. Simulate the late write
// and an independent job started by the CLI before the helper dies.
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

if (process.argv[2] === "background-job") {
  writeFileSync("ready", "ok");
  for (let i = 0; i < 150 && !existsSync("result"); i++) await delay(20);
  writeFileSync("job", "finished");
} else {
  process.on("SIGTERM", () => {
    writeFileSync("result", "stopped");
    process.exit(0);
  });
  spawn(process.execPath, [process.argv[1], "background-job"], { stdio: "ignore" }).unref();
  setTimeout(() => writeFileSync("result", "late"), 1500);
}
