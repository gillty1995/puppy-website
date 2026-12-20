import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
const writeJson = (file, value) => fs.writeFile(file, JSON.stringify(value));
const readJson = async (file) => JSON.parse(await fs.readFile(file, "utf8"));

async function withFixture(action) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "textile-content-deploy-"));
  try {
    await fs.mkdir(path.join(temp, "scripts"), { recursive: true });
    await fs.writeFile(path.join(temp, "package.json"), '{"type":"module"}');
    return await action(temp);
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}

async function copyScripts(temp, names) {
  for (const name of names) await fs.copyFile(path.join(root, "scripts", name), path.join(temp, "scripts", name));
}

test("content sync keeps drafts and all reviews, places pending submissions in ignored local snapshot", async () => {
  await withFixture(async (temp) => {
    await copyScripts(temp, ["sync-content.js", "sync-posts.js", "sync-reviews.js"]);
    const local = path.join(temp, "src/data");
    const remote = path.join(temp, "backups/live-data/latest/src/data");
    await fs.mkdir(local, { recursive: true }); await fs.mkdir(remote, { recursive: true });
    await writeJson(path.join(local, "posts.json"), [{ id: "old" }]);
    await writeJson(path.join(local, "adoptions.json"), [{ id: "adoption", name: "old", reviews: [{ review: "local" }, { review: "shared" }] }]);
    await writeJson(path.join(local, "pendingReviews.json"), []);
    const posts = [{ id: "published", status: "published" }, { id: "draft", status: "draft" }, { id: "archived", status: "archived" }];
    const pending = [{ name: "Synthetic person", review: "unpublished" }];
    await writeJson(path.join(remote, "posts.json"), posts);
    await writeJson(path.join(remote, "adoptions.json"), [{ id: "adoption", name: "live", reviews: [{ review: "shared" }, { review: "live" }] }]);
    await writeJson(path.join(remote, "pendingReviews.json"), pending);
    for (const script of ["sync-posts.js", "sync-reviews.js", "sync-reviews.js"]) {
      const run = spawnSync(process.execPath, [path.join(temp, "scripts", script)], { encoding: "utf8" });
      assert.equal(run.status, 0, run.stderr);
    }
    assert.deepEqual(await readJson(path.join(local, "posts.json")), posts);
    assert.deepEqual(await readJson(path.join(local, "pendingReviews.json")), []);
    assert.deepEqual(await readJson(path.join(local, "pendingReviews.local.json")), pending);
    const [adoption] = await readJson(path.join(local, "adoptions.json"));
    assert.equal(adoption.name, "live"); assert.equal(adoption.reviews.length, 3);
    const before = await fs.readFile(path.join(local, "adoptions.json"), "utf8");
    await fs.writeFile(path.join(remote, "pendingReviews.json"), "invalid JSON");
    const rejected = spawnSync(process.execPath, [path.join(temp, "scripts/sync-reviews.js")], { encoding: "utf8" });
    assert.notEqual(rejected.status, 0);
    assert.equal(await fs.readFile(path.join(local, "adoptions.json"), "utf8"), before);
    assert.deepEqual(await readJson(path.join(local, "pendingReviews.local.json")), pending);
  });
  const ignored = spawnSync("git", ["check-ignore", "src/data/pendingReviews.local.json", "src/data/pendingReviews.local.json.synthetic.tmp", "src/data/posts.json.synthetic.tmp", "src/data/adoptions.json.synthetic.tmp"], { cwd: root, encoding: "utf8" });
  assert.equal(ignored.status, 0);
  assert.equal(ignored.stdout.trim().split("\n").length, 4);
});

test("deploy rejects unconfirmed, active and multiple-instance cutover before copying; verified stopped and healthy flow succeeds", async () => {
  await withFixture(async temp => {
    await copyScripts(temp, ["deploy.sh", "verify-payment-cutover.sh", "protected-data-files.txt"]);
    const bin = path.join(temp, "bin"); await fs.mkdir(bin);
    const log = path.join(temp, "calls"); const state = path.join(temp, "state");
    const mock = async (name, content) => fs.writeFile(path.join(bin, name), `#!/usr/bin/env bash\nset -eu\n${content}\n`, { mode: 0o700 });
    await mock("rsync", 'echo "rsync $*" >> "$TEST_LOG"');
    await mock("npm", 'echo "npm $*" >> "$TEST_LOG"');
    await mock("pm2", `case $(cat "$TEST_STATE") in
      duplicate) echo '[{"name":"textilepoms","pm2_env":{"status":"stopped"}},{"name":"textilepoms","pm2_env":{"status":"stopped"}}]' ;;
      *) printf '[{"name":"textilepoms","pm2_env":{"status":"%s"}}]\\n' "$(cat "$TEST_STATE")" ;;
    esac`);
    await mock("ssh", `cmd="\${!#}"
      case "$cmd" in
        'pm2 jlist'*) echo 'verify' >> "$TEST_LOG"; bash -c "$cmd" ;;
        *'pm2 restart textilepoms'*) echo 'restart' >> "$TEST_LOG"; echo online > "$TEST_STATE" ;;
        curl*) echo 'health' >> "$TEST_LOG"; [[ "\${TEST_HEALTH_FAIL:-false}" != true ]] ;;
        *) exit 99 ;;
      esac`);
    const run = async (status, confirm, more = {}) => {
      await fs.writeFile(state, status); await fs.writeFile(log, "");
      const result = spawnSync("bash", [path.join(temp, "scripts/deploy.sh")], {
        cwd: temp, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TEST_LOG: log, TEST_STATE: state,
          DEPLOY_KEY: "test-key", DEPLOY_USER: "test-user", DEPLOY_HOST: "test-host", DEPLOY_PATH: "/test-app",
          DEPLOY_PAYMENT_CUTOVER_CONFIRMED: confirm, DEPLOY_DRY_RUN: "false", ...more },
      });
      return { result, calls: (await fs.readFile(log, "utf8")).split("\n").filter(Boolean) };
    };
    for (const [status, confirmation] of [["stopped", "false"], ["online", "true"], ["duplicate", "true"]]) {
      const { result, calls } = await run(status, confirmation);
      assert.notEqual(result.status, 0);
      assert.equal(calls.filter(call => call.startsWith("rsync") && !call.includes("--dry-run")).length, 0);
      assert.ok(!calls.includes("restart"));
    }
    const dry = await run("online", "false", { DEPLOY_DRY_RUN: "true" });
    assert.equal(dry.result.status, 0);
    assert.equal(dry.calls.filter(call => call.startsWith("rsync")).length, 1);
    const healthy = await run("stopped", "true");
    assert.equal(healthy.result.status, 0, healthy.result.stderr);
    const copy = healthy.calls.find(call => call.startsWith("rsync") && !call.includes("--dry-run"));
    assert.ok(copy.includes("--exclude /.env*"));
    assert.ok(copy.includes("--exclude /src/data/*.json.*.tmp"));
    assert.ok(copy.includes("--exclude /src/data/pendingReviews.json"));
    assert.deepEqual(healthy.calls.filter(call => ["verify", "restart", "health"].includes(call)), ["verify", "restart", "verify", "health"]);
    const unhealthy = await run("stopped", "true", { TEST_HEALTH_FAIL: "true" });
    assert.notEqual(unhealthy.result.status, 0);
    assert.ok(!unhealthy.result.stdout.includes("Application health check passed"));
  });
});
