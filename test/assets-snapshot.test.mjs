import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  getSnapshotTag,
  verifyAssetsSnapshot,
} from "../scripts/assets-snapshot.mjs";

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

test("verifies the APKs and repository indexes in an immutable snapshot", async () => {
  const root = await mkdtemp(join(tmpdir(), "apk-snapshot-"));
  const outputDir = join(root, "dist");
  const index = Buffer.from("pinned repository index");
  const apk = Buffer.from("pinned apk archive");
  const manifest = {
    alpineVersion: "v3.25",
    architecture: "aarch64",
    repositories: {
      community: { indexSha256: sha256(index) },
    },
    packages: [
      {
        name: "TestPackage",
        version: "1.0-r0",
        repository: "community",
        sha256: sha256(apk),
      },
    ],
  };
  const repositoryPath = join(
    outputDir,
    "alpine",
    "v3.25",
    "community",
    "aarch64",
  );

  try {
    await mkdir(repositoryPath, { recursive: true });
    await writeFile(join(repositoryPath, "APKINDEX.tar.gz"), index);
    await writeFile(join(repositoryPath, "TestPackage-1.0-r0.apk"), apk);

    assert.deepEqual(await verifyAssetsSnapshot(manifest, outputDir), {
      packages: 1,
      repositories: ["community"],
    });

    await writeFile(join(repositoryPath, "TestPackage-1.0-r0.apk"), "changed");
    await assert.rejects(
      verifyAssetsSnapshot(manifest, outputDir),
      /APK SHA-256 mismatch in snapshot/,
    );

    await writeFile(join(repositoryPath, "TestPackage-1.0-r0.apk"), apk);
    await writeFile(join(repositoryPath, "APKINDEX.tar.gz"), "changed");
    await assert.rejects(
      verifyAssetsSnapshot(manifest, outputDir),
      /APKINDEX SHA-256 mismatch in snapshot/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("derives the immutable snapshot tag from the lock file bytes", async () => {
  const root = await mkdtemp(join(tmpdir(), "apk-snapshot-tag-"));
  const manifestPath = join(root, "assets.config.json");
  const contents = Buffer.from('{"schemaVersion":1}\n');

  try {
    await writeFile(manifestPath, contents);
    assert.equal(
      await getSnapshotTag(manifestPath),
      `apk-assets-${sha256(contents)}`,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
