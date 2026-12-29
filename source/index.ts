/* eslint-disable @typescript-eslint/no-unsafe-return -- The store holds user-defined values typed `any`, which the getters return as is */
import {isDeepStrictEqual} from 'node:util';
import process from 'node:process';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert';
import {AsyncLocalStorage} from 'node:async_hooks';
import {
	getProperty,
	hasProperty,
	setProperty,
	deleteProperty,
	stringifyPath,
} from 'dot-prop';
import envPaths from 'env-paths';
import {Ajv2020 as Ajv, type ValidateFunction as AjvValidateFunction, type ErrorObject} from 'ajv/dist/2020.js';
import ajvFormatsModule from 'ajv-formats';
import debounceFn from 'debounce-fn';
import {type JSONSchema} from 'json-schema-typed';
import {
	type OnDidChangeCallback,
	type Options,
	type Unsubscribe,
	type OnDidAnyChangeCallback,
	type DotNotationKeyOf,
	type DotNotationValueOf,
	type PartialObjectDeep,
	type Schema,
} from './types.js';
import {planMigrations} from './migrations.js';
import {Persistence, type StoredData, isDecryptionFailure} from './persistence.js';
import {type Steps, runAsync, runSync} from './steps.js';

const createPlainObject = <T = Record<string, unknown>>(): T => Object.create(null);

// Minimal wrapper: clone and assign to null-prototype object
const cloneWithNullProto = <T>(value: T): T =>
	Object.assign(createPlainObject(), structuredClone(value));

const isExist = <T = unknown>(data: T): boolean => data !== undefined;

const checkValueType = (key: string, value: unknown): void => {
	const nonJsonTypes = new Set([
		'undefined',
		'symbol',
		'function',
	]);

	const type = typeof value;

	if (nonJsonTypes.has(type)) {
		throw new TypeError(`Setting a value of type \`${type}\` for key \`${key}\` is not allowed as it's not supported by JSON`);
	}
};

function defer<P = unknown>() {
	let isResolved = false;
	const {promise, resolve, reject} = Promise.withResolvers<P>();

	promise.catch(() => {
		// A promise that nobody reads must not report an `unhandledRejection`. Its readers still get the error.
	});

	return {
		promise,
		reject,
		resolve(value: P) {
			isResolved = true;
			resolve(value);
		},
		get isResolved() {
			return isResolved;
		},
	};
}

const INTERNAL_KEY = '__internal__';
const MIGRATION_KEY = `${INTERNAL_KEY}.migrations.version`;

const formatSchemaViolation = (errors: ErrorObject[]): string => 'Config schema violation: ' + errors.map(({instancePath, message = ''}) => `\`${instancePath.slice(1)}\` ${message}`).join('; ');

// The default at `keyPath`, from own properties only: the path comes from the file data, and nested defaults inherit from `Object.prototype`
const getOwnDefaultValue = (defaultValues: unknown, keyPath: string[]): unknown => {
	const parent = keyPath.length === 1 ? defaultValues : getProperty(defaultValues, keyPath.slice(0, -1));
	const key = keyPath.at(-1)!;

	return parent !== null && typeof parent === 'object' && Object.hasOwn(parent, key) ? (parent as Record<string, unknown>)[key] : undefined;
};

// The paths that a repair of loaded data resets for the schema errors, in error order: per error the failed property, or the key it misses or must not have. An error inside an array item gives the path of that item, in the innermost array when arrays are nested.
// A path that another path already covers is left out. `undefined` when an error is not tied to one property: at the root or in the internal data.
const getSchemaResetPaths = (errors: ErrorObject[], data: unknown, defaultValues: unknown): string[][] | undefined => {
	const paths: string[][] = [];

	for (const {instancePath, params, propertyName} of errors) {
		const {
			additionalProperty,
			unevaluatedProperty,
			missingProperty,
			propertyName: rejectedPropertyName,
		} = params as Partial<Record<'additionalProperty' | 'unevaluatedProperty' | 'missingProperty' | 'propertyName', string>>;
		// `instancePath` is a JSON Pointer
		const segments = instancePath.split('/').slice(1).map(segment => segment.replaceAll('~1', '/').replaceAll('~0', '~'));
		// A key that `propertyNames` rejects is reported at its object: the error of the subschema names it in `propertyName`, the `propertyNames` error in its params
		const extraKey = additionalProperty ?? unevaluatedProperty ?? propertyName ?? rejectedPropertyName;

		if (extraKey !== undefined) {
			segments.push(extraKey);
		} else if (missingProperty !== undefined && isExist(getOwnDefaultValue(defaultValues, [...segments, missingProperty]))) {
			// Without a default for the missing key, the object that misses it is reset
			segments.push(missingProperty);
		}

		// The last segment is left out: an error on an array itself resets that array like any property
		const arrayIndex = segments.slice(0, -1).findLastIndex((_segment, index) => Array.isArray(getProperty(data, segments.slice(0, index + 1))));
		const keyPath = arrayIndex === -1 ? segments : segments.slice(0, arrayIndex + 2);

		if (keyPath.length === 0 || keyPath[0] === INTERNAL_KEY) {
			return undefined;
		}

		paths.push(keyPath);
	}

	// Whether `ancestor` is `keyPath` itself or one of its parents
	const isWithin = (keyPath: string[], ancestor: string[]): boolean => ancestor.length <= keyPath.length && ancestor.every((segment, index) => segment === keyPath[index]);

	// Of identical paths the first is kept
	return paths.filter((keyPath, index) => paths.every((other, otherIndex) => otherIndex === index || !isWithin(keyPath, other) || (other.length === keyPath.length && otherIndex > index)));
};

// Holds the store whose async `load()` the current code runs in, migration hooks and callbacks included.
// Until that load finishes, only this code can change the staged data.
const loadScope = new AsyncLocalStorage<unknown>();

export default class Conf<T extends Record<string, any> = Record<string, unknown>> implements Iterable<[keyof T, T[keyof T]]> {
	/**
	Get the path to the config file.
	*/
	readonly path: string;
	/**
	Dispatches a `change` event whenever the config changes. `onDidChange()` and `onDidAnyChange()` listen on it, and you can also listen to it directly.
	*/
	readonly events: EventTarget;
	#validator?: AjvValidateFunction;
	readonly #options: Readonly<Partial<Options<T>>>;
	readonly #defaultValues: Partial<T> = createPlainObject();
	#isInMigration = false;
	#watchController?: AbortController;
	#watchFile?: boolean;
	#debouncedChangeHandler?: () => void;

