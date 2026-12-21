import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  compareAlpineVersions,
  extractApkIndex,
  generateAssets,
  parseApkIndex,
  resolvePackageClosure,
} from "../scripts/build-assets.mjs";
import { buildAssetsConfig } from "../scripts/build-config.mjs";

function q1(bytes) {
  return `Q1${createHash("sha1").update(bytes).digest("base64")}`;
}

function makeTarFile(name, bytes) {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, "utf8");
  header.write("0000644\0", 100, 8, "ascii");
  header.write("0000000\0", 108, 8, "ascii");
  header.write("0000000\0", 116, 8, "ascii");
  header.write(
    `${bytes.length.toString(8).padStart(11, "0")}\0`,
    124,
    12,
    "ascii",
  );
  header.write("00000000000\0", 136, 12, "ascii");
  header[156] = "0".charCodeAt(0);
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  const padded = Buffer.alloc(Math.ceil(bytes.length / 512) * 512);
  bytes.copy(padded);
  return Buffer.concat([header, padded]);
}

function makeIndexBytes(text) {
  return gzipSync(
    Buffer.concat([
      makeTarFile("APKINDEX", Buffer.from(text, "utf8")),
      Buffer.alloc(1024),
    ]),
  );
}

function apkRecord({
  name,
  version = "1.0-r0",
  dependencies = "",
  provides = "",
}) {
  const payload = Buffer.from(`${name}:${version}`);
  return [
    `C:${q1(payload)}`,
    `P:${name}`,
    `V:${version}`,
    "A:aarch64",
    `D:${dependencies}`,
    `p:${provides}`,
  ].join("\n");
}

test("extracts APKINDEX from a concatenated gzip/tar repository index", () => {
  const indexText = apkRecord({ name: "xeyes" });
  const extracted = extractApkIndex(gunzipSync(makeIndexBytes(indexText)));
  assert.equal(extracted, indexText);
});

test("parses package records and resolves the pinned aarch64 dependency closure", () => {
  const mainRecords = [
    apkRecord({
      name: "musl",
      provides: "so:libc.musl-aarch64.so.1=1.2-r0",
    }),
    apkRecord({
      name: "libprovider",
      provides: "so:libshared.so.1=1.2-r0",
    }),
    apkRecord({
      name: "libfoo",
      version: "1.1-r0",
      dependencies: "so:libshared.so.1>=1.1-r0",
    }),
  ].join("\n\n");
  const communityRecords = apkRecord({
    name: "xeyes",
    version: "1.3.1-r0",
    dependencies: "libfoo>=1.0-r0 so:libc.musl-aarch64.so.1",
  });
  const main = parseApkIndex(mainRecords, "main");
  const community = parseApkIndex(communityRecords, "community");

  assert.equal(main.length, 3);
  const closure = resolvePackageClosure({
    architecture: "aarch64",
    indexes: [
      { repository: "main", records: main },
      { repository: "community", records: community },
    ],
    preinstalledPackages: ["musl"],
    roots: ["xeyes=1.3.1-r0"],
  });
  assert.deepEqual(
    closure.map(({ name, version, repository }) => ({
      name,
      version,
      repository,
    })),
    [
      { name: "libfoo", version: "1.1-r0", repository: "main" },
      { name: "libprovider", version: "1.0-r0", repository: "main" },
      { name: "xeyes", version: "1.3.1-r0", repository: "community" },
    ],
  );
});

test("selects virtual providers by APKINDEX priority and then version", () => {
  const withPriority = (record, priority) => `${record}\nk:${priority}`;
  const main = parseApkIndex(
    [
      withPriority(
        apkRecord({
          name: "low-priority-sh",
          version: "2.0-r0",
          provides: "/bin/sh=2.0-r0",
        }),
        1,
      ),
      withPriority(
        apkRecord({
          name: "preferred-sh",
          version: "1.0-r0",
          provides: "/bin/sh=1.0-r0",
        }),
        100,
      ),
      withPriority(
        apkRecord({
          name: "older-awk",
          version: "1.0-r0",
          provides: "/bin/awk=1.0-r0",
        }),
        50,
      ),
      withPriority(
        apkRecord({
          name: "newer-awk",
          version: "2.0-r0",
          provides: "/bin/awk=2.0-r0",
        }),
        50,
      ),
    ].join("\n\n"),
    "main",
  );
  const community = parseApkIndex(
    [
      apkRecord({ name: "sh-client", dependencies: "/bin/sh" }),
      apkRecord({ name: "awk-client", dependencies: "/bin/awk" }),
    ].join("\n\n"),
    "community",
  );
  const closure = resolvePackageClosure({
    architecture: "aarch64",
    indexes: [
      { repository: "main", records: main },
      { repository: "community", records: community },
    ],
    roots: ["sh-client", "awk-client"],
  });

  assert.deepEqual(
    closure.map(({ name }) => name),
    ["awk-client", "newer-awk", "preferred-sh", "sh-client"],
  );
});

