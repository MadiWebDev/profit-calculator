/**
 * Shared mongodb-memory-server setup for DB-backed unit tests.
 *
 * Points the app's own connectDB() at the in-memory server by setting
 * MONGODB_URI before any test calls it (connectDB reads the env lazily
 * and caches the connection).
 *
 * Each Vitest worker gets its OWN dbPath. Sharing one directory made
 * parallel workers race on mongod's lock file, so the default parallel
 * `vitest run` went red while `--no-file-parallelism` passed.
 */
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import fs from "fs";
import path from "path";
import { randomBytes } from "crypto";
import { connectDB } from "@/lib/db";

let mongod: MongoMemoryServer | null = null;
let dbPath: string | null = null;

export async function setupTestDb(): Promise<void> {
  if (mongod) return;
  // mongodb-memory-server defaults its dbPath to os.tmpdir(); on small
  // tmpfs mounts (e.g. 512M) mongod's 500MB free-space check fails, so
  // keep the data dir on disk inside the project (gitignored). The
  // per-worker suffix (worker id + pid + random) keeps parallel test
  // files from colliding on the same mongod data directory/lock.
  const worker = process.env.VITEST_WORKER_ID ?? "main";
  dbPath = path.join(
    process.cwd(),
    ".mongo-mem",
    `worker-${worker}-${process.pid}-${randomBytes(4).toString("hex")}`
  );
  // Fresh clones lack this directory and MongoMemoryServer fails on a
  // missing dbPath (scandir ENOENT) instead of creating it — that used to
  // fail every DB-backed suite with all its tests skipped.
  fs.mkdirSync(dbPath, { recursive: true });
  mongod = await MongoMemoryServer.create({ instance: { dbPath } });
  process.env.MONGODB_URI = mongod.getUri();
  await connectDB();
}

export async function teardownTestDb(): Promise<void> {
  await mongoose.disconnect();
  if (mongod) {
    await mongod.stop();
    mongod = null;
  }
  if (dbPath) {
    // Only ever remove this worker's own directory.
    fs.rmSync(dbPath, { recursive: true, force: true });
    dbPath = null;
  }
  delete process.env.MONGODB_URI;
}

export async function clearDb(): Promise<void> {
  if (!mongoose.connection.db) return;
  const collections = await mongoose.connection.db.collections();
  for (const c of collections) {
    await c.deleteMany({});
  }
}
