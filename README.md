# xeyes-assets

[![ShadowClaw](https://img.shields.io/badge/Github-xt--ml%2Fshadow--claw-red.svg)](https://github.com/xt-ml/shadow-claw)
[![xeyes-assets](https://img.shields.io/badge/Github-xt--ml%2Fxeyes--assets-green.svg)](https://github.com/xt-ml/xeyes-assets)
[![Ask DeepWiki](https://img.shields.io/badge/DeepWiki-xt--ml%2Fxeyes--assets-blue.svg)](https://deepwiki.com/xt-ml/xeyes-assets)

Pinned Alpine APK assets for the ShadowClaw [xeyes](https://xt-ml.github.io/xeyes/) kiosk. The first published set is Alpine `v3.25`, `aarch64`, from `main` and `community`.

[![xeyes](https://xt-ml.github.io/xeyes/pages/resources/assets/screenshots/xeyes-screenshot.png)](https://xt-ml.github.io/xeyes/)

## Generate the Pages site

Requires Node.js 24 or newer. From this repository, run:

```sh
npm test
npm run build
```

## Immutable Pages snapshots

The publishing workflow stores a verified Alpine asset bundle as a GitHub Release asset tagged from the SHA-256 of `assets.config.json`. After the snapshot is created, later Pages deployments reuse that bundle instead of fetching mutable Alpine indexes and APKs again. Changing the asset lock creates a new snapshot; the workflow verifies its package and index checksums before publishing it to Pages.

## Generate an asset config for any package

New locks include matching Alpine `install_if` packages and their dependencies in the cache. These are not necessarily mandatory recipe pins. List additional preinstalled packages with `--preinstalled` so their conditions can be evaluated.

Use the reusable Node script to resolve a root package and write its exact dependency closure into `assets.config.json`:

```sh
npm run build:config -- --package xeyes
```

An unversioned package name selects the version in the current Alpine index, then writes that exact version into the generated config. To request a specific version and customize the Alpine inputs:

```sh
npm run build:config -- \
  --package xeyes=1.3.1-r0 \
  --alpine v3.25 \
  --arch aarch64 \
  --repositories main,community \
  --preinstalled musl
```

The script downloads the selected repositories' `APKINDEX.tar.gz` files, resolves package and virtual-library dependencies, and downloads the resolved APK archives to calculate their SHA-256 pins. It uses only Node.js built-ins, supports Alpine `aarch64`, and does not use a container or `apk`. Use `--preinstalled none` when the kiosk base has no packages to exclude, and `--output <path>` to write somewhere other than `assets.config.json`. Review the result and keep its root package version aligned with the kiosk recipe before publishing.

The build is plain JavaScript: it downloads and parses Alpine's `APKINDEX.tar.gz` files, resolves the xeyes dependency closure, verifies the pinned repository index hashes and APK metadata, downloads the pinned APKs, checks their SHA-256 hashes, and writes the site to `dist/`. It does not use a container, `apk`, `abuild`, or third-party JavaScript dependencies.

`assets.config.json` is the lock file. It records the target release and architecture, the preinstalled base package (`musl`), root package pin, repository index SHA-256 pins, and each required APK's exact version, repository, APKINDEX identity, and archive SHA-256. Refresh the lock and the xeyes recipe together when intentionally updating the package set. The build fails if the resolved closure differs from the pins or an upstream index has changed.

The resolver reads package names, dependencies, and provided capabilities from the Alpine indexes, including dependencies crossing from `community` into `main`. It checks dependency version constraints for the configured package graph and rejects ambiguous providers and conflict dependencies rather than guessing. It is intentionally not a general replacement for apk's full solver.

The original signed indexes and APK bytes are copied without modification to:

```text
dist/alpine/v3.25/main/aarch64/
dist/alpine/v3.25/community/aarch64/
```

GitHub Actions publishes the contents of `dist/` at:

```text
https://xt-ml.github.io/xeyes-assets/
```

This is a partial cache, not a complete Alpine mirror. ShadowClaw tries it first for the configured Alpine/aarch64 xeyes provisioning flow and falls back to the existing Alpine mirrors for cache misses or service failures.

Keep Alpine's package metadata and licensing notices intact. The original `APKINDEX` files retain upstream license fields; package sources are available from the corresponding Alpine aports repositories.
