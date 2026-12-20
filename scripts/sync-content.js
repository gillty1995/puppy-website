import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function readArray(file, optional = false) {
  try {
    const data = JSON.parse(await fs.readFile(file, "utf8"));
    if (!Array.isArray(data)) throw new Error(`Expected an array in ${file}`);
    return data;
  } catch (error) {
    if (optional && error.code === "ENOENT") return [];
    throw error;
  }
}

export async function syncContent(files, backupPath = path.join(root, "backups/live-data/latest")) {
  const snapshot = await fs.realpath(backupPath);
  const localBackup = path.join(root, "backups/live-data", `before-sync-${randomUUID()}`);
  const changes = [];

  // Validate every requested file before replacing any local content.
  for (const [name, merge, localName = name] of files) {
    const local = path.join(root, "src/data", localName);
    const remoteFile = path.join(snapshot, "src/data", name);
    const remote = await readArray(remoteFile);
    const previous = await readArray(local, true);
    const data = merge ? merge(previous, remote) : remote;
    const content = merge
      ? `${JSON.stringify(data, null, 2)}\n`
      : await fs.readFile(remoteFile);
    changes.push({ name: localName, local, data, content });
  }

  await fs.mkdir(localBackup, { recursive: true, mode: 0o700 });
  for (const { name, local } of changes) {
    try {
      const previous = await fs.readFile(local);
      await fs.writeFile(path.join(localBackup, name), previous, { mode: 0o600 });
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }

  for (const { name, local, data, content } of changes) {
    const temp = `${local}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temp, content, { mode: 0o600 });
      await fs.rename(temp, local);
    } finally {
      await fs.rm(temp, { force: true });
    }
    console.log(`Synced ${data.length} records in ${name}`);
  }
  console.log(`Previous local content saved in ${localBackup}`);
}
