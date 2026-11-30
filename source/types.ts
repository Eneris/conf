import {type JSONSchema as TypedJSONSchema} from 'json-schema-typed';
// eslint-disable unicorn/import-index
import type {Options as AjvOptions_} from 'ajv';
import type Conf from './index.js';

export type AjvOptions = AjvOptions_;

export type Options<T extends Record<string, unknown>> = {
	/**
	Default values for the config items.

	**Note:** The values in `defaults` will overwrite the `default` key in the `schema` option.
	*/
	defaults?: Readonly<T>;

	/**
	[JSON Schema](https://json-schema.org) to validate your config data.

	This will be the [`properties`](https://json-schema.org/understanding-json-schema/reference/object.html#properties) object of the JSON schema. That is, define `schema` as an object where each key is the name of your data's property and each value is a JSON schema used to validate that property.

	**Note:** The ajv dependency may cause CSP violations. See the readme FAQ: Can I use `conf` with strict Content Security Policy (CSP)?

	@example
	```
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

	**Note:** The `default` value will be overwritten by the `defaults` option if set.

	To have `get()` return the right types, annotate the schema with `Schema<T>`:

	@example
	```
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
	*/
	schema?: Schema<T>;

	/**
	Root-level [JSON Schema keywords](https://json-schema.org/understanding-json-schema/reference) for the schema, such as `additionalProperties` or `patternProperties`. This is useful when you do not know the key names in advance.

	The `properties` keyword comes from the `schema` option. Do not put `properties` in `rootSchema`, as it will throw.

	@example
	```
	import Conf from 'conf';

	const store = new Conf({
		projectName: 'foo',
		schema: {},
		rootSchema: {
			additionalProperties: false
		}
	});
	```

	@example
	```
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
	*/
	rootSchema?: Omit<TypedJSONSchema, 'properties'>;

	/**
	[Options passed to AJV](https://ajv.js.org/options.html).

	Under the hood, the JSON Schema validator [ajv](https://ajv.js.org/json-schema.html) is used to validate your config. We use [JSON Schema draft-2020-12](https://json-schema.org/draft/2020-12/release-notes) and support all validation keywords and formats.

	**Note:** By default, `allErrors` and `useDefaults` are both set to `true`, but can be overridden.

	@example
	```
	import Conf from 'conf';

	const store = new Conf({
		projectName: 'foo',
		schema: {},
		rootSchema: {
			additionalProperties: false
		},
		ajvOptions: {
			removeAdditional: true
		}
	});
	```
	*/
	ajvOptions?: AjvOptions;

	/**
	Name of the config file (without extension).

	Useful if you need multiple config files for your app or module. For example, different config files between two major versions.

	@default 'config'
	*/
	configName?: string;

	/**
	__Required unless you specify the `cwd` option.__

	You can fetch the `name` field from package.json:

	@example
	```
	import Conf from 'conf';
	import packageJson from './package.json' with {type: 'json'};

	const config = new Conf({projectName: packageJson.name});
	```
	*/
	projectName?: string;

	/**
	__Required if you specify the `migrations` option.__

	You can fetch the `version` field from package.json.
	*/
	projectVersion?: string;

	/**
	You can use migrations to perform operations to the store whenever a **project version** is upgraded.

	The `migrations` object should consist of a key-value pair of `'version': handler`. The `version` can also be a [semver range](https://github.com/npm/node-semver#ranges).

	The store keeps its migration bookkeeping in the config file under a reserved `__internal__` key. It is not exposed through `.store`, `.get()`, `.has()` or iteration.

	Migrations do not run for a config file that does not exist yet. There is no old data to migrate, so the store starts at the current project version. A config file that exists but has no recorded version is still migrated, which covers an app that shipped before it had migrations. For setup work on a store created from scratch, use `initMigration`.

	The recorded version never moves backwards, so running an older `projectVersion` does not run those migrations again.

	Note: The version the migrations use refers to the __project version__ by default. If you want to change this behavior, specify the `projectVersion` option.

	In async `mode`, a handler can be async. `.load()` awaits each handler before it runs the next one, and nothing a handler changes is written or visible outside the handlers until every handler has finished. In sync `mode`, a returned promise is not awaited.

	@example
	```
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
	*/
	migrations?: Migrations<T>;

	/**
	The given callback function will be called before each migration step.

	The function receives the store as the first argument and a context object as the second argument with the following properties:

	- `fromVersion` - The version the migration step is being migrated from.
	- `toVersion` - The version the migration step is being migrated to.
	- `finalVersion` - The final version after all the migrations are applied.
	- `versions` - The versions that will run in this migration pass.

	This can be useful for logging purposes, preparing migration data, etc.

	In async `mode`, the callback can be async and is awaited.

	@default undefined

	@example
	```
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
	*/
	beforeEachMigration?: BeforeEachMigrationCallback<T>;

	/**
	A function that runs once for a config file created from scratch, after the defaults are applied and the `projectVersion` is recorded. It receives the store, like a migration.

	It requires the `projectVersion` option. The `migrations` and `beforeEachMigration` do not run for such a store.

	In async `mode`, `.load()` awaits it. In sync `mode`, a returned promise is not awaited.

	When it throws, its changes are rolled back and the error is rethrown. It does not run again, since the recorded version is already written. It runs again only if the config file is deleted or its first write fails.

	@default undefined

	@example
	```
	import Conf from 'conf';

	const config = new Conf({
		projectName: 'foo',
		projectVersion: …,
		initMigration: store => {
			store.set('firstRun', new Date().toISOString());
		}
	});
	```
	*/
	initMigration?: Migrations<T>[string];

	/**
	__You most likely don't need this. Please don't use it unless you really have to. By default, it will pick the optimal location by adhering to system conventions. You are very likely to get this wrong and annoy users.__

	Default: System default user [config directory](https://github.com/sindresorhus/env-paths#pathsconfig).

	Overrides `projectName`.

	By default the config is stored in the [system user's config directory](https://github.com/sindresorhus/env-paths#pathsconfig); running under another user reads a different store. Set `cwd` to share across users.

	The only use-case I can think of is having the config located in the app directory or on some external storage.
	*/
	cwd?: string;

	/**
	How the store reads and writes its file.

	- `'sync'`: The constructor reads the file and every write is synchronous.
	- `'async'`: The constructor does no file I/O. You must await `.load()` before you use the store. After that, reads and changes stay synchronous in memory, and the file is written in the background, one write at a time. Await `.flush()` to wait for the writes. The `watch` option and `.clearCache()` are not supported.

	The `encryption` option always turns on `'async'`, even when you set `mode: 'sync'`.

	@default 'sync'
	*/
	readonly mode?: 'sync' | 'async';

	/**
	Functions that encrypt the serialized config before it is written and decrypt it after it is read. Both are async.

	Setting this option turns on async `mode`.
	*/
	encryption?: {
		encrypt: (data: string) => Promise<Buffer>;
		decrypt: (data: Buffer) => Promise<string>;
	};

	/**
	Extension of the config file.

	You would usually not need this, but could be useful if you want to interact with a file with a custom file extension that can be associated with your app. These might be simple save/export/preference files that are intended to be shareable or saved outside of the app.

	@default 'json'
	*/
	fileExtension?: string;

	/**
	The config is cleared if reading the config file causes a `SyntaxError` (malformed JSON), a schema validation error when using the `schema` option, or a decryption failure when using `encryption`. This is a good behavior for unimportant data, as the config file is not intended to be hand-edited, so it usually means the config is corrupt and there's nothing the user can do about it anyway. However, if you let the user edit the config file directly, mistakes might happen and it could be more useful to throw an error when the config is invalid instead of clearing.

	@default false
	*/
	clearInvalidConfig?: boolean;

	/**
	Function to serialize the config object to a UTF-8 string when writing the config file.

	You would usually not need this, but it could be useful if you want to use a format other than JSON.

	@default value => JSON.stringify(value, null, '\t')
	*/
	readonly serialize?: Serialize<T>;

	/**
	Function to deserialize the config object from a UTF-8 string when reading the config file.

	You would usually not need this, but it could be useful if you want to use a format other than JSON.

	@default JSON.parse
	*/
	readonly deserialize?: Deserialize<T>;

	/**
	__You most likely don't need this. Please don't use it unless you really have to.__

	Suffix appended to `projectName` during config file creation to avoid name conflicts with native apps.

	You can pass an empty string to remove the suffix.

	For example, on macOS, the config file will be stored in the `~/Library/Preferences/foo-nodejs` directory, where `foo` is the `projectName`.

	@default 'nodejs'
	*/
	readonly projectSuffix?: string;

	/**
	Accessing nested properties by dot notation. For example:

	@default true

	@example
	```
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

	@example
	```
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

	*/
	readonly accessPropertiesByDotNotation?: boolean;

	/**
	Watch for any changes in the config file and call the callback for `onDidChange` or `onDidAnyChange` if set. This is useful if there are multiple processes changing the same config file.

	Not supported in async `mode`: the constructor throws.

	@default false
	*/
	readonly watch?: boolean;

	/**
	The [mode](https://en.wikipedia.org/wiki/File-system_permissions#Numeric_notation) used when creating the config file.

	The mode is modified by the [process umask](https://en.wikipedia.org/wiki/Umask). With the typical umask of `0o022`, the default results in `0o644`. Config files are also stored in a location that is typically protected already, so the default is usually fine.

	You would usually not need this, but it could be useful if you use a custom `cwd`. Setting `0o600` would make the file only readable by the owner.

	Note that setting restrictive permissions can cause problems if different users need to read the file. A common problem is a user running your tool with and without `sudo` and then not being able to access the config the second time.

	@default 0o666
	*/
	readonly configFileMode?: number;
	readonly writeTimeout?: number;
	readonly changeTimeout?: number;

};

