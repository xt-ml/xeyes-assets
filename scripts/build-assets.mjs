import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repositoryRoot = resolve(scriptDir, "..");

function tarEntryName(header) {
  const name = header.toString("utf8", 0, 100).replace(/\0.*$/, "");
  const prefix = header.toString("utf8", 345, 500).replace(/\0.*$/, "");
  return prefix ? `${prefix}/${name}` : name;
}

function tarEntrySize(header) {
  const value = header.toString("utf8", 124, 136).replace(/\0.*$/, "").trim();
  if (!value) return 0;
  if (!/^[0-7]+$/.test(value)) {
    throw new Error(`Unsupported tar entry size: ${value}`);
  }
  return Number.parseInt(value, 8);
}

export function extractApkIndex(tarBytes) {
  for (let offset = 0; offset + 512 <= tarBytes.length;) {
    const header = tarBytes.subarray(offset, offset + 512);
    const name = tarEntryName(header);
    if (!name) break;

    const size = tarEntrySize(header);
    const contentStart = offset + 512;
    const contentEnd = contentStart + size;
    if (contentEnd > tarBytes.length) {
      throw new Error(`Truncated tar entry: ${name}`);
    }
    if (name === "APKINDEX") {
      return tarBytes.toString("utf8", contentStart, contentEnd);
    }

    offset = contentStart + Math.ceil(size / 512) * 512;
  }
  throw new Error("APKINDEX not found in repository archive");
}

export function parseApkIndex(indexText, repository) {
  const records = [];
  for (const block of indexText.trim().split(/\n\s*\n/)) {
    const record = {};
    for (const line of block.split("\n")) {
      const separator = line.indexOf(":");
      if (separator <= 0) continue;
      const key = line.slice(0, separator);
      if (Object.hasOwn(record, key)) {
        throw new Error(`Duplicate APKINDEX field "${key}"`);
      }
      record[key] = line.slice(separator + 1);
    }
    if (!record.P) continue;
    if (!record.V || !record.A || !record.C) {
      throw new Error(`Incomplete APKINDEX record for ${record.P}`);
    }
    records.push({ ...record, repository });
  }
  return records;
}

function parseRequirement(value) {
  const match = /^(.*?)(>=|<=|=|>|<|~)(.+)$/.exec(value);
  if (!match) return { capability: value };
  if (!match[1] || !match[3]) {
    throw new Error(`Invalid dependency expression: ${value}`);
  }
  return {
    capability: match[1],
    operator: match[2],
    version: match[3],
  };
}

function versionTokens(version) {
  return version.match(/[0-9]+|[A-Za-z]+|[^A-Za-z0-9]/g) ?? [];
}

export function compareAlpineVersions(left, right) {
  const leftTokens = versionTokens(left);
  const rightTokens = versionTokens(right);
  const length = Math.max(leftTokens.length, rightTokens.length);

  for (let index = 0; index < length; index += 1) {
    const a = leftTokens[index];
    const b = rightTokens[index];
    if (a === undefined) return -1;
    if (b === undefined) return 1;
    if (a === b) continue;

    const aNumeric = /^\d+$/.test(a);
    const bNumeric = /^\d+$/.test(b);
    if (aNumeric && bNumeric) {
      const aValue = BigInt(a);
      const bValue = BigInt(b);
      if (aValue !== bValue) return aValue < bValue ? -1 : 1;
      continue;
    }
    if (a === "~" || b === "~") return a === "~" ? -1 : 1;
    if (aNumeric !== bNumeric) return aNumeric ? 1 : -1;
    return a < b ? -1 : 1;
  }
  return 0;
}

function satisfiesVersion(actual, requirement) {
  if (!requirement.operator) return true;
  const comparison = compareAlpineVersions(actual, requirement.version);
  switch (requirement.operator) {
    case "=":
      return comparison === 0;
    case ">":
      return comparison > 0;
    case ">=":
      return comparison >= 0;
    case "<":
      return comparison < 0;
    case "<=":
      return comparison <= 0;
    case "~":
      return (
        actual === requirement.version ||
        actual.startsWith(`${requirement.version}.`) ||
        actual.startsWith(`${requirement.version}_`) ||
        actual.startsWith(`${requirement.version}-`)
      );
    default:
      throw new Error(`Unsupported version operator: ${requirement.operator}`);
  }
}

