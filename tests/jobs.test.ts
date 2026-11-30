import { afterAll, describe, expect, it } from "vitest";
import postgres from "postgres";
import { PgBossJobs } from "../src/server/lib/jobs.js";

const schema = `pgboss_test_${process.pid}`;
const pg = postgres(process.env.TEST_DATABASE_URL!, { max: 1, onnotice: () => undefined });
afterAll(async () => {
  await pg.unsafe(`drop schema if exists ${schema} cascade`);
  await pg.end();
});

describe("PgBossJobs", () => {
  it("a short queue keeps at most one queued job per singleton key", async () => {
    const jobs = new PgBossJobs(process.env.TEST_DATABASE_URL!, { schema });
    jobs.register("gcal-sync", async () => undefined, { policy: "short" });
    await jobs.start();
    try {
      const later = () => ({ startAfter: new Date(Date.now() + 60_000) });
      await jobs.send("gcal-sync", { userId: "a" }, { ...later(), singletonKey: "gcal:a" });
      await jobs.send("gcal-sync", { userId: "a" }, { ...later(), singletonKey: "gcal:a" });
      await jobs.send("gcal-sync", { userId: "b" }, { ...later(), singletonKey: "gcal:b" });
      const rows = await pg.unsafe(`select singleton_key from ${schema}.job where name = 'gcal-sync' and state = 'created' order by 1`);
      expect(rows.map((r) => r.singleton_key)).toEqual(["gcal:a", "gcal:b"]);
    } finally {
      await jobs.stop();
    }
  });
});
