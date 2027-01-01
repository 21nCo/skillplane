import { parseArgs } from "node:util";
import { Pool } from "pg";
import { sweepExpiredRateLimitCounters } from "./rate-limit.js";

const { values } = parseArgs({
  options: { "batch-size": { type: "string" } },
});
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error("DATABASE_URL must identify the control or combined database");
}

const pool = new Pool({
  connectionString: databaseUrl,
  application_name: "skillplane-rate-limit-retention",
  connectionTimeoutMillis: 10_000,
  statement_timeout: 30_000,
  max: 1,
});

try {
  const batchSize = values["batch-size"];
  const deletedCounters = await sweepExpiredRateLimitCounters(
    pool,
    batchSize === undefined ? undefined : Number(batchSize),
  );
  console.log(JSON.stringify({ event: "rate-limit.retention", deletedCounters }));
} finally {
  await pool.end();
}