test("builds exact config pins for a selected package and its resolved closure", async () => {
  const libfooBytes = Buffer.from("pinned libfoo apk");
  const xeyesBytes = Buffer.from("pinned xeyes apk");
  const mainIndex = makeIndexBytes(
    [
      apkRecord({ name: "musl" }),
      apkRecord({ name: "libfoo", version: "1.2-r0" }),
    ].join("\n\n"),
  );
  const communityIndex = makeIndexBytes(
    apkRecord({
      name: "xeyes",
      version: "1.3.1-r0",
      dependencies: "libfoo>=1.1-r0",
    }),
  );
  const expected = new Map([
    [
      "https://mirror.test/alpine/v3.25/main/aarch64/APKINDEX.tar.gz",
      mainIndex,
    ],
    [
      "https://mirror.test/alpine/v3.25/community/aarch64/APKINDEX.tar.gz",
      communityIndex,
    ],
    [
      "https://mirror.test/alpine/v3.25/main/aarch64/libfoo-1.2-r0.apk",
      libfooBytes,
    ],
    [
      "https://mirror.test/alpine/v3.25/community/aarch64/xeyes-1.3.1-r0.apk",
      xeyesBytes,
    ],
  ]);
  const fetchImpl = async (url) => {
    const bytes = expected.get(url);
    return bytes
      ? new Response(bytes, { status: 200 })
      : new Response("missing", { status: 404 });
  };

  const config = await buildAssetsConfig({
    packageSpecs: ["xeyes", "libfoo=1.2-r0"],
    baseUrl: "https://mirror.test/alpine/",
    fetchImpl,
  });

  assert.equal(config.alpineVersion, "v3.25");
  assert.equal(config.architecture, "aarch64");
  assert.equal(config.baseUrl, "https://mirror.test/alpine");
  assert.deepEqual(config.preinstalledPackages, ["musl"]);
  assert.deepEqual(config.roots, ["xeyes=1.3.1-r0", "libfoo=1.2-r0"]);
  assert.deepEqual(config.repositories, {
    main: {
      indexSha256: createHash("sha256").update(mainIndex).digest("hex"),
    },
    community: {
      indexSha256: createHash("sha256").update(communityIndex).digest("hex"),
    },
  });
  assert.deepEqual(
    config.packages.map(
      ({ name, version, repository, indexChecksum, sha256 }) => ({
        name,
        version,
        repository,
        indexChecksum,
        sha256,
      }),
    ),
    [
      {
        name: "libfoo",
        version: "1.2-r0",
        repository: "main",
        indexChecksum: q1(Buffer.from("libfoo:1.2-r0")),
        sha256: createHash("sha256").update(libfooBytes).digest("hex"),
      },
      {
        name: "xeyes",
        version: "1.3.1-r0",
        repository: "community",
        indexChecksum: q1(Buffer.from("xeyes:1.3.1-r0")),
        sha256: createHash("sha256").update(xeyesBytes).digest("hex"),
      },
    ],
  );
  await assert.rejects(
    buildAssetsConfig({
      packageSpec: "xeyes=1.0-r0",
      baseUrl: "https://mirror.test/alpine",
      fetchImpl,
    }),
    /No aarch64 provider/,
  );
});

test("rejects ambiguous virtual providers instead of silently choosing one", () => {
  const main = parseApkIndex(
    apkRecord({
      name: "provider-a",
      provides: "so:libshared.so.1=1.0-r0",
    }),
    "main",
  );
  const community = parseApkIndex(
    [
      apkRecord({
        name: "provider-b",
        provides: "so:libshared.so.1=1.0-r0",
      }),
      apkRecord({ name: "xeyes", dependencies: "so:libshared.so.1" }),
    ].join("\n\n"),
    "community",
  );

  assert.throws(
    () =>
      resolvePackageClosure({
        architecture: "aarch64",
        indexes: [
          { repository: "main", records: main },
          { repository: "community", records: community },
        ],
        roots: ["xeyes"],
      }),
    /Ambiguous provider/,
  );
});

