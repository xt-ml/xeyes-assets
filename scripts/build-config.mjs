import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import {
  extractApkIndex,
  parseApkIndex,
  resolveCacheClosure,
} from "./build-assets.mjs";

const defaultBaseUrl = "https://dl-cdn.alpinelinux.org/alpine";

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function parseRootPackage(packageSpec) {
  const match = /^([a-z0-9][a-z0-9+_.-]*)(?:=([A-Za-z0-9+_.~-]+))?$/.exec(
    packageSpec,
  );
  if (!match) {
    throw new Error(
      `Invalid package spec "${packageSpec}". Use a package name or name=version.`,
    );
  }
  return { name: match[1], version: match[2] };
}

function normalizeOptions({
  packageSpecs,
  packageSpec,
  alpineVersion = "v3.25",
  architecture = "aarch64",
  baseUrl = defaultBaseUrl,
  repositories = ["main", "community"],
  preinstalledPackages = ["musl"],
}) {
  const requestedPackages =
    packageSpecs ?? (typeof packageSpec === "string" ? [packageSpec] : []);
  if (!Array.isArray(requestedPackages) || requestedPackages.length === 0) {
    throw new Error("At least one root --package is required.");
  }
  if (!/^v\d+\.\d+$/.test(alpineVersion)) {
    throw new Error("alpineVersion must be a version such as v3.25");
  }
  if (architecture !== "aarch64") {
    throw new Error(
      "This asset-config builder currently supports aarch64 only",
    );
  }

  let parsedBaseUrl;
  try {
    parsedBaseUrl = new URL(baseUrl);
  } catch {
    throw new Error("baseUrl must be a valid HTTPS URL");
  }
  if (parsedBaseUrl.protocol !== "https:") {
    throw new Error("baseUrl must be a valid HTTPS URL");
  }

  if (
    !Array.isArray(repositories) ||
    repositories.length === 0 ||
    repositories.some((repository) => !/^[a-z0-9][a-z0-9-]*$/.test(repository))
  ) {
    throw new Error("repositories must contain valid Alpine repository names");
  }
  if (new Set(repositories).size !== repositories.length) {
    throw new Error("repositories must not contain duplicates");
  }
  if (
    !Array.isArray(preinstalledPackages) ||
    preinstalledPackages.some(
      (name) => typeof name !== "string" || name.length === 0,
    )
  ) {
    throw new Error("preinstalledPackages must contain package names");
  }

  const roots = requestedPackages.map(parseRootPackage);
  if (new Set(roots.map(({ name }) => name)).size !== roots.length) {
    throw new Error("Root packages must not contain duplicate package names");
  }

  return {
    roots,
    alpineVersion,
    architecture,
    baseUrl: parsedBaseUrl.toString().replace(/\/+$/, ""),
    repositories,
    preinstalledPackages,
  };
}

async function fetchBytes(fetchImpl, url) {
  const response = await fetchImpl(url);
  if (!response.ok) {
    throw new Error(`Download failed (${response.status}): ${url}`);
  }
  return Buffer.from(await response.arrayBuffer());
}

export async function buildAssetsConfig({
  packageSpecs,
  packageSpec,
  alpineVersion,
  architecture,
  baseUrl,
  repositories,
  preinstalledPackages,
  fetchImpl = globalThis.fetch,
}) {
  const options = normalizeOptions({
    packageSpecs,
    packageSpec,
    alpineVersion,
    architecture,
    baseUrl,
    repositories,
    preinstalledPackages,
  });
  const indexes = [];
  const repositoryPins = {};

  for (const repository of options.repositories) {
    const indexUrl = `${options.baseUrl}/${options.alpineVersion}/${repository}/${options.architecture}/APKINDEX.tar.gz`;
    const indexBytes = await fetchBytes(fetchImpl, indexUrl);
    repositoryPins[repository] = { indexSha256: sha256(indexBytes) };
    indexes.push({
      repository,
      records: parseApkIndex(
        extractApkIndex(gunzipSync(indexBytes)),
        repository,
      ),
    });
  }

  const requestedRoots = options.roots.map(({ name, version }) =>
    version ? `${name}=${version}` : name,
  );
  const closure = resolveCacheClosure({
    architecture: options.architecture,
    indexes,
    preinstalledPackages: options.preinstalledPackages,
    roots: requestedRoots,
  });
  const rootRecords = options.roots.map((root) => {
    const record = closure.find(({ name }) => name === root.name);
    if (!record) {
      throw new Error(
        `Root package ${root.name} was not included in the resolved closure`,
      );
    }
    return record;
  });

  const packages = [];
  for (const item of closure) {
    const index = indexes.find(
      ({ repository }) => repository === item.repository,
    );
    const record = index?.records.find(
      ({ P, V, A }) =>
        P === item.name && V === item.version && A === options.architecture,
    );
    if (!record || record.C !== item.checksum) {
      throw new Error(
        `Resolved package metadata changed for ${item.name}=${item.version}`,
      );
    }

    const filename = `${item.name}-${item.version}.apk`;
    const apkUrl = `${options.baseUrl}/${options.alpineVersion}/${item.repository}/${options.architecture}/${filename}`;
    const apkBytes = await fetchBytes(fetchImpl, apkUrl);
    packages.push({
      name: item.name,
      version: item.version,
      repository: item.repository,
      indexChecksum: item.checksum,
      sha256: sha256(apkBytes),
    });
  }

  return {
    schemaVersion: 1,
    alpineVersion: options.alpineVersion,
    architecture: options.architecture,
    baseUrl: options.baseUrl,
    repositories: repositoryPins,
    preinstalledPackages: options.preinstalledPackages,
    includeInstallIf: true,
    roots: rootRecords.map(({ name, version }) => `${name}=${version}`),
    packages,
  };
}

function parseArguments(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--help" || argument === "-h") {
      return { help: true };
    }
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) {
      throw new Error(`Expected a value after ${argument}`);
    }
    index += 1;
    switch (argument) {
      case "--package":
        options.packageSpecs ??= [];
        options.packageSpecs.push(value);
        break;
      case "--alpine":
        options.alpineVersion = value;
        break;
      case "--arch":
        options.architecture = value;
        break;
      case "--base-url":
        options.baseUrl = value;
        break;
      case "--repositories":
        options.repositories = value.split(",").filter(Boolean);
        break;
      case "--preinstalled":
        options.preinstalledPackages =
          value === "none" ? [] : value.split(",").filter(Boolean);
        break;
      case "--output":
        options.output = value;
        break;
      default:
        throw new Error(`Unknown option: ${argument}`);
    }
  }
  return options;
}

function printHelp() {
  console.log(`Usage: node scripts/build-config.mjs --package <name[=version]> [--package <name[=version]> ...] [options]

Options:
  --alpine <vX.Y>                 Alpine release (default: v3.25)
  --arch <architecture>           Target architecture (default: aarch64)
  --base-url <https-url>          Alpine mirror base URL
  --repositories <list>           Comma-separated repos (default: main,community)
  --preinstalled <list|none>      Comma-separated packages (default: musl)
  --output <path>                 Output file (default: assets.config.json)
  -h, --help                      Show this help

An unversioned package selects the version in the current APKINDEX; the
generated config always records that exact package version.`);
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return;
  }
  const outputPath = resolve(
    process.cwd(),
    options.output ?? "assets.config.json",
  );
  const { output: _output, ...configOptions } = options;
  const config = await buildAssetsConfig(configOptions);
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(config, null, 2)}\n`);
  console.log(
    `Wrote ${config.packages.length} package pins for ${config.roots.join(", ")} to ${outputPath}`,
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
