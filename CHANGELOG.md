# Changelog

Changes in `@eneris/conf`, a fork of [sindresorhus/conf](https://github.com/sindresorhus/conf). Version numbers follow the upstream version the fork is based on.

## 16.2.0 - 2026-12-29

### Added

- `.flushSync()`: writes what can be written without waiting, before it returns, for when the process is about to end and `.flush()` cannot be awaited. In sync mode, and in async mode without `encryption`, it writes the latest data. With `encryption` it writes the newest data that `encrypt` has finished, so a change whose encryption is still running stays unwritten and `.hasUnwrittenChanges` stays `true`. It never throws: a failed write is logged. When it writes during a write in flight, the store writes the latest data once more after that write has landed.

### Changed

- With `encryption` and `writeTimeout`, a change that waits to be written is encrypted ahead, one encryption at a time, and the write uses that result. So `encrypt` can be called more often than the file is written; before, it was called once per write. A failed encryption ahead is not logged: the write encrypts again and logs when that fails too.

## 16.1.1 - 2026-12-11

### Breaking

- Data that fails the `schema` when the store loads it is repaired instead of thrown: each failed property is reset to its default or deleted, an error inside an array item removes that item from the array, the repair runs again on its result up to 3 passes by default, and when that is not enough the whole store starts from the defaults. The repaired data replaces the file. Defaults that break the schema fail the load, even when the file overrides them; only errors about a key the defaults leave out (`required`, `dependentRequired`) and root errors that name no key are ignored. Changing the store, as with `.set()`, still throws on a schema violation.
- `clearInvalidConfig` no longer clears data that fails the `schema`, and `onLoadFailure` is no longer called for it. Both handle only a file that cannot be read, deserialized or decrypted, and `onLoadFailure` also a failed migration.
- In sync mode, `.clearCache()` repairs data that fails the `schema` instead of throwing.
- With `migrations`, the `projectVersion` option must be a valid semver version, also for a new store, or the load fails with an error that says so. Before, a new store accepted any version, and an existing one failed with `Invalid Version`.

### Added

- `onSchemaViolation` option: called with `{error, resetKeys}` when data that the store loads fails the `schema` and has been repaired. `resetKeys` lists the reset keys in dot notation, or is `undefined` when the whole store was reset. An error the function throws is logged.
- `schemaRepairPasses` option: the most repair passes that data failing the `schema` gets before the whole store starts from the defaults. Defaults to 3. With `ajvOptions: {allErrors: false}` each pass sees only the first error, so data with more failing properties than this number starts from the defaults.
- `onLoadFailure` option: a store whose load fails (a read or decryption that still fails after the retry, a file that cannot be deserialized, or a failed migration) is reset as a new store instead. The defaults apply, the `projectVersion` is recorded and `initMigration` runs, but no versioned migration runs again. Then the function is called with the error, once the store is loaded, and the load succeeds. An error the function throws is logged. A reset that fails itself passes its error on and leaves the file untouched. In sync mode with this option, a failed write is logged instead of thrown, during the load and after it.

### Changed

- A failed read or decryption of the config file is tried once more right away before `.load()` rejects (in sync mode, before the constructor throws). A missing file, a failed deserialization and a failed migration are not tried again. The error passes on unchanged.
- `clearInvalidConfig` now also clears the config when the file cannot be decrypted, as the readme already documented.
- In sync mode, `.clearCache()` does not re-read the file while the store has changes that are not on disk yet, so it keeps a change whose write failed as well. Before, it kept only a change that waited for `writeTimeout`.
- In async mode, reading or watching the store from outside its own `.load()` throws until `.load()` has resolved, also while the migrations run. 16.0.1 and 16.0.2 allowed reading and watching once the file was read.

### Documented

- `.load()` also rejects when the file cannot be deserialized, and when the defaults break the schema.
- `.merge()`: a missing or `null` item counts as an empty object.

What a failed `.load()` leaves behind in async mode without `onLoadFailure`:

- `.load()` and `.whenLoaded` reject with the same error, and `.isLoaded` stays `false`.
- `.get()`, `.set()`, `.has()` and `.store` throw that the store is not loaded.
- `.flush()` resolves and writes nothing. The migrations that completed before a failed one are written by `.load()` before it rejects.
- The store stays unusable, unless `onLoadFailure` is set, which resets the store and lets the load resolve.

### Internal

- CI uses `actions/checkout@v7` and `actions/setup-node@v7`.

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
- `.merge(key, value)`: merges an object into the object at `key`. A missing or `null` item counts as an empty object. Throws a `TypeError` when either side is not an object; arrays count as non-objects.
- `.runAtomicChange(handler)`: runs `handler` with change events held back and dispatches one `change` event when it finishes. Atomic changes wait for each other. `.setAtomicChangeLock()` and `.currentAtomicChangeLock` expose the same lock for manual use.
- `.lastUpdate`: the time in milliseconds of the last change to the store's data made through this instance.

### Changed

- The recorded migration version never moves backwards.

### Removed

- The `encryptionKey` and `encryptionAlgorithm` options. Use `encryption` instead.
- The `cache` option of upstream 16.0.0 is not included.
