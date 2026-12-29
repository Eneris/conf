# conf

> Simple config handling for your app or module

All you have to care about is what to persist. This module will handle all the dull details like where and how.

**It does not support multiple processes writing to the same store.**\
I initially made this tool to let command-line tools persist some data.

*If you need this for Electron, check out [`electron-store`](https://github.com/sindresorhus/electron-store) instead.*

## Install

```sh
npm install conf
```

## Usage

```js
import Conf from 'conf';

const config = new Conf({projectName: 'foo'});

config.set('unicorn', '🦄');
console.log(config.get('unicorn'));
//=> '🦄'

// Use dot-notation to access nested properties
config.set('foo.bar', true);
console.log(config.get('foo'));
//=> {bar: true}

config.delete('unicorn');
console.log(config.get('unicorn'));
//=> undefined
```

Or [create a subclass](https://github.com/sindresorhus/electron-store/blob/main/index.js).

## API

Changes are written to disk atomically, so if the process crashes during a write, it will not corrupt the existing config.

By default, the config file is read and written synchronously. See the [`mode`](#mode) option for a store that does its file I/O asynchronously.

### Conf(options?)

Returns a new instance.

### options

Type: `object`

#### defaults

Type: `object`

Default values for the config items.

> [!NOTE]
> The values in `defaults` will overwrite the `default` key in the `schema` option.

#### schema

Type: `object`

[JSON Schema](https://json-schema.org) to validate your config data.

This will be the [`properties`](https://json-schema.org/understanding-json-schema/reference/object.html#properties) object of the JSON schema. That is, define `schema` as an object where each key is the name of your data's property and each value is a JSON schema used to validate that property.

> [!NOTE]
> The ajv dependency may cause CSP violations. See [Can I use `conf` with strict Content Security Policy (CSP)?](#can-i-use-conf-with-strict-content-security-policy-csp).

Example:

```js
import Conf from 'conf';

const schema = {
	foo: {
		type: 'number',
		maximum: 100,
		minimum: 1,
		default: 50
	},
	bar: {
		type: 'string',
		format: 'url'
	}
};

const config = new Conf({
	projectName: 'foo',
	schema
});

console.log(config.get('foo'));
//=> 50

config.set('foo', '1');
// [Error: Config schema violation: `foo` should be number]
```

> [!NOTE]
> The `default` value will be overwritten by the `defaults` option if set.

Data that fails the schema when the store loads it is repaired instead of thrown: each failed property is reset to its default, or deleted when it has none, and an error inside an array item removes that item from the array. The repair runs up to [`schemaRepairPasses`](#schemarepairpasses) passes, as a pass can uncover new errors; when that is not enough, the whole store starts from the defaults. [`onSchemaViolation`](#onschemaviolation) tells you about each repair. Changing the store, as with `set()`, still throws on a schema violation.

To have `get()` return the right types, annotate the schema with `Schema<T>`:

```ts
import Conf, {type Schema} from 'conf';

type Store = {
	isEnabled: boolean;
	interval: number;
};

const schema: Schema<Store> = {
	isEnabled: {type: 'boolean'},
	interval: {type: 'number'}
};

const config = new Conf({projectName: 'foo', schema});

console.log(config.get('isEnabled'));
//=> typed as boolean
```

Without the annotation, TypeScript cannot tell the value types from the schema, so `get()` returns `unknown`. If you also pass `defaults`, the schema still wins the inference, so a key that is only in `defaults` is an error.

#### rootSchema

Type: `object`

Root-level [JSON Schema keywords](https://json-schema.org/understanding-json-schema/reference) for the schema, such as `additionalProperties` or `patternProperties`.

The `properties` keyword comes from the `schema` option. Do not put `properties` in `rootSchema`, as it will throw.

Example:

```js
import Conf from 'conf';

const store = new Conf({
	projectName: 'foo',
	schema: { /* … */ },
	rootSchema: {
		additionalProperties: false
	}
});
```

Example with `patternProperties`, for when you do not know the key names in advance:

```js
import Conf from 'conf';

const store = new Conf({
	projectName: 'foo',
	rootSchema: {
		patternProperties: {
			'^.*$': {
				type: 'object',
				properties: {
					schedule: {type: 'string'}
				}
			}
		}
	}
});
```

#### ajvOptions

Type: `object`

[Options passed to AJV](https://ajv.js.org/options.html).

Under the hood, the JSON Schema validator [ajv](https://ajv.js.org/json-schema.html) is used to validate your config. We use [JSON Schema draft-2020-12](https://json-schema.org/draft/2020-12/release-notes) and support all validation keywords and formats.

> [!NOTE]
> By default, `allErrors` and `useDefaults` are both set to `true`, but can be overridden.

> [!NOTE]
> Ajv options that change the data while validating it fix loaded data without the repair: `onSchemaViolation` is not called, and the file keeps the old data until the next write. This holds for `removeAdditional`, `coerceTypes` and `useDefaults: 'empty'`, and for the nested schema defaults that the default `useDefaults: true` fills in.

Example:

```js
import Conf from 'conf';

const store = new Conf({
	projectName: 'foo',
	schema: { /* … */ },
	rootSchema: {
		additionalProperties: false
	},
	ajvOptions: {
		removeAdditional: true
	}
});
```

#### migrations

Type: `object`

**Important: I cannot provide support for this feature. It has some known bugs. I have no plans to work on it, but pull requests are welcome.**

You can use migrations to perform operations to the store whenever a **project version** is upgraded.

The `migrations` object should consist of a key-value pair of `'version': handler`. The `version` can also be a [semver range](https://github.com/npm/node-semver#ranges).

The store keeps its migration bookkeeping in the config file under a reserved `__internal__` key. It is not exposed through `.store`, `.get()`, `.has()` or iteration.

Migrations do not run for a config file that does not exist yet. There is no old data to migrate, so the store starts at the current project version. A config file that exists but has no recorded version is still migrated, which covers an app that shipped before it had migrations. For setup work on a store created from scratch, use [`initMigration`](#initmigration).

The recorded version never moves backwards, so running an older `projectVersion` does not run those migrations again.

Example:

```js
import Conf from 'conf';

const store = new Conf({
	projectName: 'foo',
	projectVersion: …,
	migrations: {
		'0.0.1': store => {
			store.set('debugPhase', true);
		},
		'1.0.0': store => {
			store.delete('debugPhase');
			store.set('phase', '1.0.0');
		},
		'1.0.2': store => {
			store.set('phase', '1.0.2');
		},
		'>=2.0.0': store => {
			store.set('phase', '>=2.0.0');
		}
	}
});
```

> [!NOTE]
> The version the migrations use refers to the **project version** by default. If you want to change this behavior, specify the [`projectVersion`](#projectversion) option.

In async [`mode`](#mode), a handler can be async:

- [`.load()`](#load) awaits each handler before it runs the next one.
- Inside a handler, the store works as usual, also after an `await`. Outside of the handlers, reading or changing the store throws until `.load()` has resolved, so no other code sees the unfinished changes of the handlers.
- Nothing a handler changes is written or reported before the load finishes, not even when the handler calls `.writeToDisk()`. The changes of all handlers are written together after the last one and reported then with one `change` event. An `.onDidChange()` or `.onDidAnyChange()` callback added inside a handler gets the value it saw then as `oldValue`. Outside of the handlers, adding such a callback throws until `.load()` has resolved, like reading.
- When a handler throws or rejects, its changes are dropped and `.load()` rejects. The handlers that finished before it are kept and written, so only the failed handler and the ones after it run again next time.
- A handler cannot await `.flush()` of the store it migrates. Other stores that are already loaded work normally inside a handler.

In sync mode, a promise returned by a handler is not awaited.

#### beforeEachMigration

Type: `Function`\
Default: `undefined`

The given callback function will be called before each migration step.

The function receives the store as the first argument and a context object as the second argument with the following properties:

- `fromVersion` - The version the migration step is being migrated from.
- `toVersion` - The version the migration step is being migrated to.
- `finalVersion` - The final version after all the migrations are applied.
- `versions` - The versions that will run in this migration pass.

This can be useful for logging purposes, preparing migration data, etc.

In async [`mode`](#mode), the callback can be async and is awaited.

Example:

```js
import Conf from 'conf';

console.log = someLogger.log;

const mainConfig = new Conf({
	projectName: 'foo1',
	beforeEachMigration: (store, context) => {
		console.log(`[main-config] migrate from ${context.fromVersion} → ${context.toVersion}`);
	},
	migrations: {
		'0.4.0': store => {
			store.set('debugPhase', true);
		},
	}
});

const secondConfig = new Conf({
	projectName: 'foo2',
	beforeEachMigration: (store, context) => {
		console.log(`[second-config] migrate from ${context.fromVersion} → ${context.toVersion}`);
	},
	migrations: {
		'1.0.1': store => {
			store.set('debugPhase', true);
		},
	}
});
```

#### initMigration

Type: `Function`\
Default: `undefined`

A function that runs once for a config file created from scratch, after the defaults are applied and the [`projectVersion`](#projectversion) is recorded. It receives the store, like a migration.

It requires the [`projectVersion`](#projectversion) option. The [`migrations`](#migrations) and [`beforeEachMigration`](#beforeeachmigration) do not run for such a store.

In async [`mode`](#mode), [`.load()`](#load) awaits it. In sync mode, a returned promise is not awaited.

When it throws, its changes are rolled back and the error is rethrown. It does not run again, since the recorded version is already written. It runs again only if the config file is deleted or its first write fails.

Example:

```js
import Conf from 'conf';

const config = new Conf({
	projectName: 'foo',
	projectVersion: …,
	initMigration: store => {
		store.set('firstRun', new Date().toISOString());
	}
});
```

#### configName

Type: `string`\
Default: `'config'`

Name of the config file (without extension).

Useful if you need multiple config files for your app or module. For example, different config files between two major versions.

#### projectName

Type: `string`

**Required unless you specify the `cwd` option.**

You can fetch the `name` field from package.json:

```js
import Conf from 'conf';
import packageJson from './package.json' assert {type: 'json'};

const config = new Conf({projectName: packageJson.name});
```

#### projectVersion

Type: `string`

**Required if you specify the `migrations` option.** With `migrations` it must be a valid semver version, also for a new store.

You can fetch the `version` field from package.json.

#### cwd

Type: `string`\
Default: System default [user config directory](https://github.com/sindresorhus/env-paths#pathsconfig)

**You most likely don't need this. Please don't use it unless you really have to. By default, it will pick the optimal location by adhering to system conventions. You are very likely to get this wrong and annoy users.**

Overrides `projectName`.

By default the config is stored in the [system user's config directory](https://github.com/sindresorhus/env-paths#pathsconfig); running under another user reads a different store. Set `cwd` to share across users.

The only use-case I can think of is having the config located in the app directory or on some external storage.

#### mode

Type: `'sync' | 'async'`\
Default: `'sync'`

How the store reads and writes its file.

With `'sync'`, the constructor reads the file and every write is synchronous.

With `'async'`, the constructor does no file I/O:

- You must await [`.load()`](#load) before you use the store. Reading, watching or changing the store throws until it has resolved, also while the [migrations](#migrations) run. Only the store's own migrations can use it during the load.
- After that, reads and changes are still synchronous. A change is visible in memory at once and is written to the file in the background.
- The store writes one thing at a time, and each write takes the latest data. An older write can never replace a newer one, except when [`.flushSync()`](#flushsync) writes during a write in flight: that write then lands on top, and the store writes the latest data once more.
- Await [`.flush()`](#flush) when the data has to be on disk, for example before the process exits.
- A failed write does not throw. It is logged with `console.error` (the error only, never the data) and [`.hasUnwrittenChanges`](#hasunwrittenchanges) stays `true`. The next write, `.writeToDisk()` or `.flush()` tries again.
- The [`watch`](#watch) option and `.clearCache()` are not supported. Both throw.

```js
import Conf from 'conf';

const config = new Conf({projectName: 'foo', mode: 'async'});

await config.load();

config.set('unicorn', '🦄');
console.log(config.get('unicorn'));
//=> '🦄'

await config.flush();
```

The [`encryption`](#encryption) option always turns on `'async'`, even when you set `mode: 'sync'`.

#### encryption

Type: `object`\
Default: `undefined`

Functions that encrypt the config before it is written and decrypt it after it is read:

- `encrypt(data: string): Promise<Buffer>`
- `decrypt(data: Buffer): Promise<string>`

Both must return a promise. Setting this option turns on async [`mode`](#mode), so you must await [`.load()`](#load) before you use the store.

> [!NOTE]
> Before version 16, these functions were synchronous and a store with encryption was read in the constructor.

Nothing is written before `encrypt` has resolved. When it rejects, the write counts as failed. With [`writeTimeout`](#writetimeout), a change that waits to be written is encrypted ahead, so that [`.flushSync()`](#flushsync) can write it, which means `encrypt` can be called more often than the file is written.

Example with the `safeStorage` module of Electron:

```js
import {safeStorage} from 'electron';
import Conf from 'conf';

const config = new Conf({
	projectName: 'foo',
	encryption: {
		encrypt: data => safeStorage.encryptStringAsync(data),
		decrypt: async data => {
			const {result} = await safeStorage.decryptStringAsync(data);
			return result;
		}
	}
});

await config.load();
```

#### fileExtension

Type: `string`\
Default: `'json'`

Extension of the config file.

You would usually not need this, but could be useful if you want to interact with a file with a custom file extension that can be associated with your app. These might be simple save/export/preference files that are intended to be shareable or saved outside of the app.

#### clearInvalidConfig

Type: `boolean`\
Default: `false`

The config is cleared if reading the config file causes a `SyntaxError` (malformed JSON) or a decryption failure when using `encryption`. Data that fails the [`schema`](#schema) is repaired instead. This is a good behavior for unimportant data, as the config file is not intended to be hand-edited, so it usually means the config is corrupt and there's nothing the user can do about it anyway. However, if you let the user edit the config file directly, mistakes might happen and it could be more useful to throw an error when the config is invalid instead of clearing.

#### onLoadFailure

Type: `(error: unknown) => void`\
Default: `undefined`

Keeps the store usable when its load fails: a read or decryption that still fails after one retry, a file that cannot be deserialized, or a migration that throws. Data that fails the [`schema`](#schema) does not fail the load: it is repaired and reported to [`onSchemaViolation`](#onschemaviolation).

With this option, such a store is reset as if it had no config file. The `defaults` apply, the `projectVersion` is recorded and [`initMigration`](#initmigration) runs, but no versioned migration runs again. The reset data is written when the load finishes and replaces the old file. Then the function is called with the error, and the load succeeds: in async [`mode`](#mode) `.load()` resolves, in sync mode the constructor returns. The store is loaded when the function runs. An error the function throws is logged with `console.error`.

When `clearInvalidConfig` clears the store, the load has not failed, and the function is not called. When the reset itself fails, because `defaults`, the `schema` or `initMigration` do not fit a new store, the load fails with that error and nothing is written.

In sync mode, the writes of the load are made once the store is loaded or reset, and a failed write is logged with `console.error` instead of thrown, during the load and after it. The change stays in memory, and the next write tries again.

```js
const config = new Conf({
	projectName: 'foo',
	defaults: {theme: 'light'},
	onLoadFailure: error => {
		reportError(error);
	}
});
```

#### onSchemaViolation

Type: `(violation: {error: Error; resetKeys: string[] | undefined}) => void`\
Default: `undefined`

Called when data that the store loads fails the [`schema`](#schema) and has been repaired. The data is checked when the file is read (unless [`migrations`](#migrations) still have to run), after the migrations, and after the `defaults` are applied. A read of `.clearCache()` or of [`watch`](#watch) is checked too.

The repair resets each failed property to its default, or deletes it when it has none. An error inside an array item removes that item from the array and keeps the other items; when arrays are nested, the item of the innermost array is removed. A pass can uncover new errors, such as a missing required property after a delete, so the repair runs again on its result, up to [`schemaRepairPasses`](#schemarepairpasses) passes. When the data is still invalid after the last pass, or an error does not belong to one property, such as an error at the root, the whole store starts from the defaults: the recorded migration version is kept, and no migration runs again. The repaired data is written like any change: in sync mode right away, in async mode when `.load()` finishes, with its one `change` event. Defaults that break the schema fail the load with the violation, even when the file overrides them. Only errors about a key the defaults leave out (`required`, `dependentRequired`) and root errors that name no key are ignored; any other error counts, also a nested one such as `minProperties` that the file would satisfy.

The function gets an object with:

- `error`: the `Config schema violation: …` error, which lists every failed property.
- `resetKeys`: the keys that were reset or deleted and the array items that were removed, in dot notation such as `obj.x` or `list[1]`, pass by pass, each once per pass, in the order of the errors. An array item has the index it had before its pass. `undefined` when the whole store was reset.

It is called once per load or read that repaired data, when the store is loaded: in sync mode before the constructor or `.clearCache()` returns, in async mode when `.load()` finishes. It is not called for valid data, nor when the load fails. An error the function throws is logged with `console.error`.

```js
const config = new Conf({
	projectName: 'foo',
	schema: {theme: {type: 'string', default: 'light'}},
	onSchemaViolation: ({error, resetKeys}) => {
		reportError(error, resetKeys);
	}
});
```

#### schemaRepairPasses

Type: `number`\
Default: `3`

The most repair passes that data failing the [`schema`](#schema) gets before the whole store starts from the defaults. See [`onSchemaViolation`](#onschemaviolation). Must be a positive integer.

With [`ajvOptions: {allErrors: false}`](#ajvoptions) each pass sees only the first error, so data with more failing properties than this number starts from the defaults.

#### serialize

Type: `Function`\
Default: `value => JSON.stringify(value, null, '\t')`

Function to serialize the config object to a UTF-8 string when writing the config file.

You would usually not need this, but it could be useful if you want to use a format other than JSON.

#### deserialize

Type: `Function`\
Default: `JSON.parse`

Function to deserialize the config object from a UTF-8 string when reading the config file.

You would usually not need this, but it could be useful if you want to use a format other than JSON.

#### projectSuffix

Type: `string`\
Default: `'nodejs'`

**You most likely don't need this. Please don't use it unless you really have to.**

Suffix appended to `projectName` during config file creation to avoid name conflicts with native apps.

You can pass an empty string to remove the suffix.

For example, on macOS, the config file will be stored in the `~/Library/Preferences/foo-nodejs` directory, where `foo` is the `projectName`.

#### accessPropertiesByDotNotation

Type: `boolean`\
Default: `true`

Accessing nested properties by dot notation. For example:

```js
import Conf from 'conf';

const config = new Conf({projectName: 'foo'});

config.set({
	foo: {
		bar: {
			foobar: '🦄'
		}
	}
});

console.log(config.get('foo.bar.foobar'));
//=> '🦄'
```

Alternatively, you can set this option to `false` so the whole string would be treated as one key.

```js
import Conf from 'conf';

const config = new Conf({
	projectName: 'foo',
	accessPropertiesByDotNotation: false
});

config.set({
	'foo.bar.foobar': '🦄'
});

console.log(config.get('foo.bar.foobar'));
//=> '🦄'
```

#### watch

type: `boolean`\
Default: `false`

Watch for any changes in the config file and call the callback for `onDidChange` or `onDidAnyChange` if set. This is useful if there are multiple processes changing the same config file.

Not supported in async [`mode`](#mode): the constructor throws.

#### configFileMode

Type: `number`\
Default: `0o666`

The [mode](https://en.wikipedia.org/wiki/File-system_permissions#Numeric_notation) used when creating the config file.

The mode is modified by the [process umask](https://en.wikipedia.org/wiki/Umask). With the typical umask of `0o022`, the default results in `0o644`. Config files are also stored in a location that is typically protected already, so the default is usually fine.

You would usually not need this, but it could be useful if you use a custom `cwd`. Setting `0o600` would make the file only readable by the owner.

> [!NOTE]
> Setting restrictive permissions can cause problems if different users need to read the file. A common problem is a user running your tool with and without `sudo` and then not being able to access the config the second time.

#### writeTimeout

Type: `number`\
Default: `0`

The first change is written right away. The changes of the following `writeTimeout` milliseconds are collected into one more write at the end of that time.

With `0`, every change is written right away.

Use [`.writeToDisk()`](#writetodisk) or [`.flush()`](#flush) to write without waiting.

### Instance

You can use [dot-notation](https://github.com/sindresorhus/dot-prop) in a `key` to access nested properties.

The instance is [`iterable`](https://developer.mozilla.org/en/docs/Web/JavaScript/Reference/Iteration_protocols) so you can use it directly in a [`for…of`](https://developer.mozilla.org/en/docs/Web/JavaScript/Reference/Statements/for...of) loop.

#### .set(key, value)

Set an item.

The `value` must be JSON serializable. Trying to set the type `undefined`, `function`, or `symbol` will result in a TypeError.

#### .set(object)

Set multiple items at once.

#### .mutate(key, mutation)

Calls supplied mutation on the item and replaces it with its result.

#### .merge(key, value)

Merge the properties of `value` into the object at `key`.

A missing or `null` item counts as an empty object. Throws a `TypeError` when the item or `value` is not an object; arrays count as non-objects.

#### .get(key, defaultValue?)

Get an item or `defaultValue` if the item does not exist.

Tip: To get all items, see [`.store`](#store).

#### .reset(...keys)

Reset items to their default values, as defined by the `defaults` or `schema` option.

Use `.clear()` to reset all items.

#### .has(key)

Check if an item exists.

#### .appendToArray(key, value)

Append an item to an array.

If the key doesn't exist, it will be created as an array. If the key exists and is not an array, a `TypeError` will be thrown.

The `value` must be JSON serializable. Trying to set the type like `undefined`, `function`, or `symbol` will result in a `TypeError`.

```js
config.set('items', [{name: 'foo'}]);
config.appendToArray('items', {name: 'bar'});
console.log(config.get('items'));
//=> [{name: 'foo'}, {name: 'bar'}]

// Creates array if key doesn't exist
config.appendToArray('newItems', 'first');
console.log(config.get('newItems'));
//=> ['first']
```

#### .delete(key)

Delete an item.

#### .clear()

Delete all items.

This resets known items to their default values, if defined by the `defaults` or `schema` option.

#### .onDidChange(key, callback)

`callback`: `(newValue, oldValue) => {}`

Watches the given `key`, calling `callback` on any changes.

When a key is first set `oldValue` will be `undefined`, and when a key is deleted `newValue` will be `undefined`.

Returns a function which you can use to unsubscribe:

```js
const unsubscribe = config.onDidChange(key, callback);

unsubscribe();
```

#### .onDidAnyChange(callback)

`callback`: `(newValue, oldValue) => {}`

Watches the whole config object, calling `callback` on any changes.

`oldValue` and `newValue` will be the config object before and after the change, respectively. You must compare `oldValue` to `newValue` to find out what changed.

Returns a function which you can use to unsubscribe:

```js
const unsubscribe = config.onDidAnyChange(callback);

unsubscribe();
```

#### .runAtomicChange(handler)

Returns a `Promise` that resolves when `handler` has finished.

Runs `handler` while holding the atomic change lock: its changes dispatch no `change` event, and one `change` event follows when it finishes. An atomic change started while another one runs waits for it.

#### .setAtomicChangeLock(shouldWaitForPrevious?)

Returns a `Promise` for the lock, an object from [`Promise.withResolvers()`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise/withResolvers). Call its `resolve()` to release the lock, which dispatches one `change` event.

With `shouldWaitForPrevious` set to `true` (default), it waits until the held lock is released, then takes a new one. With `false`, it returns the held lock, if any.

#### .currentAtomicChangeLock

Type: `PromiseWithResolvers<void> | undefined`

The held atomic change lock, if any. Read-only.

#### .events

An [`EventTarget`](https://developer.mozilla.org/en-US/docs/Web/API/EventTarget) that dispatches a `change` event whenever the config changes. This is what `.onDidChange()` and `.onDidAnyChange()` listen on, and it is there if you want to listen directly:

```js
config.events.addEventListener('change', () => {
	console.log('The config changed');
});
```

#### .size

Get the item count.

#### .store

Get all the config as an object or replace the current config with an object:

```js
console.log(config.store);
//=> {name: 'John', age: 30}
```

```js
config.store = {
	hello: 'world'
};
```

#### .path

Get the path to the config file.

#### .lastUpdate

Type: `number`

The time in milliseconds of the last change to the store's data made through this instance. Read-only.

#### .load()

Returns a `Promise` that resolves when the store has been read from the config file.

Required in async [`mode`](#mode) before anything else. It reads and decrypts the file, applies the `defaults` and runs the [`migrations`](#migrations). All calls share one load. When the load wrote anything, migration bookkeeping included, it dispatches one `change` event once it resolves.

A failed read or decryption of the file is tried once more right away. The promise rejects when the file cannot be read or decrypted on the second try either, when it cannot be deserialized, or when a migration fails, unless [`clearInvalidConfig`](#clearinvalidconfig) clears it or [`onLoadFailure`](#onloadfailure) resets the store. Defaults that break the [`schema`](#schema) reject it in any case. The store then stays unusable, and later calls reject with the same error. A failed write of the loaded data does not reject it.

With `onLoadFailure`, a failed load resets the store to a new one and the promise resolves. Only a failed reset rejects it, and the file is then left as it was.

In sync mode, the constructor has already loaded the store, so this resolves right away.

#### .isLoaded

Type: `boolean`

Whether the store is loaded. Read-only.

Always `true` in sync mode. In async [`mode`](#mode), it turns `true` once [`.load()`](#load) has resolved, and stays `false` after a failed load.

#### .whenLoaded

Type: `Promise<Conf>`

A `Promise` that settles with the store's load. Read-only.

It resolves when [`.load()`](#load) resolves and rejects with the same error when it rejects. It does not start the load: until something calls `.load()`, it stays pending. Use it where code needs the store but another part of the app owns the `.load()` call:

```js
// Where the app starts
await config.load();

// Elsewhere
await config.whenLoaded;
console.log(config.get('unicorn'));
```

In sync mode, the constructor has already loaded the store, so it is already resolved. Inside a [migration](#migrations) or [`beforeEachMigration`](#beforeeachmigration) of the store, it resolves right away, the same as `.load()`.

#### .flush()

Returns a `Promise` that resolves when the store has finished writing.

A write that waits for [`writeTimeout`](#writetimeout) is started right away. In async [`mode`](#mode), this also waits for the write in flight and for changes made in the meantime. When the store is still loading, it waits for the load first. Nothing is written when the disk is already up to date.

The promise does not reject when a write fails. The failed write is not repeated in the same call. Check [`.hasUnwrittenChanges`](#hasunwrittenchanges) afterwards if you need to know:

```js
await config.flush();

if (config.hasUnwrittenChanges) {
	// The last write failed. Call `.flush()` again to retry.
}
```

#### .flushSync()

Write what can be written without waiting, before this returns. Use it when the process is about to end and [`.flush()`](#flush) cannot be awaited.

- In sync mode, and in async [`mode`](#mode) without [`encryption`](#encryption), it writes the latest data.
- With `encryption`, it writes the newest data that `encrypt` has finished, because it cannot wait for `encrypt`. A change that waits for [`writeTimeout`](#writetimeout) is encrypted ahead for this. A change whose encryption is still running is not written.

It never throws: a failed write is logged. Nothing is written when the disk is already up to date, or before `.load()` has finished. Check [`.hasUnwrittenChanges`](#hasunwrittenchanges) afterwards if you need to know whether everything is on disk:

```js
config.flushSync();

if (config.hasUnwrittenChanges) {
	// A change was not encrypted in time, or the write failed.
}
```

#### .writeToDisk()

Write the data without waiting for [`writeTimeout`](#writetimeout).

In sync mode, the file is written before this returns, and a failure throws. With [`onLoadFailure`](#onloadfailure) the failure is logged instead.

In async [`mode`](#mode), this only requests the write and returns at once. The write happens after the one in flight, if any. Use [`.flush()`](#flush) to wait for it. Nothing is requested when the disk is already up to date, or before `.load()` has finished.

#### .hasUnwrittenChanges

Type: `boolean`

Whether the store has changes that are not on disk yet. Read-only.

In async [`mode`](#mode), this is `true` while a write waits for [`writeTimeout`](#writetimeout), is queued or is in flight, and after a write has failed. It turns `false` only when the latest data has been written.

## FAQ

### How is this different from [`configstore`](https://github.com/yeoman/configstore)?

I'm also the author of `configstore`. While it's pretty good, I did make some mistakes early on that are hard to change at this point. This module is the result of everything I learned from making `configstore`. Mainly where the config is stored. In `configstore`, the config is stored in `~/.config` (which is mainly a Linux convention) on all systems, while `conf` stores config in the system default [user config directory](https://github.com/sindresorhus/env-paths#pathsconfig). The `~/.config` directory, it turns out, often have an incorrect permission on macOS and Windows, which has caused a lot of grief for users.

### Can I use YAML or another serialization format?

The `serialize` and `deserialize` options can be used to customize the format of the config file, as long as the representation is compatible with `utf8` encoding.

Example using YAML:

```js
import Conf from 'conf';
import yaml from 'js-yaml';

const config = new Conf({
	projectName: 'foo',
	fileExtension: 'yaml',
	serialize: yaml.dump,
	deserialize: yaml.load
});
```

### Can I use `conf` with strict Content Security Policy (CSP)?

`conf` depends on [`ajv`](https://ajv.js.org) for the `schema` option, which uses `unsafe-eval`. Even without using the `schema` option, `ajv` is still bundled and may cause CSP errors. As a workaround, you could configure your bundler to replace `ajv` with a stub:

```js
// webpack.config.js
module.exports = {
	resolve: {
		alias: {
			'ajv': false,
			'ajv-formats': false
		}
	}
};
```

### Can I use async operations in migrations?

Yes, in async [`mode`](#mode). The handlers can be async there and are awaited by `.load()`:

```js
import Conf from 'conf';

const config = new Conf({
	mode: 'async',
	migrations: {
		'0.0.1': async store => {
			store.set('migrated', await asyncFunction());
		}
	}
});

await config.load();
```

In sync mode this is not possible. As a workaround, you could use [`make-synchronous`](https://github.com/sindresorhus/make-synchronous) to convert asynchronous functions to synchronous (with caveats):

```js
import Conf from 'conf';
import makeSynchronous from 'make-synchronous';

const config = new Conf({
	migrations: {
		'0.0.1': store => {
			const syncAsyncFunction = makeSynchronous(asyncFunction);
			const result = syncAsyncFunction();
			store.set('migrated', result);
		}
	}
});
```

## Related

- [electron-store](https://github.com/sindresorhus/electron-store) - Simple data persistence for your Electron app or module
- [cache-conf](https://github.com/SamVerschueren/cache-conf) - Simple cache config handling for your app or module
