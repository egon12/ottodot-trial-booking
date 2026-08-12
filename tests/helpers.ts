import { readFileSync } from "node:fs";
import path from "node:path";
import { pool } from "../src/db/pool.js";

const schemaSql = readFileSync(path.join(process.cwd(), "db/schema.sql"), "utf8");
const seedSql = readFileSync(path.join(process.cwd(), "db/seed.sql"), "utf8");

export async function resetDb() {
  await pool.query(schemaSql);
  await pool.query(seedSql);
}