function capabilityEntries(record) {
  return (record.p ?? "")
    .split(/\s+/)
    .filter(Boolean)
    .map((item) => {
      const requirement = parseRequirement(item);
      return {
        capability: requirement.capability,
        version: requirement.version,
      };
    });
}

function makeIndexLookup(indexes) {
  const byName = new Map();
  const byCapability = new Map();
  const repositoryPriority = new Map(
    indexes.map((index, priority) => [index.repository, priority]),
  );
  const add = (map, key, candidate) => {
    const values = map.get(key) ?? [];
    values.push(candidate);
    map.set(key, values);
  };

  for (const index of indexes) {
    for (const record of index.records) {
      const candidate = { record, repository: index.repository };
      add(byName, record.P, candidate);
      add(byCapability, record.P, {
        ...candidate,
        capabilityVersion: record.V,
      });
      for (const capability of capabilityEntries(record)) {
        add(byCapability, capability.capability, {
          ...candidate,
          capabilityVersion: capability.version,
        });
      }
    }
  }

  return { byName, byCapability, repositoryPriority };
}

function findRequirementCandidate(requirement, lookup, architecture) {
  const named = lookup.byName.get(requirement.capability) ?? [];
  const provided = lookup.byCapability.get(requirement.capability) ?? [];
  const unique = new Map();
  for (const candidate of [...named, ...provided]) {
    if (candidate.record.A !== architecture) continue;
    const key = `${candidate.repository}:${candidate.record.P}:${candidate.record.V}`;
    if (!unique.has(key)) unique.set(key, candidate);
  }

  const providerPriority = (candidate) => {
    const rawPriority = candidate.record.k ?? "0";
    if (!/^-?\d+$/.test(rawPriority)) {
      throw new Error(
        `Invalid APKINDEX provider priority for ${candidate.record.P}: ${rawPriority}`,
      );
    }
    return Number(rawPriority);
  };
  const comparePreference = (a, b) => {
    const priorityDifference = providerPriority(b) - providerPriority(a);
    if (priorityDifference !== 0) return priorityDifference;

    return compareAlpineVersions(
      b.capabilityVersion ?? b.record.V,
      a.capabilityVersion ?? a.record.V,
    );
  };
  const compareCandidates = (a, b) => {
    const preference = comparePreference(a, b);
    if (preference !== 0) return preference;
    return (
      (lookup.repositoryPriority.get(a.repository) ?? Infinity) -
      (lookup.repositoryPriority.get(b.repository) ?? Infinity)
    );
  };
  const matches = [...unique.values()]
    .filter((candidate) =>
      satisfiesVersion(
        candidate.capabilityVersion ?? candidate.record.V,
        requirement,
      ),
    )
    .sort(compareCandidates);

  if (matches.length > 1 && comparePreference(matches[0], matches[1]) === 0) {
    throw new Error(
      `Ambiguous provider for ${requirement.capability}: ${matches
        .map(({ record, repository }) => `${record.P}@${repository}`)
        .join(", ")}`,
    );
  }
  return matches[0];
}