	#cache?: T;
	#internalBackup?: Record<string, unknown>;
	// Whether the last read found no config file. Such a store has no old data for the migrations.
	#isNewStore = false;
	readonly #persistence: Persistence<T>;
	#atomicChangeLock?: PromiseWithResolvers<void>;
	#lastUpdate = Date.now();

	// Settles with the first `load()`. Exposed as `whenLoaded`.
	readonly #loaded = defer<Conf<T>>();
	#loadPromise?: Promise<void>;
	// A callback that outlives the load stays in `loadScope`, so the scope alone does not tell whether the load still runs.
	#isLoading = false;
	// Sync mode with `onLoadFailure`: the constructor holds back the writes of its load until the store is loaded or reset
	#isHoldingWrites = false;
	// The schema violation that the last load or read repaired, until it is handed to `onSchemaViolation`
	#schemaViolation?: {error: Error; resetKeys: string[] | undefined};

	constructor(partialOptions: Readonly<Partial<Options<T>>> = {}) {
		const options = this.#prepareOptions(partialOptions);
		this.#options = options;
		this.#setupValidator(options);
		this.#applyDefaultValues(options);
		this.events = new EventTarget();
		this.#persistence = new Persistence(options, () => this.#cache ?? createPlainObject<T>());
		this.path = this.#persistence.path;

		// In async mode the constructor does no file I/O: `load()` reads the store.
		if (options.mode === 'async') {
			return;
		}

		this.#loaded.resolve(this);
		this.#checkDefaults();

		if (options.onLoadFailure) {
			this.#initializeOrResetSync(options);
		} else {
			// Sync mode does not await what a migration returns
			runSync(this.#initializeStore(options));
			this.#reportSchemaViolation();
		}

		if (options.watch) {
			this._watch();
		}
	}

	get currentAtomicChangeLock(): PromiseWithResolvers<void> | undefined {
		return this.#atomicChangeLock;
	}

	/**
	Whether the data has changes that are not on disk yet.

	In async mode this covers a write that waits for `writeTimeout`, is queued, is in flight, or has failed. It turns `false` only when the latest data has been written.
	*/
	get hasUnwrittenChanges(): boolean {
		return this.#persistence.hasUnwrittenChanges;
	}

	/**
	Whether the store is loaded. Always `true` in sync mode. In async mode, `true` once `load()` has resolved.
	*/
	get isLoaded(): boolean {
		return this.#loaded.isResolved;
	}

	/**
	Settles with the store's load: resolves when `load()` resolves, rejects with the same error when it rejects.
	It does not start the load. Until something calls `load()`, it stays pending. In sync mode it is already resolved.
	*/
	get whenLoaded(): Promise<Conf<T>> {
		return this.#isInOwnLoad ? Promise.resolve(this) : this.#loaded.promise;
	}

	/**
	Load the store from disk. Required in async mode before anything else: reading, watching or changing the store throws until the returned promise resolves, except in the store's own migrations.

	When the load wrote anything, migration bookkeeping included, it dispatches one `change` event once it resolves.

	All calls share one load. The promise rejects when the file cannot be read, decrypted or deserialized, or a migration fails. The store then stays unusable, unless `onLoadFailure` is set, which resets the store and lets the load resolve. Defaults that break the schema reject the load in any case.

	In sync mode the constructor has already loaded the store, so this resolves right away.
	*/
	async load(): Promise<void> {
		// The store's own `load()` (a migration or hook) works on the staged data already. Awaiting the load from there would never settle.
		if (this.#loaded.isResolved || this.#isInOwnLoad) {
			return;
		}

		this.#loadPromise ??= loadScope.run(this, async () => this.#load());
		await this.#loadPromise;
	}

	/**
	Wait until the data is on disk.

	A write that waits for `writeTimeout` is started right away. In async mode this also waits for the write in flight and for changes made in the meantime, and for a `load()` that is still running. Nothing is written when the disk is already up to date.

	The promise does not reject when a write fails. The failure is logged, and `hasUnwrittenChanges` stays `true` so that a later call can try again.
	*/
	async flush(): Promise<void> {
		if (!this.#loaded.isResolved) {
			if (this.#isInOwnLoad) {
				throw new Error('`flush()` cannot be used inside the store\'s own `load()`. The changes of a migration are written when the load finishes.');
			}

			try {
				await this.#loadPromise;
			} catch {
				// The caller of `load()` gets the error. What the failed load kept is written below, but a failed reset of `onLoadFailure` keeps the old file.
				if (this.#options.onLoadFailure) {
					return;
				}
			}
		}

		// A sync load with `onLoadFailure` holds its changes back and writes them when it finishes
		if (this.#isHoldingWrites) {
			return;
		}

		await this.#persistence.flush();
	}

	/**
	Write what can be written without waiting, before this returns. For when the process is about to end and `flush()` cannot be awaited.

	In sync mode, and in async mode without `encryption`, the latest data is written. With `encryption`, the newest data that `encrypt` has finished is written: a change that waits for `writeTimeout` is encrypted ahead, but one whose encryption is still running stays unwritten, and `hasUnwrittenChanges` stays `true`.

	Never throws. A failed write is logged, and `hasUnwrittenChanges` stays `true`. Nothing is written when the disk is already up to date, or before a load has finished.
	*/
	flushSync(): void {
		// As in `writeToDisk()`: before a load has finished there is nothing to write
		if (this.#loaded.isResolved && !this.#isHoldingWrites) {
			this.#persistence.flushSync();
		}
	}

	clearCache(): void {
		if (this.#options.mode === 'async') {
			throw new Error('`clearCache()` is not supported in async mode.');
		}

		// A change that is not on disk yet, because it waits for `writeTimeout` or its write failed, must not be dropped by a re-read
		if (this.#persistence.hasUnwrittenChanges) {
			return;
		}

		this._read();
		this.#reportSchemaViolation();
	}

	/**
	Get an item.

	@param key - The key of the item to get.
	@param defaultValue - The default value if the item does not exist.

	Tip: To get all items, see `.store`.
	*/
	get<Key extends keyof T>(key: Key): T[Key];
	get<Key extends keyof T>(key: Key, defaultValue: Required<T>[Key]): Required<T>[Key];
	get<Key extends DotNotationKeyOf<T>>(key: Key): DotNotationValueOf<T, Key>;
	get<Key extends DotNotationKeyOf<T>>(key: Key, defaultValue: NonNullable<DotNotationValueOf<T, Key>>): NonNullable<DotNotationValueOf<T, Key>>;
	// This overload is used for dot-notation access.
	// We exclude `keyof T` and `DotNotationKeyOf<T>` as an incorrect type for the default value should not fall through to this overload.
	get<Key extends string, Value = unknown>(key: Exclude<Key, DotNotationKeyOf<T>>, defaultValue?: Value): Value;
	get(key: string, defaultValue?: unknown): unknown {
		if (typeof key !== 'string') {
			throw new TypeError(`Expected \`key\` to be of type \`string\`, got ${typeof key}`);
		}

		if (this.#options.accessPropertiesByDotNotation) {
			return this._get(key, defaultValue);
		}

		const {store} = this;
		return Object.hasOwn(store, key) ? store[key] : defaultValue;
	}

	/**
	Set an item or multiple items at once.

	@param key - You can use [dot-notation](https://github.com/sindresorhus/dot-prop) in a key to access nested properties. Or a hashmap of items to set at once.
	@param value - Must be JSON serializable. Trying to set the type `undefined`, `function`, or `symbol` will result in a `TypeError`.
	*/
	set<Key extends keyof T>(key: Key, value?: T[Key]): void;
	set<Key extends DotNotationKeyOf<T>>(key: Key, Value?: DotNotationValueOf<T, Key>): void;
	// Fallback for dynamic dot-notation paths that can't be statically typed
	set(key: string, value: unknown): void;
	set(object: PartialObjectDeep<T>): void;
	set<Key extends keyof T>(key: PartialObjectDeep<T> | string, value?: unknown): void {
		if (typeof key !== 'string' && typeof key !== 'object') {
			throw new TypeError(`Expected \`key\` to be of type \`string\` or \`object\`, got ${typeof key}`);
		}

		if (typeof key !== 'object' && value === undefined) {
			throw new TypeError('Use `delete()` to clear values');
		}

		if (this._containsReservedKey(key)) {
			throw new TypeError(`Please don't use the ${INTERNAL_KEY} key, as it's used to manage this module internal operations.`);
		}

		const {store} = this;

		const set = (itemKey: string, itemValue?: T[Key] | T | unknown): void => {
			checkValueType(itemKey, itemValue);
			if (this.#options.accessPropertiesByDotNotation) {
				setProperty(store, itemKey, itemValue);
			} else {
				if (['__proto__', 'constructor', 'prototype'].includes(itemKey)) {
					return;
				}

				store[itemKey as Key] = itemValue as T[Key];
			}
		};

		if (typeof key === 'object') {
			const object = key;
			for (const [entryKey, entryValue] of Object.entries(object)) {
				set(entryKey, entryValue);
			}
		} else {
			set(key, value);
		}

		this.store = store;
	}

	/**
	Check if an item exists.

	@param key - The key of the item to check.
	*/
	has<Key extends keyof T>(key: Key): boolean;
	has<Key extends DotNotationKeyOf<T>>(key: Key): boolean;
	has(key: string): boolean {
		return this.#options.accessPropertiesByDotNotation ? hasProperty(this.store, key) : Object.hasOwn(this.store, key);
	}

	/**
	Append an item to an array.

	If the key doesn't exist, it will be created as an array.
	If the key exists and is not an array, a `TypeError` will be thrown.

	The `value` must be JSON serializable. Trying to set the type like `undefined`, `function`, or `symbol` will result in a `TypeError`.

	@param key - The key of the array to append to. You can use [dot-notation](https://github.com/sindresorhus/dot-prop) to access nested properties.
	@param value - The item to append. Must be JSON serializable.

	@example
	```
	config.set('items', [{name: 'foo'}]);
	config.appendToArray('items', {name: 'bar'});
	console.log(config.get('items'));
	//=> [{name: 'foo'}, {name: 'bar'}]

	// Creates array if key doesn't exist
	config.appendToArray('newItems', 'first');
	console.log(config.get('newItems'));
	//=> ['first']
	```
	*/
	appendToArray<Key extends keyof T>(key: Key, value: T[Key] extends ReadonlyArray<infer U> ? U : unknown): void;
	appendToArray<Key extends DotNotationKeyOf<T>>(key: Key, value: DotNotationValueOf<T, Key> extends ReadonlyArray<infer U> ? U : unknown): void;
	appendToArray(key: string, value: unknown): void {
		checkValueType(key, value);
		const array = this.#options.accessPropertiesByDotNotation
			? this._get(key, [])
			: (Object.hasOwn(this.store, key) ? this.store[key] as unknown : []);

		if (!Array.isArray(array)) {
			throw new TypeError(`The key \`${key}\` is already set to a non-array value`);
		}

		this.set(key, [...(array as unknown[]), value]);
	}

	/**
	Calls supplied mutation on the item and replaces it with its result.

	@param key - The key of the item to mutate.
	@param mutation - Function which returns new derived value
	@returns new value
	*/
	mutate<Key extends keyof T>(key: Key, mutation: (value: T[Key]) => T[Key]): void;
	mutate<Key extends DotNotationKeyOf<T>>(key: Key, mutation: (value: DotNotationValueOf<T, Key>) => DotNotationValueOf<T, Key>): void;
	mutate(key: string, mutation: (value: any) => any): void {
		if (typeof mutation !== 'function') {
			throw new TypeError(`Expected type of mutation to be of type \`function\`, is ${typeof mutation}`);
		}

		this.set(key, mutation.call(this, this.get(key)));
	}

	/**
	Merge an object into the item at `key`
	@throws {TypeError} when the current value at `key` or the `value` to merge is not an object.
	@param key - You can use [dot-notation](https://github.com/sindresorhus/dot-prop) in a key to access nested properties.
	@param value - Must be JSON serializable. Trying to set the type `undefined`, `function`, or `symbol` will result in a `TypeError`.
	*/
	merge<Key extends keyof T>(key: Key, value?: T[Key]): void;
	merge<Key extends DotNotationKeyOf<T>>(key: Key, Value?: DotNotationValueOf<T, Key>): void;
	// Fallback for dynamic dot-notation paths that can't be statically typed
	merge(key: string, value: unknown): void;
	merge<Key extends keyof T>(key: string, value?: unknown): void {
		const current = this.get(key) ?? {};

		if (current === null || typeof current !== 'object' || Array.isArray(current)) {
			throw new TypeError(`Cannot merge into non-object value at key \`${key}\``);
		}

		if (value === null || typeof value !== 'object' || Array.isArray(value)) {
			throw new TypeError(`Cannot merge non-object value into key \`${key}\``);
		}

		this.set(key, cloneWithNullProto({...current, ...value}));
	}

	/**
	Reset items to their default values, as defined by the `defaults` or `schema` option.

	@see `clear()` to reset all items.

	@param keys - The keys of the items to reset.
	*/
	reset<Key extends keyof T>(...keys: Key[]): void;
	reset<Key extends DotNotationKeyOf<T>>(...keys: Key[]): void;
	reset(...keys: string[]): void {
		for (const key of keys) {
			// The defaults are stored as a flat object, so a dot-notation key has to be resolved to reach a nested default.
			const defaultValue = this.#options.accessPropertiesByDotNotation
				? getProperty(this.#defaultValues, key)
				: this.#defaultValues[key as keyof T];

			if (isExist(defaultValue)) {
				this.set(key, defaultValue);
			}
		}
	}

	/**
	Delete an item.

	@param key - The key of the item to delete.
	*/
	delete<Key extends keyof T>(key: Key): void;
	delete<Key extends DotNotationKeyOf<T>>(key: Key): void;
	delete(key: string): void {
		if (this._isReservedKeyPath(key)) {
			throw new Error(`The key \`${key}\` is reserved and cannot be deleted`);
		}

		const {store} = this;
		if (this.#options.accessPropertiesByDotNotation) {
			deleteProperty(store, key);
		} else {
			// eslint-disable-next-line @typescript-eslint/no-dynamic-delete
			delete store[key];
		}

		this.store = store;
	}

	/**
	Delete all items.

	This resets known items to their default values, if defined by the `defaults` or `schema` option.
	*/
	clear(): void {
		const newStore = createPlainObject<T>();

		for (const [key, value] of Object.entries(this.#defaultValues)) {
			if (isExist(value)) {
				// No need to validate - defaults are already validated in #applyDefaultValues
				if (this.#options.accessPropertiesByDotNotation) {
					setProperty(newStore as Record<string, any>, key, value);
				} else {
					(newStore as Record<string, unknown>)[key] = value;
				}
			}
		}

		this.store = newStore;
	}

	/**
	Watches the given `key`, calling `callback` on any changes.

	@param key - The key to watch.
	@param callback - A callback function that is called on any changes. When a `key` is first set `oldValue` will be `undefined`, and when a key is deleted `newValue` will be `undefined`.
	@returns A function, that when called, will unsubscribe.

	@example
	```
	const unsubscribe = config.onDidChange(key, callback);

	unsubscribe();
	```
	*/
	onDidChange<Key extends keyof T>(key: Key, callback: OnDidChangeCallback<T[Key]>): Unsubscribe;
	onDidChange<Key extends DotNotationKeyOf<T>>(key: Key, callback: OnDidChangeCallback<DotNotationValueOf<T, Key>>): Unsubscribe;
	onDidChange<Key extends string>(key: Key, callback: OnDidChangeCallback<any>): Unsubscribe {
		if (typeof key !== 'string') {
			throw new TypeError(`Expected \`key\` to be of type \`string\`, got ${typeof key}`);
		}

		if (typeof callback !== 'function') {
			throw new TypeError(`Expected \`callback\` to be of type \`function\`, got ${typeof callback}`);
		}

		return this._handleValueChange(() => this.get(key), callback);
	}

	/**
	Watches the whole config object, calling `callback` on any changes.

	`oldValue` and `newValue` will be the config object before and after the change, respectively. You must compare `oldValue` to `newValue` to find out what changed.

	@param callback - A callback function that is called on any changes.
	@returns A function, that when called, will unsubscribe.

	@example
	```
	const unsubscribe = config.onDidAnyChange(callback);

	unsubscribe();
	```
	*/
	onDidAnyChange(callback: OnDidAnyChangeCallback<T>): Unsubscribe {
		if (typeof callback !== 'function') {
			throw new TypeError(`Expected \`callback\` to be of type \`function\`, got ${typeof callback}`);
		}

		return this._handleStoreChange(callback);
	}

	/**
	Get the item count.
	*/
	get size(): number {
		return Object.keys(this.store).length;
	}

	/**
	Get all the config as an object or replace the current config with an object.

	@example
	```
	console.log(config.store);
	//=> {name: 'John', age: 30}
	```

	@example
	```
	config.store = {
		hello: 'world'
	};
	```
	*/
	get store(): T {
		this.#assertLoaded();

		if (!this.#cache) {
			this._read();
		}

		const store = cloneWithNullProto(this.#cache!);

		// The keys this module keeps for its own bookkeeping stay in the cache and the file, but never reach the public API.
		for (const key of Object.keys(store)) {
			if (this._isReservedKeyPath(key)) {
				// eslint-disable-next-line @typescript-eslint/no-dynamic-delete
				delete (store as Record<string, unknown>)[key];
			}
		}

		return store;
	}

	set store(value: T) {
		this.#assertLoaded();

		// Preserve existing internal data if it exists and the new value doesn't contain it
		if (hasProperty(value, INTERNAL_KEY)) {
			this.#internalBackup = getProperty(value, INTERNAL_KEY);
		} else if (this.#internalBackup) {
			try {
				// Copy first. The caller's object must not be changed, and it may be the object the `store` getter handed out, which must never contain the internal key.
				value = Object.assign(createPlainObject(), value);
				// Read directly from file to avoid recursion during migration
				setProperty(value, INTERNAL_KEY, this.#internalBackup);
			} catch {
				// Silently ignore errors when trying to preserve internal data
				// This could happen if the file doesn't exist yet or is corrupted
				// In these cases, we just proceed without preserving internal data
			}
		}

		// Validate before updating cache to ensure cache is never left in invalid state
		if (!this.#isInMigration) {
			this._validate(value);
		}

		this._write(value);

		// What an async `load()` stages is announced when the load finishes
		if (this.#loaded.isResolved) {
			this.triggerChangeEvent();
		}
	}

	* [Symbol.iterator](): IterableIterator<[keyof T, T[keyof T]]> {
		for (const [key, value] of Object.entries(this.store)) {
			yield [key, value];
		}
	}

	async setAtomicChangeLock(shouldWaitForPrevious = true): Promise<PromiseWithResolvers<void>> {
		if (!this.#atomicChangeLock) {
			const value = Promise.withResolvers<void>();

			value.promise.finally(() => {
				this.#atomicChangeLock = undefined;
				this.triggerChangeEvent();
			});

			this.#atomicChangeLock = value;

			return this.#atomicChangeLock;
		}

		if (!shouldWaitForPrevious) {
			return this.#atomicChangeLock;
		}

		await this.#atomicChangeLock.promise;

		return this.setAtomicChangeLock();
	}

	async runAtomicChange(handler: () => void | Promise<void>): Promise<void> {
		const lock = await this.setAtomicChangeLock();

		try {
			await handler.call(this);
		} finally {
			lock.resolve();
		}
	}

	/**
	Close the file watcher if one exists. This is useful in tests to prevent the process from hanging.
	*/
	public _closeWatcher(): void {
		this.#watchController?.abort();
		this.#watchController = undefined;

		if (this.#watchFile) {
			fs.unwatchFile(this.path);
			this.#watchFile = false;
		}

		this.#debouncedChangeHandler = undefined;
	}

	triggerChangeEvent(): void {
		if (!this.#atomicChangeLock) {
			this.events.dispatchEvent(new Event('change'));
		}
	}

	/**
	Write the data to disk without waiting for `writeTimeout`.

	In sync mode the file is written before this returns, and a failure is thrown, or logged with `onLoadFailure`. In async mode this only requests the write, behind any write in flight, and returns at once: await `flush()` to know when the data is on disk. Nothing is requested when the disk is already up to date.
	*/
	writeToDisk(): void {
		// Before a load has finished there is nothing to write: what it stages is written when it finishes. This covers an async `load()` and a sync load with `onLoadFailure`, which holds its changes back.
		if (this.#loaded.isResolved && !this.#isHoldingWrites) {
			this.#persistence.writeNow();
		}
	}

	private _handleStoreChange(callback: OnDidAnyChangeCallback<T>): Unsubscribe {
		let currentValue = this.store;

		const onChange = (): void => {
			const oldValue = currentValue;
			const newValue = this.store;

			if (isDeepStrictEqual(newValue, oldValue)) {
				return;
			}

			currentValue = newValue;
			callback.call(this, newValue, oldValue);
		};

		this.events.addEventListener('change', onChange);

		return () => {
			this.events.removeEventListener('change', onChange);
		};
	}

	private _handleValueChange<Value>(
		getter: () => Value | undefined,
		callback: OnDidChangeCallback<Value>,
	): Unsubscribe {
		let currentValue = getter();

		const onChange = (): void => {
			const oldValue = currentValue;
			const newValue = getter();

			if (isDeepStrictEqual(newValue, oldValue)) {
				return;
			}

			currentValue = newValue;
			callback.call(this, newValue, oldValue);
		};

		this.events.addEventListener('change', onChange);

		return () => {
			this.events.removeEventListener('change', onChange);
		};
	}

	private _validate(data: T | unknown): void {
		if (!this.#validator) {
			return;
		}

		const isValid = this.#validator(data);
		if (isValid || !this.#validator.errors) {
			return;
		}

		throw new Error(formatSchemaViolation(this.#validator.errors));
	}

	private _ensureDirectory(): void {
		// Ensure the directory exists as it could have been deleted in the meantime.
		fs.mkdirSync(path.dirname(this.path), {recursive: true});
	}

	private _read(): void {
		// Only data that versioned migrations still have to fix is not validated
		runSync(this.#readStore(!(this.#isInMigration && this.#options.migrations)));
	}

	private _setCacheFromFile(data: T, shouldValidate: boolean): void {
		const repaired = shouldValidate ? this.#repairSchemaViolation(data) : undefined;

		this.#cache = Object.assign(createPlainObject(), repaired ?? data);
		// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
		this.#internalBackup = this.#cache[INTERNAL_KEY] ?? undefined;

		// The repaired data replaces the file like any change
		if (repaired) {
			this._write(this.#cache);
		}
	}

	// The `clearInvalidConfig` option: a JSON parsing error or a failed decryption means an empty store. A schema violation is repaired instead.
	private _shouldClearInvalidConfig(error: unknown): boolean {
		const errorInstance = error as Partial<Error>;

		return Boolean(this.#options.clearInvalidConfig)
			&& (errorInstance.name === 'SyntaxError' || isDecryptionFailure(error));
	}

	private _write(value: T): void {
		// Write change to memory right away
		// Deep clone with regular prototype, convert to null-prototype only when returning via getter
		this.#cache = structuredClone(value);

		this.#lastUpdate = Date.now();
		this.#persistence.markChanged();

		// What a load stages stays in memory until the load finishes: always in async mode, with `onLoadFailure` in sync mode
		if (this.#loaded.isResolved && !this.#isHoldingWrites) {
			this.#persistence.scheduleWrite();
		}
	}

	private _watch(): void {
		this._ensureDirectory();

		// On Linux `fs.watchFile` reports a missing file at once, so the file is created first. It gets the data in memory, which stays as it is.
		if (!fs.existsSync(this.path)) {
			this.#persistence.writeNow();
		}

		// Use fs.promises.watch on Windows and macOS, fs.watchFile on Linux for better reliability
		if (process.platform === 'win32' || process.platform === 'darwin') {
			this.#debouncedChangeHandler ??= debounceFn(() => {
				this.clearCache();
				this.triggerChangeEvent();
			}, {wait: 100});

			// Watch the directory instead of the file to handle atomic writes (rename events)
			const directory = path.dirname(this.path);
			const basename = path.basename(this.path);

			this.#watchController = new AbortController();
			void this.#consumeDirectoryChanges(fs.promises.watch(directory, {persistent: false, encoding: 'utf8', signal: this.#watchController.signal}), basename);
		} else {
			// Fs.watchFile is used on Linux for better cross-platform reliability
			this.#debouncedChangeHandler ??= debounceFn(() => {
				this.clearCache();
				this.triggerChangeEvent();
			}, {wait: 1000});

			fs.watchFile(this.path, {persistent: false}, (_current, _previous) => {
				if (typeof this.#debouncedChangeHandler === 'function') {
					this.#debouncedChangeHandler();
				}
			});
			this.#watchFile = true;
		}
	}

	async #consumeDirectoryChanges(changes: AsyncIterable<fs.promises.FileChangeInfo<string>>, basename: string): Promise<void> {
		try {
			for await (const {filename} of changes) {
				if ([null, '', basename].includes(filename)) {
					this.#debouncedChangeHandler?.();
				}
			}
		} catch {
			// The iterator ends with an `AbortError` on `_closeWatcher()`, or with an OS error when the watcher fails; either way watching is over.
		}
	}

	// Runs one migration step, a versioned migration with its `beforeEachMigration` hook or the `initMigration`.
	// When the step throws, or rejects in async mode, the store goes back to `storeBackup` and the error is rethrown.
	private * _runMigrationStep(storeBackup: T, step: (this: Conf<T>) => Generator<unknown, void, undefined>): Generator<unknown, void, undefined> {
		try {
			yield * step.call(this);
		} catch (error: unknown) {
			// Restore backup (validation is skipped during migration)
			this.store = storeBackup;

			const errorMessage = error instanceof Error ? error.message : String(error);
			throw new Error(`Something went wrong during the migration! Changes applied to the store until this failed migration will be restored. ${errorMessage}`, {cause: error});
		}
	}

	private _containsReservedKey(key: string | PartialObjectDeep<T>): boolean {
		if (typeof key === 'string') {
			return this._isReservedKeyPath(key);
		}

		return key === null || typeof key !== 'object' ? false : this._objectContainsReservedKey(key);
	}

	private _objectContainsReservedKey(value: unknown): boolean {
		if (value === null || typeof value !== 'object') {
			return false;
		}

		for (const [candidateKey, candidateValue] of Object.entries(value)) {
			if (this._isReservedKeyPath(candidateKey) || this._objectContainsReservedKey(candidateValue)) {
				return true;
			}
		}

		return false;
	}

	private _isReservedKeyPath(candidate: string): boolean {
		return candidate === INTERNAL_KEY || candidate.startsWith(`${INTERNAL_KEY}.`);
	}

	private _get<Key extends keyof T>(key: Key): T[Key] | undefined;
	private _get<Key extends keyof T, Default = unknown>(key: Key, defaultValue: Default): T[Key] | Default;
	private _get<Key extends keyof T, Default = unknown>(key: Key | string, defaultValue?: Default): T[Key] | Default | undefined {
		return getProperty(this.store, key as string, defaultValue as T[Key]);
	}

	private _set(key: string, value: unknown): void {
		const {store} = this;
		setProperty(store, key, value);

		this.store = store;
	}

	/**
	Timestamp in milliseconds of the last change to this instance's data.

	It is set when the store is created and on every change made through this instance, before the change is written to disk.
	*/
	get lastUpdate() {
		return this.#lastUpdate;
	}

	#prepareOptions(partialOptions: Readonly<Partial<Options<T>>>): Partial<Options<T>> {
		const options: Partial<Options<T>> = {
			configName: 'config',
			fileExtension: 'json',
			projectSuffix: 'nodejs',
			clearInvalidConfig: false,
			accessPropertiesByDotNotation: true,
			configFileMode: 0o666,
			writeTimeout: 0,
			...partialOptions,
			// The encryption hooks are async, so a store with encryption is always async
			mode: partialOptions.encryption ? 'async' : (partialOptions.mode ?? 'sync'),
			schemaRepairPasses: partialOptions.schemaRepairPasses ?? 3,
		};

		if (!Number.isSafeInteger(options.schemaRepairPasses) || options.schemaRepairPasses! < 1) {
			throw new TypeError('The `schemaRepairPasses` option must be a positive integer.');
		}

		if (options.mode === 'async' && options.watch) {
			throw new Error('The `watch` option is not supported in async mode.');
		}

		if (options.cwd === undefined || options.cwd === '') {
			if (options.projectName === undefined || options.projectName === '') {
				throw new Error('Please specify the `projectName` option.');
			}

			options.cwd = envPaths(options.projectName, {suffix: options.projectSuffix}).config;
		}

		if (typeof options.fileExtension === 'string') {
			options.fileExtension = options.fileExtension.replace(/^\.+/v, '');
		}

		return options;
	}

	#setupValidator(options: Partial<Options<T>>): void {
		if (!(options.schema ?? options.ajvOptions ?? options.rootSchema)) {
			return;
		}

		if (options.schema && typeof options.schema !== 'object') {
			throw new TypeError('The `schema` option must be an object.');
		}

		// The `properties` keyword belongs to the `schema` option. The type already excludes it from `rootSchema`, but JavaScript callers can still pass it, and it would be dropped without a word.
		if (options.rootSchema && 'properties' in options.rootSchema) {
			throw new TypeError('The `rootSchema` option must not contain a `properties` key. Use the `schema` option for properties.');
		}

		// Workaround for https://github.com/ajv-validator/ajv/issues/2047
		const ajvFormats = ajvFormatsModule.default;

		const ajv = new Ajv({
			allErrors: true,
			useDefaults: true,
			...options.ajvOptions,
		});
		ajvFormats(ajv);

		const schema: JSONSchema = {
			...options.rootSchema,
			type: 'object',
			properties: options.schema,
		};

		this.#validator = ajv.compile(schema);
		this.#captureSchemaDefaults(options.schema);
	}

	#captureSchemaDefaults(schemaConfig: Schema<T> | undefined): void {
		const schemaEntries = Object.entries(schemaConfig ?? {}) as Array<[keyof T, JSONSchema | undefined]>;
		for (const [key, schemaDefinition] of schemaEntries) {
			if (schemaDefinition === null || typeof schemaDefinition !== 'object' || !Object.hasOwn(schemaDefinition, 'default')) {
				continue;
			}

			const {default: defaultValue} = schemaDefinition as {default: unknown};
			if (defaultValue === undefined) {
				continue;
			}

			this.#defaultValues[key] = defaultValue as T[keyof T];
		}
	}

	#applyDefaultValues(options: Partial<Options<T>>): void {
		if (!options.defaults) {
			return;
		}

		// Validate defaults by attempting to structuredClone them
		// This will throw if they contain invalid types like functions
		try {
			structuredClone(options.defaults);
		} catch (error) {
			throw new TypeError(`Invalid defaults: ${(error as Error).message}`, {cause: error});
		}

		Object.assign(this.#defaultValues, options.defaults);
	}

	// Reads the config file into the cache. A generator, so that sync and async mode share one implementation: only async mode waits for the read.
	* #readStore(shouldValidate: boolean): Steps {
		this.#internalBackup = undefined;

		try {
			const stored = (yield this.#persistence.read()) as StoredData<T>;

			if (stored !== undefined) {
				this._setCacheFromFile(stored.data, shouldValidate);
				this.#isNewStore = false;
				return;
			}

			this.#isNewStore = true;
		} catch (error: unknown) {
			if (!this._shouldClearInvalidConfig(error)) {
				throw error;
			}
		}

		this.#cache = createPlainObject();
	}

	// Defaults that break the schema fail the load, even when the file overrides them. Keys they leave out are not checked, so a missing required key and an error of the root object, other than a key it must not have, do not count.
	// Runs before the file is read and repaired, so that the load fails with the violation of the defaults whatever the file holds
	#checkDefaults(): void {
		// A copy is validated, as `useDefaults` fills in the validated object
		if (!this.#validator || Object.keys(this.#defaultValues).length === 0 || this.#validator(structuredClone(this.#defaultValues))) {
			return;
		}

		const fatalErrors = this.#validator.errors!.filter(({keyword, instancePath, params, propertyName}) => keyword !== 'required' && keyword !== 'dependentRequired'
			&& (instancePath !== '' || 'additionalProperty' in params || 'unevaluatedProperty' in params || propertyName !== undefined || 'propertyName' in params));
		if (fatalErrors.length > 0) {
			throw new Error(formatSchemaViolation(fatalErrors));
		}
	}

