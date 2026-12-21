import assert from "node:assert/strict";
import test from "node:test";
import {
  parseApkIndex,
  resolveCacheClosure,
} from "../scripts/build-assets.mjs";

function record(
  name,
  { version = "1.0-r0", dependencies, provides, installIf } = {},
) {
  return [
    `P:${name}`,
    `V:${version}`,
    "A:aarch64",
    "C:Q1test=",
    ...(dependencies ? [`D:${dependencies}`] : []),
    ...(provides ? [`p:${provides}`] : []),
    ...(installIf ? [`i:${installIf}`] : []),
  ].join("\n");
}

test("caches recursive install_if packages and their dependencies", () => {
  const main = parseApkIndex(
    [
      record("app", { dependencies: "library" }),
      record("library", { version: "2.2.6-r0", provides: "feature=2.2.6" }),
      record("support"),
      record("automatic", {
        dependencies: "support",
        installIf: "library~2.2.6",
      }),
      record("second", { installIf: "automatic feature>=2.2" }),
      record("wrong-version", { installIf: "library>=3.0" }),
      record("missing-condition", { installIf: "library missing" }),
    ].join("\n\n"),
    "main",
  );
  const result = resolveCacheClosure({
    architecture: "aarch64",
    indexes: [{ repository: "main", records: main }],
    roots: ["app"],
  });
  assert.deepEqual(
    result.map(({ name }) => name),
    ["app", "automatic", "library", "second", "support"],
  );
});

test("recognizes preinstalled triggers and negative conditions", () => {
  const main = parseApkIndex(
    [
      record("base"),
      record("app"),
      record("addon", { installIf: "app base !disabled" }),
      record("disabled"),
    ].join("\n\n"),
    "main",
  );
  const options = {
    architecture: "aarch64",
    indexes: [{ repository: "main", records: main }],
    preinstalledPackages: ["base"],
  };
  assert.deepEqual(
    resolveCacheClosure({ ...options, roots: ["app"] }).map(({ name }) => name),
    ["addon", "app"],
  );
  assert.deepEqual(
    resolveCacheClosure({ ...options, roots: ["app", "disabled"] }).map(
      ({ name }) => name,
    ),
    ["app", "disabled"],
  );
});