export function resolvePackageClosure({
  architecture,
  indexes,
  preinstalledPackages = [],
  roots,
}) {
  const lookup = makeIndexLookup(indexes);
  const preinstalled = new Set(preinstalledPackages);
  const resolved = new Map();
  const visiting = new Set();

  const resolveRequirement = (rawRequirement, dependent) => {
    if (rawRequirement.startsWith("!")) {
      throw new Error(
        `Conflict dependency "${rawRequirement}" on ${dependent} is unsupported`,
      );
    }
    const alternatives = rawRequirement.split("|");
    const candidates = alternatives
      .map((value) => parseRequirement(value))
      .map((requirement) => ({
        requirement,
        candidate: findRequirementCandidate(requirement, lookup, architecture),
      }))
      .filter(({ candidate }) => candidate);

    if (candidates.length === 0) {
      throw new Error(
        `No ${architecture} provider for "${rawRequirement}" required by ${dependent}`,
      );
    }
    if (candidates.length > 1) {
      throw new Error(
        `Ambiguous alternatives for "${rawRequirement}" required by ${dependent}`,
      );
    }

    const { candidate } = candidates[0];
    const record = candidate.record;
    if (preinstalled.has(record.P)) return;
    if (resolved.has(record.P) || visiting.has(record.P)) return;

    visiting.add(record.P);
    for (const dependency of (record.D ?? "").split(/\s+/).filter(Boolean)) {
      resolveRequirement(dependency, record.P);
    }
    visiting.delete(record.P);
    resolved.set(record.P, {
      name: record.P,
      version: record.V,
      repository: candidate.repository,
      checksum: record.C,
    });
  };

  for (const root of roots) {
    resolveRequirement(root, "<root>");
  }
  return [...resolved.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function resolveCacheClosure(options) {
  const resolved = new Map(
    resolvePackageClosure(options).map((item) => [item.name, item]),
  );
  const records = options.indexes.flatMap(({ records }) =>
    records.filter((record) => record.A === options.architecture),
  );
  const selectedRecords = () =>
    records.filter(
      (record) =>
        options.preinstalledPackages?.includes(record.P) ||
        (resolved.get(record.P)?.version === record.V &&
          resolved.get(record.P)?.repository === record.repository),
    );
  const matches = (rawRequirement, selected) => {
    if (rawRequirement.startsWith("!")) {
      return !matches(rawRequirement.slice(1), selected);
    }
    return rawRequirement.split("|").some((alternative) => {
      const requirement = parseRequirement(alternative);
      return selected.some((record) =>
        [
          { capability: record.P, version: record.V },
          ...capabilityEntries(record),
        ].some(
          ({ capability, version }) =>
            capability === requirement.capability &&
            (!requirement.operator ||
              (version && satisfiesVersion(version, requirement))),
        ),
      );
    });
  };

  let changed;
  do {
    changed = false;
    const selected = selectedRecords();
    for (const record of records) {
      if (
        !record.i ||
        resolved.has(record.P) ||
        options.preinstalledPackages?.includes(record.P) ||
        !record.i
          .split(/\s+/)
          .every((requirement) => matches(requirement, selected))
      ) {
        continue;
      }
      const automatic = resolvePackageClosure({
        ...options,
        roots: [`${record.P}=${record.V}`],
      });
      for (const item of automatic) {
        const existing = resolved.get(item.name);
        if (
          existing &&
          (existing.version !== item.version ||
            existing.repository !== item.repository ||
            existing.checksum !== item.checksum)
        ) {
          throw new Error(`Conflicting cache pin for ${item.name}`);
        }
        if (!existing) {
          resolved.set(item.name, item);
          changed = true;
        }
      }
    }
  } while (changed);
  return [...resolved.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function validateManifest(manifest) {
  if (manifest.schemaVersion !== 1) {
    throw new Error(
      `Unsupported manifest schemaVersion: ${manifest.schemaVersion}`,
    );
  }
  if (
    manifest.includeInstallIf !== undefined &&
    typeof manifest.includeInstallIf !== "boolean"
  ) {
    throw new Error("includeInstallIf must be a boolean");
  }
  if (!/^v\d+\.\d+$/.test(manifest.alpineVersion)) {
    throw new Error("alpineVersion must be a version such as v3.25");
  }
  if (manifest.architecture !== "aarch64") {
    throw new Error("This asset publisher currently supports aarch64 only");
  }
  if (
    typeof manifest.baseUrl !== "string" ||
    !manifest.baseUrl.startsWith("https://")
  ) {
    throw new Error("baseUrl must be an HTTPS URL");
  }
  if (
    !manifest.repositories ||
    typeof manifest.repositories !== "object" ||
    Array.isArray(manifest.repositories) ||
    Object.keys(manifest.repositories).length === 0
  ) {
    throw new Error("repositories must name at least one repository");
  }
  if (!Array.isArray(manifest.roots) || manifest.roots.length === 0) {
    throw new Error("roots must contain at least one package spec");
  }
  if (!Array.isArray(manifest.packages) || manifest.packages.length === 0) {
    throw new Error("packages must contain the pinned package closure");
  }
  const seen = new Set();
  for (const item of manifest.packages) {
    if (
      typeof item.name !== "string" ||
      typeof item.version !== "string" ||
      typeof item.repository !== "string" ||
      typeof item.indexChecksum !== "string" ||
      !/^Q1[A-Za-z0-9+/]+={0,2}$/.test(item.indexChecksum) ||
      typeof item.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(item.sha256)
    ) {
      throw new Error(
        "Each package pin needs name, version, repository, APKINDEX checksum, and archive SHA-256",
      );
    }
    if (seen.has(item.name)) {
      throw new Error(`Duplicate package pin: ${item.name}`);
    }
    seen.add(item.name);
    if (!Object.hasOwn(manifest.repositories, item.repository)) {
      throw new Error(
        `Unknown repository for ${item.name}: ${item.repository}`,
      );
    }
  }
  for (const [repository, config] of Object.entries(manifest.repositories)) {
    if (!/^[a-f0-9]{64}$/.test(config.indexSha256)) {
      throw new Error(`Invalid APKINDEX SHA-256 for ${repository}`);
    }
  }
}

async function fetchBytes(fetchImpl, url) {
  const response = await fetchImpl(url);
  if (!response.ok) {
    throw new Error(`Download failed (${response.status}): ${url}`);
  }
  return Buffer.from(await response.arrayBuffer());
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function verifyApkSha256(bytes, expectedHash, label) {
  const actual = sha256(bytes);
  if (actual !== expectedHash) {
    throw new Error(`APK SHA-256 mismatch for ${label}`);
  }
}

export async function generateAssets({
  manifest,
  outputDir,
  fetchImpl = globalThis.fetch,
}) {
  validateManifest(manifest);

  const indexes = [];
  const indexFiles = new Map();
  for (const [repository, config] of Object.entries(manifest.repositories)) {
    const indexUrl = `${manifest.baseUrl}/${manifest.alpineVersion}/${repository}/${manifest.architecture}/APKINDEX.tar.gz`;
    const bytes = await fetchBytes(fetchImpl, indexUrl);
    const actualHash = sha256(bytes);
    if (actualHash !== config.indexSha256) {
      throw new Error(`APKINDEX SHA-256 mismatch for ${repository}`);
    }
    indexFiles.set(repository, bytes);
    const indexText = extractApkIndex(gunzipSync(bytes));
    indexes.push({
      repository,
      records: parseApkIndex(indexText, repository),
    });
  }

  const resolveClosure = manifest.includeInstallIf
    ? resolveCacheClosure
    : resolvePackageClosure;
  const closure = resolveClosure({
    architecture: manifest.architecture,
    indexes,
    preinstalledPackages: manifest.preinstalledPackages ?? [],
    roots: manifest.roots,
  });
  const expectedPackages = [...manifest.packages]
    .map(({ name, version, repository, indexChecksum }) => ({
      name,
      version,
      repository,
      checksum: indexChecksum,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  if (JSON.stringify(closure) !== JSON.stringify(expectedPackages)) {
    throw new Error(
      `Resolved closure differs from manifest pins.\nResolved: ${JSON.stringify(closure)}\nPinned: ${JSON.stringify(expectedPackages)}`,
    );
  }

  await mkdir(outputDir, { recursive: true });
  for (const [repository, bytes] of indexFiles) {
    const destination = join(
      outputDir,
      "alpine",
      manifest.alpineVersion,
      repository,
      manifest.architecture,
      "APKINDEX.tar.gz",
    );
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, bytes);
  }

  for (const item of manifest.packages) {
    const index = indexes.find(
      ({ repository }) => repository === item.repository,
    );
    const record = index?.records.find(
      ({ P, V, A }) =>
        P === item.name && V === item.version && A === manifest.architecture,
    );
    if (!record) {
      throw new Error(
        `Pinned package missing from ${item.repository}: ${item.name}=${item.version} (${manifest.architecture})`,
      );
    }
    if (record.C !== item.indexChecksum) {
      throw new Error(`Pinned checksum differs from APKINDEX for ${item.name}`);
    }

    const filename = `${item.name}-${item.version}.apk`;
    const url = `${manifest.baseUrl}/${manifest.alpineVersion}/${item.repository}/${manifest.architecture}/${filename}`;
    const bytes = await fetchBytes(fetchImpl, url);
    verifyApkSha256(bytes, item.sha256, filename);
    const destination = join(
      outputDir,
      "alpine",
      manifest.alpineVersion,
      item.repository,
      manifest.architecture,
      filename,
    );
    await writeFile(destination, bytes);
  }

  return {
    architecture: manifest.architecture,
    packages: manifest.packages.length,
    repositories: Object.keys(manifest.repositories),
  };
}

async function main() {
  const manifest = JSON.parse(
    await readFile(join(repositoryRoot, "assets.config.json"), "utf8"),
  );
  const outputDir = join(repositoryRoot, "dist");
  await rm(outputDir, { recursive: true, force: true });
  const result = await generateAssets({ manifest, outputDir });
  console.log(
    `Generated ${result.packages} pinned APKs for ${result.architecture} in ${outputDir}`,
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