	// A generator for the sake of `#runMigrations()`.
	* #initializeStore(options: Partial<Options<T>>): Generator<unknown, void, undefined> {
		if (options.migrations ?? options.initMigration) {
			yield * this.#runMigrations(options);
			const repaired = this.#repairSchemaViolation(this.store);
			if (repaired) {
				this.store = repaired;
			}

			return;
		}

		const fileStore = this.store;
		let storeWithDefaults = Object.assign(createPlainObject(), this.#defaultValues, fileStore);
		storeWithDefaults = this.#repairSchemaViolation(storeWithDefaults) ?? storeWithDefaults;
		try {
			assert.deepStrictEqual(fileStore, storeWithDefaults);
		} catch {
			this.store = storeWithDefaults;
		}
	}

	// Runs the pending migrations. A generator, so that sync and async mode share one implementation.
	// It yields what each `beforeEachMigration` hook and each migration returns. Sync mode ignores the yielded values.
	// Async mode awaits each one and throws a rejection back in at the `yield`, where the `catch` in `_runMigrationStep()` handles it like a synchronous throw.
	* #runMigrations(options: Partial<Options<T>>): Generator<unknown, void, undefined> {
		const {
			migrations,
			initMigration,
			projectVersion,
			beforeEachMigration,
		} = options;
		if (projectVersion === undefined || projectVersion === '') {
			throw new Error('Please specify the `projectVersion` option.');
		}

