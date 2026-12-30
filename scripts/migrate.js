// Applies pending migrations before the server starts. While Railway swaps
// versions the old one can still hold every database connection, so a full
// or unreachable database is retried; any other failure stops the deploy.
const { spawnSync } = require("child_process");

const ATTEMPTS = 12;
const WAIT_MS = 10_000;
const RETRYABLE = /max clients|too many (clients|connections)|remaining connection slots|P1001|P1002/i;

for (let attempt = 1; ; attempt++) {
  const run = spawnSync(process.execPath, [require.resolve("prisma/build/index.js"), "migrate", "deploy"], { encoding: "utf8" });
  const output = `${run.stdout ?? ""}${run.stderr ?? ""}`;
  process.stdout.write(output);
  if (run.status === 0) break;
  if (!RETRYABLE.test(output) || attempt === ATTEMPTS) process.exit(1);
  console.log(`Database busy, retrying migrations (${attempt}/${ATTEMPTS})...`);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, WAIT_MS);
}