export type Migrations<T extends Record<string, unknown>> = Record<string, (store: Conf<T>) => void | Promise<void>>;

export type BeforeEachMigrationContext = {
	fromVersion: string;
	toVersion: string;
	finalVersion: string;
	versions: string[];
};
export type BeforeEachMigrationCallback<T extends Record<string, unknown>> = (store: Conf<T>, context: BeforeEachMigrationContext) => void | Promise<void>;

export type Schema<T> = {[Property in keyof T]: ValueSchema};
export type ValueSchema = TypedJSONSchema;

export type Serialize<T> = (value: T) => string;
export type Deserialize<T> = (text: string) => T;

export type OnDidChangeCallback<T> = (newValue?: T, oldValue?: T) => void;
export type OnDidAnyChangeCallback<T> = (newValue: Readonly<T>, oldValue?: Readonly<T>) => void;

export type Unsubscribe = () => void;

export type DotNotationKeyOf<T extends Record<string, unknown>> = {
	[K in keyof Required<T>]: K extends string
		? Required<T>[K] extends Record<string, unknown>
			? K | `${K}.${DotNotationKeyOf<Required<T>[K]>}`
			: K
		: never
}[keyof T];

export type DotNotationValueOf<T extends Record<string, unknown>, K extends DotNotationKeyOf<T>> =
	K extends `${infer Head}.${infer Tail}`
		? Head extends keyof T
			? T[Head] extends Record<string, unknown>
				? Tail extends DotNotationKeyOf<T[Head]>
					// Type of objects for required properties
					? DotNotationValueOf<T[Head], Tail>
					: never
				: Required<T>[Head] extends Record<string, unknown>
					? Tail extends DotNotationKeyOf<Required<T>[Head]>
						// Type of objects for optional properties
						? DotNotationValueOf<Required<T>[Head], Tail> | undefined
						: never
					: never
			: never
		: K extends keyof T
			? T[K]
			: never;

type ImmutablePrimitives = Date | RegExp | URL | Error;

export type PartialObjectDeep<T> =
	T extends ImmutablePrimitives
		? T
		: T extends Map<infer K, infer V>
			? Map<PartialObjectDeep<K>, PartialObjectDeep<V>>
			: T extends Set<infer U>
				? Set<PartialObjectDeep<U>>
				: T extends Array<infer U>
					? Array<PartialObjectDeep<U>>
					: T extends (...args: unknown[]) => unknown
						? T
						: T extends Record<string, unknown>
							? {[K in keyof T]?: PartialObjectDeep<T[K]>}
							: T;
