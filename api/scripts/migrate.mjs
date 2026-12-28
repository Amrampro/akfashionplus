import "dotenv/config";
import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import mysql from "mysql2/promise";

// Existing installations only run pending increments, never the baseline again.
const baseline = "commercial_014";
const increments = ["commercial_015", "commercial_016", "commercial_017", "commercial_018", "commercial_019", "commercial_020", "commercial_021", "commercial_022", "commercial_023", "commercial_024"];
const version = increments.at(-1);
const config = {
  host: process.env.DB_HOST || "localhost",
  port: Number(process.env.DB_PORT || 3306),
  database: process.env.DB_NAME,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD ?? "",
};

async function backup() {
  // Outside the application tree: rsync --delete must never remove backups.
  const dir = join(homedir(), ".akfashionplus", "backups");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${version}-${Date.now()}.sql.gz`);
  const partial = file + ".partial";
  const dump = spawn(process.env.DB_DUMP_BIN || "mysqldump", [
    "--no-defaults", "--protocol=TCP",
    "--host=" + config.host, "--port=" + config.port, "--user=" + config.user,
    "--single-transaction", "--quick", "--hex-blob", "--no-tablespaces",
    "--routines", "--events", "--triggers", config.database,
  ], {
    env: { ...process.env, MYSQL_PWD: config.password },
    stdio: ["ignore", "pipe", "inherit"],
    windowsHide: true,
  });

  const completed = new Promise((resolve, reject) => {
    dump.once("error", reject);
    dump.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error("Database backup failed (exit " + code + ")"));
    });
  });
  const gzip = createGzip();
  const output = pipeline(
    dump.stdout, gzip, createWriteStream(partial, { flags: "wx", mode: 0o600 }),
  );
  try {
    await Promise.all([completed, output]);
    if (!gzip.bytesWritten) throw new Error("Empty database backup");
    await rename(partial, file);
    console.log("Backup:", file);
  } catch (error) {
    dump.kill();
    await Promise.allSettled([completed, output]);
    await rm(partial, { force: true });
    throw error;
  }
}

async function applied(connection, marker) {
  const [rows] = await connection.execute(
    "SELECT 1 FROM schema_migrations WHERE version = ?", [marker],
  );
  return rows.length > 0;
}

async function migrate() {
  if (!config.database || config.database.startsWith("-") || !config.user) {
    throw new Error("Set DB_NAME and DB_USER before migrating");
  }
  const connection = await mysql.createConnection({ ...config, multipleStatements: true });
  try {
    const [[lock]] = await connection.query(
      "SELECT GET_LOCK(SHA2(CONCAT(DATABASE(), ':akf-migrations'), 256), 0) AS acquired",
    );
    if (lock.acquired !== 1) throw new Error("Another migration is running");
    const [journal] = await connection.query(
      "SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'schema_migrations'",
    );
    const initialized = journal.length && await applied(connection, baseline);
    if (!initialized && process.argv.includes("--existing-only"))
      throw new Error("Missing commercial_014; automatic baseline import refused");
    const pending = initialized ? [] : [[baseline, "gestion-commerciale.sql"]];
    for (const marker of increments) {
      if (!journal.length || !(await applied(connection, marker)))
        pending.push([marker, marker + ".sql"]);
    }
    if (!pending.length) {
      console.log("Already applied:", version);
      return;
    }
    if (process.argv.includes("--verify-only"))
      throw new Error("Missing migration; apply it before deployment or re-enable migrations");
    await backup();
    for (const [marker, filename] of pending) {
      const sql = await readFile(new URL("../migrations/" + filename, import.meta.url), "utf8");
      await connection.query(sql);
      if (!await applied(connection, marker)) throw new Error("Missing migration marker: " + marker);
      console.log("Applied:", marker);
    }
  } finally {
    // Closing also releases the advisory lock and rolls back unfinished DML.
    await connection.end();
  }
}

migrate().catch((error) => {
  console.error("Migration stopped:", error.code || error.message);
  process.exitCode = 1;
});