test("compares common Alpine version revisions and rejects conflict syntax", () => {
  assert.equal(compareAlpineVersions("1.2-r1", "1.2-r0"), 1);
  assert.equal(compareAlpineVersions("1.2-r0", "1.2-r0"), 0);
  assert.throws(
    () =>
      resolvePackageClosure({
        architecture: "aarch64",
        indexes: [
          {
            repository: "main",
            records: parseApkIndex(
              apkRecord({ name: "xeyes", dependencies: "!conflicting-pkg" }),
              "main",
            ),
          },
        ],
        roots: ["xeyes"],
      }),
    /Conflict dependency/,
  );
});

test("downloads pinned files and preserves index and APK bytes in Alpine layout", async () => {
  const root = await mkdtemp(join(tmpdir(), "xeyes-assets-"));
  const outputDir = join(root, "site");
  try {
    const apkBytes = Buffer.from("pinned xeyes apk");
    const indexText = apkRecord({
      name: "xeyes",
      version: "1.3.1-r0",
      provides: "cmd:xeyes=1.3.1-r0",
    });
    const mainIndex = makeIndexBytes(apkRecord({ name: "musl" }));
    const communityIndex = makeIndexBytes(indexText);
    const expected = new Map([
      [
        "https://mirror.test/alpine/v3.25/main/aarch64/APKINDEX.tar.gz",
        mainIndex,
      ],
      [
        "https://mirror.test/alpine/v3.25/community/aarch64/APKINDEX.tar.gz",
        communityIndex,
      ],
      [
        "https://mirror.test/alpine/v3.25/community/aarch64/xeyes-1.3.1-r0.apk",
        apkBytes,
      ],
    ]);
    const fetchImpl = async (url) => {
      const bytes = expected.get(url);
      return bytes
        ? new Response(bytes, { status: 200 })
        : new Response("missing", { status: 404 });
    };
    const manifest = {
      schemaVersion: 1,
      alpineVersion: "v3.25",
      architecture: "aarch64",
      baseUrl: "https://mirror.test/alpine",
      repositories: {
        main: {
          indexSha256: createHash("sha256").update(mainIndex).digest("hex"),
        },
        community: {
          indexSha256: createHash("sha256")
            .update(communityIndex)
            .digest("hex"),
        },
      },
      preinstalledPackages: ["musl"],
      roots: ["xeyes=1.3.1-r0"],
      packages: [
        {
          name: "xeyes",
          version: "1.3.1-r0",
          repository: "community",
          indexChecksum: q1(Buffer.from("xeyes:1.3.1-r0")),
          sha256: createHash("sha256").update(apkBytes).digest("hex"),
        },
      ],
    };

    const result = await generateAssets({ manifest, outputDir, fetchImpl });
    assert.deepEqual(result, {
      architecture: "aarch64",
      packages: 1,
      repositories: ["main", "community"],
    });
    assert.deepEqual(
      await readFile(
        join(outputDir, "alpine/v3.25/community/aarch64/APKINDEX.tar.gz"),
      ),
      communityIndex,
    );
    assert.deepEqual(
      await readFile(
        join(outputDir, "alpine/v3.25/community/aarch64/xeyes-1.3.1-r0.apk"),
      ),
      apkBytes,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects an index that has changed since its checksum was pinned", async () => {
  const index = makeIndexBytes(apkRecord({ name: "musl" }));
  const manifest = {
    schemaVersion: 1,
    alpineVersion: "v3.25",
    architecture: "aarch64",
    baseUrl: "https://mirror.test/alpine",
    repositories: {
      main: { indexSha256: "0".repeat(64) },
    },
    preinstalledPackages: ["musl"],
    roots: ["xeyes"],
    packages: [
      {
        name: "xeyes",
        version: "1.0-r0",
        repository: "main",
        indexChecksum: q1(Buffer.from("xeyes:1.0-r0")),
        sha256: createHash("sha256").update(Buffer.from("x")).digest("hex"),
      },
    ],
  };
  const fetchImpl = async () => new Response(index, { status: 200 });

  await assert.rejects(
    generateAssets({
      manifest,
      outputDir: join(tmpdir(), "unused-xeyes-assets"),
      fetchImpl,
    }),
    /APKINDEX SHA-256 mismatch/,
  );
});
