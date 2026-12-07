# Changelog

Changes in `@eneris/conf`, a fork of [sindresorhus/conf](https://github.com/sindresorhus/conf). Version numbers follow the upstream version the fork is based on.

## 16.0.2 - 2026-12-07

### Changed

- Documentation only: added this changelog, documented `.merge()`, `.runAtomicChange()`, `.setAtomicChangeLock()`, `.currentAtomicChangeLock` and `.lastUpdate` in the readme, and corrected the `lastUpdate` doc comment. No code changes.

## 16.0.1 - 2026-12-07

### Added

- `.isLoaded`: whether the store is loaded. Always `true` in sync mode; in async mode it turns `true` once `.load()` has resolved.
- `.whenLoaded`: a promise that settles with the store's load, for code that needs the store while another part of the app owns the `.load()` call. It does not start the load.

### Changed

- Internal: sync and async mode now share one implementation of reading, writing, encryption and the write schedule, and migration planning is a separate pure function. The public interface and the config file format do not change.

## 16.0.0 - 2026-12-02

Based on [conf 16.0.0](https://github.com/sindresorhus/conf/releases/tag/v16.0.0). Differences from upstream:

### Added

- `mode` option: `'sync'` (default) or `'async'`. In async mode, call `.load()` before anything else.
- `encryption` option: custom `encrypt` and `decrypt` functions, which may be async. A store with `encryption` always runs in async mode.
- `writeTimeout` option: the first change is written at once, and the changes of the following `writeTimeout` milliseconds are collected into one more write.
- `initMigration` option: a function that runs once for a config file created from scratch.
- `.mutate(key, mutation)`, `.load()`, `.flush()`, `.writeToDisk()` and `.hasUnwrittenChanges`.
- `.merge(key, value)`: merges an object into the object at `key`. A missing item counts as an empty object. Throws a `TypeError` when either side is not an object; arrays count as non-objects.
- `.runAtomicChange(handler)`: runs `handler` with change events held back and dispatches one `change` event when it finishes. Atomic changes wait for each other. `.setAtomicChangeLock()` and `.currentAtomicChangeLock` expose the same lock for manual use.
- `.lastUpdate`: the time in milliseconds of the last change to the store's data made through this instance.

### Changed

- The recorded migration version never moves backwards.

### Removed

- The `encryptionKey` and `encryptionAlgorithm` options. Use `encryption` instead.
- The `cache` option of upstream 16.0.0 is not included.