		this.#isInMigration = true;
		try {
			const fileStore = this.store;
			const storeWithDefaults = Object.assign(createPlainObject(), this.#defaultValues, fileStore);
			try {
				assert.deepStrictEqual(fileStore, storeWithDefaults);
			} catch {
				// Through the setter, so the internal key the getter left out is kept
				this.store = storeWithDefaults;
			}

			const plan = planMigrations({
				// Read the version from the cache, since the `store` getter removes the key it is stored under
				storedVersion: getProperty(this.#cache!, MIGRATION_KEY),
				projectVersion,
				migrationVersions: migrations && Object.keys(migrations),
				isNewStore: this.#isNewStore,
				hasInitMigration: Boolean(initMigration),
			});
			const versions = plan.steps.map(step => step.version);

			let storeBackup = cloneWithNullProto(this.store);

			for (const {version, fromVersion, recordsVersion} of plan.steps) {
				yield * this._runMigrationStep(storeBackup, function * () {
					if (beforeEachMigration) {
						yield beforeEachMigration(this, {
							fromVersion,
							toVersion: version,
							finalVersion: projectVersion,
							versions,
						});
					}

					const migration = migrations?.[version];
					yield migration?.(this);

					if (recordsVersion) {
						this._set(MIGRATION_KEY, version);
					}
				});

				storeBackup = cloneWithNullProto(this.store);
			}

			if (plan.versionToRecord !== undefined) {
				this._set(MIGRATION_KEY, plan.versionToRecord);
			}

			if (plan.runsInitMigration) {
				// The getter returns a copy, so it serves as the backup
				yield * this._runMigrationStep(this.store, function * () {
					yield initMigration?.(this);
				});
			}
		} finally {
			this.#isInMigration = false;
		}
	}

	async #load(): Promise<void> {
		this.#isLoading = true;
		let loadFailure: {error: unknown} | undefined;

		try {
			this.#checkDefaults();
			// Data that migrations still have to fix is not validated
			await runAsync(this.#readStore(!this.#options.migrations));
			await runAsync(this.#initializeStore(this.#options));
		} catch (error: unknown) {
			if (!this.#options.onLoadFailure) {
				// Before the write: a callback that outlives the failed load must not change the data that write or a later one puts on disk.
				this.#isLoading = false;

				// A failed migration keeps the migrations that completed before it. They still have to reach the disk.
				if (this.hasUnwrittenChanges) {
					await this.#persistence.flush();
				}

				this.#loaded.reject(error);
				throw error;
			}

			try {
				await runAsync(this.#resetStore());
			} catch (resetError: unknown) {
				// A failed reset writes nothing, not even the migrations that completed before the load failed, so the file stays as it was
				this.#isLoading = false;
				this.#loaded.reject(resetError);
				throw resetError;
			}

			loadFailure = {error};
		}

		this.#isLoading = false;
		this.#loaded.resolve(this);

		if (loadFailure) {
			this.#runCallback('onLoadFailure', () => this.#options.onLoadFailure?.(loadFailure.error));
		}

		this.#reportSchemaViolation();

		if (!this.hasUnwrittenChanges) {
			return;
		}

		// What the load staged is written and announced now
		this.#persistence.scheduleWrite();
		this.triggerChangeEvent();
	}

	// Sync mode with `onLoadFailure`: loads the store, or resets it when the load fails. The writes are held back until then, so that a failed write never counts as a failed load and a failed reset writes nothing. A failure of the write is logged.
	#initializeOrResetSync(options: Partial<Options<T>>): void {
		this.#isHoldingWrites = true;
		let loadFailure: {error: unknown} | undefined;

		try {
			runSync(this.#initializeStore(options));
		} catch (error: unknown) {
			// A failed reset is thrown from the constructor
			runSync(this.#resetStore());
			loadFailure = {error};
		}

		this.#isHoldingWrites = false;
		void this.#persistence.flush();

		if (loadFailure) {
			this.#runCallback('onLoadFailure', () => this.#options.onLoadFailure?.(loadFailure.error));
		}

		this.#reportSchemaViolation();
	}

	// `onLoadFailure`: starts the store over as if it had no file. The defaults apply, the project version is recorded and `initMigration` runs, but no versioned migration runs again.
	* #resetStore(): Generator<unknown, void, undefined> {
		this.#cache = createPlainObject();
		// The old file's internal data must not come back through the `store` setter
		this.#internalBackup = undefined;
		this.#isNewStore = true;
		// The old file must be replaced, also when the new store writes nothing of its own, such as one without defaults or migrations. A file that still cannot be loaded would fail at every start.
		this.#persistence.markChanged();

		// Defaults that break the schema fail the reset as well
		this.#checkDefaults();
		yield * this.#initializeStore(this.#options);
	}

	// Runs the `onLoadFailure` or `onSchemaViolation` callback once the store is loaded. An error of the callback is logged, so that the load still succeeds.
	#runCallback(name: 'onLoadFailure' | 'onSchemaViolation', callback: () => void): void {
		try {
			callback();
		} catch (callbackError: unknown) {
			console.error(`The \`${name}\` callback failed`, callbackError);
		}
	}

	// Loaded data that fails the schema: resets each failed property to its default or deletes it, and removes a malformed item from its array. A pass can uncover new errors, such as a missing required property after a delete, so the repair runs up to `schemaRepairPasses` passes. When an error belongs to no single property, or the data is still invalid after them, the whole store starts from the defaults, and only the internal data is kept.
	// Returns the repaired data, which is a copy of `data` unless the whole store was reset, or `undefined` when `data` is valid. Throws the violation when even the defaults fail the schema.
	#repairSchemaViolation(data: unknown): T | undefined {
		let violation: Error;
		try {
			this._validate(data);
			return undefined;
		} catch (error: unknown) {
			violation = error as Error;
		}

		const validator = this.#validator!;
		// A copy is repaired: `data` can hold the arrays of the defaults themselves, which the removal of an item must not change. Every pass repairs the same copy.
		data = structuredClone(data);
		// The reset keys of every pass, in pass order
		const resetKeys: string[] = [];

		for (let pass = 0; pass < this.#options.schemaRepairPasses!; pass++) {
			const resetPaths = getSchemaResetPaths(validator.errors!, data, this.#defaultValues);

			if (!resetPaths) {
				break;
			}

			// The malformed array items, each as its array and its index there
			const malformedItems: Array<[unknown[], number]> = [];

			for (const keyPath of resetPaths) {
				const parent: unknown = getProperty(data, keyPath.slice(0, -1));

				if (Array.isArray(parent)) {
					malformedItems.push([parent, Number(keyPath.at(-1))]);
				} else {
					const defaultValue = getOwnDefaultValue(this.#defaultValues, keyPath);

					if (isExist(defaultValue)) {
						setProperty(data as T, keyPath, structuredClone(defaultValue));
					} else {
						deleteProperty(data as T, keyPath);
					}
				}
			}

			// A malformed item is removed from its array and never replaced by a default. From the highest index down, so that the indices of the items still to remove stay valid.
			for (const [array, index] of malformedItems.toSorted(([, first], [, second]) => second - first)) {
				array.splice(index, 1);
			}

			resetKeys.push(...resetPaths.map(keyPath => stringifyPath(keyPath)));

			if (validator(data)) {
				this.#schemaViolation = {error: violation, resetKeys};
				return data as T;
			}
		}

		// A fresh object, as `data` may not be an object at all
		const store: Record<string, unknown> = Object.assign(createPlainObject(), structuredClone(this.#defaultValues));
		if (hasProperty(data as T, INTERNAL_KEY)) {
			store[INTERNAL_KEY] = getProperty(data, INTERNAL_KEY);
		}

		if (!validator(store)) {
			throw violation;
		}

		this.#schemaViolation = {error: violation, resetKeys: undefined};
		return store as T;
	}

	// Hands the schema violation that the load or read repaired to `onSchemaViolation`
	#reportSchemaViolation(): void {
		const violation = this.#schemaViolation;
		this.#schemaViolation = undefined;

		if (violation) {
			this.#runCallback('onSchemaViolation', () => this.#options.onSchemaViolation?.(violation));
		}
	}

	// Whether the caller runs inside the store's own `load()` while it still runs, such as in a migration
	get #isInOwnLoad(): boolean {
		return loadScope.getStore() === this && this.#isLoading;
	}

	// The store's own `load()` is let through: it works on the data it stages.
	#assertLoaded(): void {
		if (!this.#loaded.isResolved && !this.#isInOwnLoad) {
			throw new Error('The store is not loaded yet. Await `load()` before you use it.');
		}
	}
}

export type {Options, Schema} from './types.js';
