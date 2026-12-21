import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function sha256File(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

function safeFilePath(root, ...segments) {
  const rootPath = resolve(root);
  const path = resolve(rootPath, ...segments);
  if (!path.startsWith(`${rootPath}${sep}`)) {
    throw new Error(`Snapshot path escapes output directory: ${path}`);
  }
  return path;
}

function validateSnapshotManifest(manifest) {
  if (
    manifest?.architecture !== "aarch64" ||
    !/^v\d+\.\d+$/.test(manifest.alpineVersion ?? "")
  ) {
    throw new Error("Snapshot manifest must target Alpine aarch64");
  }
  if (
    !manifest.repositories ||
    typeof manifest.repositories !== "object" ||
    Array.isArray(manifest.repositories) ||
    Object.keys(manifest.repositories).length === 0
  ) {
    throw new Error("Snapshot manifest must list Alpine repositories");
  }
  if (!Array.isArray(manifest.packages) || manifest.packages.length === 0) {
    throw new Error("Snapshot manifest must list pinned APKs");
  }

  for (const [repository, config] of Object.entries(manifest.repositories)) {
    if (
      !/^[a-z0-9][a-z0-9-]*$/.test(repository) ||
      !/^[a-f0-9]{64}$/.test(config?.indexSha256 ?? "")
    ) {
      throw new Error(`Invalid snapshot repository pin: ${repository}`);
    }
  }
  for (const item of manifest.packages) {
    if (
      !/^[A-Za-z0-9+_.-]+$/.test(item?.name ?? "") ||
      !/^[A-Za-z0-9+_.~-]+$/.test(item?.version ?? "") ||
      !Object.hasOwn(manifest.repositories, item?.repository) ||
      !/^[a-f0-9]{64}$/.test(item?.sha256 ?? "")
    ) {
      throw new Error("Invalid APK pin in snapshot manifest");
    }
  }
}

export async function getSnapshotTag(
  manifestPath = join(repositoryRoot, "assets.config.json"),
) {
  const manifestBytes = await readFile(manifestPath);
  return `apk-assets-${sha256(manifestBytes)}`;
}

export async function verifyAssetsSnapshot(
  manifest,
  outputDir = join(repositoryRoot, "dist"),
) {
  validateSnapshotManifest(manifest);

  for (const [repository, config] of Object.entries(manifest.repositories)) {
    const indexPath = safeFilePath(
      outputDir,
      "alpine",
      manifest.alpineVersion,
      repository,
      manifest.architecture,
      "APKINDEX.tar.gz",
    );
    const actualHash = await sha256File(indexPath);
    if (actualHash !== config.indexSha256) {
      throw new Error(
        `APKINDEX SHA-256 mismatch in snapshot for ${repository}`,
      );
    }
  }

  for (const item of manifest.packages) {
    const filename = `${item.name}-${item.version}.apk`;
    const packagePath = safeFilePath(
      outputDir,
      "alpine",
      manifest.alpineVersion,
      item.repository,
      manifest.architecture,
      filename,
    );
    const actualHash = await sha256File(packagePath);
    if (actualHash !== item.sha256) {
      throw new Error(`APK SHA-256 mismatch in snapshot for ${filename}`);
    }
  }

  return {
    packages: manifest.packages.length,
    repositories: Object.keys(manifest.repositories),
  };
}

async function main() {
  const command = process.argv[2];
  if (command === "tag") {
    console.log(await getSnapshotTag());
    return;
  }
  if (command !== "verify") {
    throw new Error("Usage: node scripts/assets-snapshot.mjs <tag|verify>");
  }

  const manifest = JSON.parse(
    await readFile(join(repositoryRoot, "assets.config.json"), "utf8"),
  );
  const result = await verifyAssetsSnapshot(manifest);
  console.log(
    `Verified ${result.packages} pinned APKs and ${result.repositories.length} repository indexes`,
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
