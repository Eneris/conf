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
} from 'dot-prop';
import envPaths from 'env-paths';
import {writeFile as atomicWriteFile, writeFileSync as atomicWriteFileSync} from 'atomically';
import {Ajv2020 as Ajv, type ValidateFunction as AjvValidateFunction} from 'ajv/dist/2020.js';
import ajvFormatsModule from 'ajv-formats';
import debounceFn from 'debounce-fn';
import semver from 'semver';
import {type JSONSchema} from 'json-schema-typed';
import {
	type Deserialize,
	type Migrations,
	type OnDidChangeCallback,
	type Options,
	type Serialize,
	type Unsubscribe,
	type OnDidAnyChangeCallback,
	type BeforeEachMigrationCallback,
	type DotNotationKeyOf,
	type DotNotationValueOf,
	type PartialObjectDeep,
	type Schema,
} from './types.js';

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
	#writePending = false;
	#writeTimer?: NodeJS.Timeout;
	#atomicChangeLock?: PromiseWithResolvers<void>;
	#lastUpdate = Date.now();

	// Settles with the first `load()`. Exposed as `whenLoaded`.
	readonly #loaded = defer<Conf<T>>();
	#loadPromise?: Promise<void>;
	// A callback that outlives the load stays in `loadScope`, so the scope alone does not tell whether the load still runs.
	#isLoading = false;
	// Async mode: whether `load()` has read the data. Every caller can read the store from then on, also while the migrations run. A failed load takes it back.
	#isDataLoaded = false;
	// Counts the changes of the data. The data is on disk when `#writtenRevision` has caught up.
	#revision = 0;
	#writtenRevision = 0;
	// Async mode: the write sequence in flight, and whether another write was requested behind it.
	#writeSequence?: Promise<void>;
	#isWriteQueued = false;

	constructor(partialOptions: Readonly<Partial<Options<T>>> = {}) {
		const options = this.#prepareOptions(partialOptions);
		this.#options = options;
		this.#setupValidator(options);
		this.#applyDefaultValues(options);
		this.#configureSerialization(options);
		this.events = new EventTarget();
		this.path = this.#resolvePath(options);

		// In async mode the constructor does no file I/O: `load()` reads the store.
		if (options.mode === 'async') {
			return;
		}

		this.#loaded.resolve(this);

		for (const _step of this.#initializeStore(options)) {
			// Sync mode does not await what a migration returns.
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
		return this.#revision !== this.#writtenRevision;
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
		return loadScope.getStore() === this && this.#isLoading ? Promise.resolve(this) : this.#loaded.promise;
	}

	/**
	Load the store from disk. Required in async mode before anything else: reading or watching the store throws until the data is read, and changing it throws until the returned promise resolves, except in the store's own migrations.

	When the load wrote anything, migration bookkeeping included, it dispatches one `change` event once it resolves.

	All calls share one load. The promise rejects when the file cannot be read or a migration fails. The store then stays unusable.

	In sync mode the constructor has already loaded the store, so this resolves right away.
	*/
	async load(): Promise<void> {
		// The store's own `load()` (a migration or hook) works on the staged data already. Awaiting the load from there would never settle.
		if (this.#loaded.isResolved || (loadScope.getStore() === this && this.#isLoading)) {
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
		if (this.#options.mode !== 'async') {
			if (this.hasUnwrittenChanges) {
				try {
					this.writeToDisk();
				} catch (error: unknown) {
					this.#logWriteFailure(error);
				}
			}

			return;
		}

		if (!this.#loaded.isResolved) {
			if (loadScope.getStore() === this && this.#isLoading) {
				throw new Error('`flush()` cannot be used inside the store\'s own `load()`. The changes of a migration are written when the load finishes.');
			}

			try {
				await this.#loadPromise;
			} catch {
				// The caller of `load()` gets the error. What the failed load kept is written below.
			}
		}

		// Each revision is requested at most once here, so a failing write is not retried forever.
		let requestedRevision: number | undefined;

		while (this.#writeSequence !== undefined || (this.hasUnwrittenChanges && requestedRevision !== this.#revision)) {
			if (this.#writeSequence === undefined) {
				requestedRevision = this.#revision;
				this._cancelWriteTimeout();
				this.#requestWrite();
			}

			// eslint-disable-next-line no-await-in-loop
			await this.#writeSequence;
		}
	}

	clearCache(): void {
		if (this.#options.mode === 'async') {
			throw new Error('`clearCache()` is not supported in async mode.');
		}

		if (this.#writePending) {
			return;
		}

		this._read();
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
		// Once the load has read the data, every caller can read it, also while the migrations change it
		if (!this.#isDataLoaded) {
			this.#assertLoaded();
		}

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

	In sync mode the file is written before this returns. In async mode this only requests the write, behind any write in flight, and returns at once: await `flush()` to know when the data is on disk. Nothing is requested when the disk is already up to date.
	*/
	writeToDisk(): void {
		if (this.#options.mode === 'async') {
			// Before `load()` has finished there is nothing to write: what it stages is written when it finishes.
			if (this.#loaded.isResolved) {
				this._cancelWriteTimeout();
				this.#requestWrite();
			}

			return;
		}

		this._cancelWriteTimeout();

		// Validation already done in _write(), no need to validate again here
		this._writeFileSync(this._serialize(this.#cache ?? createPlainObject<T>()));
		this.#writtenRevision = this.#revision;
	}

	private _writeFileSync(data: string): void {
		this._ensureDirectory();

		// Temporary workaround for Conf being packaged in a Ubuntu Snap app.
		// See https://github.com/sindresorhus/conf/pull/82
		if (process.env.SNAP !== undefined && process.env.SNAP !== '') {
			fs.writeFileSync(this.path, data, {mode: this.#options.configFileMode});
		} else {
			try {
				atomicWriteFileSync(this.path, data, {mode: this.#options.configFileMode});
			} catch (error: unknown) {
				// Fix for https://github.com/sindresorhus/electron-store/issues/106
				// Sometimes on Windows, we will get an EXDEV error when atomic writing
				// (even though to the same directory), so we fall back to non atomic write
				if ((error as NodeJS.ErrnoException)?.code === 'EXDEV') {
					fs.writeFileSync(this.path, data, {mode: this.#options.configFileMode});
					return;
				}

				throw error;
			}
		}
	}

	// The async twin of `_writeFileSync()`, with the same Snap and `EXDEV` fallbacks.
	private async _writeFile(data: string | Buffer): Promise<void> {
		await fs.promises.mkdir(path.dirname(this.path), {recursive: true});

		if (process.env.SNAP !== undefined && process.env.SNAP !== '') {
			await fs.promises.writeFile(this.path, data, {mode: this.#options.configFileMode});
		} else {
			try {
				await atomicWriteFile(this.path, data, {mode: this.#options.configFileMode});
			} catch (error: unknown) {
				if ((error as NodeJS.ErrnoException)?.code === 'EXDEV') {
					await fs.promises.writeFile(this.path, data, {mode: this.#options.configFileMode});
					return;
				}

				throw error;
			}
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

	private readonly _deserialize: Deserialize<T> = value => {
		const {deserialize} = this.#options;

		return deserialize ? deserialize(value) : JSON.parse(value);
	};

	private readonly _serialize: Serialize<T> = value => {
		const {serialize} = this.#options;

		return serialize ? serialize(value) : JSON.stringify(value, undefined, '\t');
	};

	private _validate(data: T | unknown): void {
		if (!this.#validator) {
			return;
		}

		const isValid = this.#validator(data);
		if (isValid || !this.#validator.errors) {
			return;
		}

		const errors = this.#validator.errors
			.map(({instancePath, message = ''}) => `\`${instancePath.slice(1)}\` ${message}`);
		throw new Error('Config schema violation: ' + errors.join('; '));
	}

	private _ensureDirectory(): void {
		// Ensure the directory exists as it could have been deleted in the meantime.
		fs.mkdirSync(path.dirname(this.path), {recursive: true});
	}

	private _read(): void {
		this.#internalBackup = undefined;

		try {
			// As in `_readAsync()`, only data that versioned migrations still have to fix is not validated
			this._setCacheFromFile(fs.readFileSync(this.path).toString(), !(this.#isInMigration && this.#options.migrations));
			this.#isNewStore = false;
		} catch (error: unknown) {
			if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
				this.#isNewStore = true;
				this._ensureDirectory();
			} else if (!this._shouldClearInvalidConfig(error)) {
				throw error;
			}

			this.#cache = createPlainObject();
		}
	}

	// The async twin of `_read()`, for the one read in `load()`.
	private async _readAsync(): Promise<void> {
		const {encryption, migrations} = this.#options;

		try {
			const data = await fs.promises.readFile(this.path);
			const dataString = encryption ? await encryption.decrypt(data) : data.toString();
			// As in `_read()`, data that migrations still have to fix is not validated
			this._setCacheFromFile(dataString, !migrations);
			this.#isNewStore = false;
		} catch (error: unknown) {
			if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
				this.#isNewStore = true;
				await fs.promises.mkdir(path.dirname(this.path), {recursive: true});
			} else if (!this._shouldClearInvalidConfig(error)) {
				throw error;
			}

			this.#cache = createPlainObject();
		}
	}

	private _setCacheFromFile(dataString: string, shouldValidate: boolean): void {
		const deserializedData = this._deserialize(dataString);

		if (shouldValidate) {
			this._validate(deserializedData);
		}

		this.#cache = Object.assign(createPlainObject(), deserializedData);
		// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
		this.#internalBackup = this.#cache[INTERNAL_KEY] ?? undefined;
	}

	// The `clearInvalidConfig` option: a JSON parsing error or a schema validation error means an empty store
	private _shouldClearInvalidConfig(error: unknown): boolean {
		const errorInstance = error as Partial<Error>;

		return Boolean(this.#options.clearInvalidConfig)
			&& (errorInstance.name === 'SyntaxError' || Boolean(errorInstance.message?.startsWith('Config schema violation:')));
	}

	private _write(value: T): void {
		// Write change to memory right away
		// Deep clone with regular prototype, convert to null-prototype only when returning via getter
		this.#cache = structuredClone(value);

		this.#lastUpdate = Date.now();
		this.#revision++;

		// What an async `load()` stages stays in memory until the load finishes
		if (this.#loaded.isResolved) {
			this._scheduleWrite();
		}
	}

	// Writes right away, then collects the changes of the next `writeTimeout` milliseconds into one more write.
	private _scheduleWrite(): void {
		if (this.#writeTimer) {
			this.#writePending = true;
		} else {
			this.writeToDisk();
			this._startWriteTimeout();
		}
	}

	private _startWriteTimeout() {
		this._cancelWriteTimeout();

		const hasWriteTimeout = Boolean(this.#options?.writeTimeout);
		if (hasWriteTimeout) {
			this.#writeTimer = setTimeout(() => {
				this.#writeTimer = undefined;

				if (!this.#writePending) {
					return;
				}

				this.#writePending = false;
				this.writeToDisk();
			}, this.#options.writeTimeout);
		}
	}

	private _cancelWriteTimeout() {
		if (!this.#writeTimer) {
			return;
		}

		clearTimeout(this.#writeTimer);
		this.#writeTimer = undefined;
		this.#writePending = false;
	}

	private _watch(): void {
		this._ensureDirectory();

		if (!fs.existsSync(this.path)) {
			this._write(createPlainObject<T>());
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

	// Runs the pending migrations. A generator, so that sync and async mode share one implementation.
	// It yields what each `beforeEachMigration` hook and each migration returns. Sync mode ignores the yielded values.
	// Async mode awaits each one and throws a rejection back in at the `yield`, where the `catch` below handles it like a synchronous throw.
	private * _migrate(migrations: Migrations<T>, versionToMigrate: string, beforeEachMigration?: BeforeEachMigrationCallback<T>): Generator<unknown, void, undefined> {
		// Read the version from the cache, since the `store` getter removes the key it is stored under.
		// An earlier version could leave a range in the file when a migration failed partway through. A range cannot be compared as a version, so treat it as unknown and let the migrations run again.
		const storedVersion = getProperty(this.#cache!, MIGRATION_KEY, '0.0.0');
		let previousMigratedVersion = this._isVersionInRangeFormat(storedVersion) ? '0.0.0' : storedVersion;

		const newerVersions = Object.keys(migrations)
			.filter(candidateVersion => this._shouldPerformMigration(candidateVersion, previousMigratedVersion, versionToMigrate));

		let storeBackup = cloneWithNullProto(this.store);

		for (const version of newerVersions) {
			const fromVersion = previousMigratedVersion;

			yield * this._runMigrationStep(storeBackup, function * () {
				if (beforeEachMigration) {
					yield beforeEachMigration(this, {
						fromVersion,
						toVersion: version,
						finalVersion: versionToMigrate,
						versions: newerVersions,
					});
				}

				const migration = migrations[version];
				yield migration?.(this);

				// A range is not a concrete version, so recording it would leave a value behind that nothing can compare against.
				if (!this._isVersionInRangeFormat(version)) {
					this._set(MIGRATION_KEY, version);
				}
			});

			previousMigratedVersion = version;
			storeBackup = cloneWithNullProto(this.store);
		}

		// Record the version a store with no version has reached, and only ever move the recorded one forward. An app that runs an older `projectVersion` than the store was migrated with must not rewrite the recorded version, since the migrations would then run again on the next upgrade.
		const recordedVersion = getProperty(this.#cache!, MIGRATION_KEY) as string | undefined;
		if (recordedVersion === undefined || this._isVersionInRangeFormat(recordedVersion) || semver.gt(versionToMigrate, recordedVersion)) {
			this._set(MIGRATION_KEY, versionToMigrate);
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

	private _isVersionInRangeFormat(version: string): boolean {
		return semver.clean(version) === null;
	}

	private _shouldPerformMigration(candidateVersion: string, previousMigratedVersion: string, versionToMigrate: string): boolean {
		if (previousMigratedVersion === '') {
			return false;
		}

		if (this._isVersionInRangeFormat(candidateVersion)) {
			return previousMigratedVersion !== '0.0.0' && semver.satisfies(previousMigratedVersion, candidateVersion) ? false : semver.satisfies(versionToMigrate, candidateVersion);
		}

		return !(semver.lte(candidateVersion, previousMigratedVersion) || semver.gt(candidateVersion, versionToMigrate));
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
	Timestamp of the last successful update of this instance's configuration.

	This value is refreshed whenever the underlying store is written or
	updated (for example, after persisting configuration changes to disk).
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
		};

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

	#configureSerialization(options: Partial<Options<T>>): void {
		// Nothing to do
	}

	#resolvePath(options: Partial<Options<T>>): string {
		const normalizedFileExtension = typeof options.fileExtension === 'string' ? options.fileExtension : undefined;
		const fileExtension = normalizedFileExtension !== undefined && normalizedFileExtension !== '' ? `.${normalizedFileExtension}` : '';
		return path.resolve(options.cwd!, `${options.configName ?? 'config'}${fileExtension}`);
	}

	// A generator for the sake of `_migrate()`.
	* #initializeStore(options: Partial<Options<T>>): Generator<unknown, void, undefined> {
		if (options.migrations ?? options.initMigration) {
			yield * this.#runMigrations(options);
			this._validate(this.store);
			return;
		}

		const fileStore = this.store;
		const storeWithDefaults = Object.assign(createPlainObject(), this.#defaultValues, fileStore);
		this._validate(storeWithDefaults);
		try {
			assert.deepStrictEqual(fileStore, storeWithDefaults);
		} catch {
			this.store = storeWithDefaults;
		}
	}

	* #runMigrations(options: Partial<Options<T>>): Generator<unknown, void, undefined> {
		const {migrations, initMigration, projectVersion} = options;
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

			// A store that does not exist yet has nothing to migrate, so it starts at the current project version instead of running every migration against the new defaults
			if (this.#isNewStore) {
				this._set(MIGRATION_KEY, projectVersion);

				if (initMigration) {
					// The getter returns a copy, so it serves as the backup
					yield * this._runMigrationStep(this.store, function * () {
						yield initMigration(this);
					});
				}

				return;
			}

			if (migrations) {
				yield * this._migrate(migrations, projectVersion, options.beforeEachMigration);
			}
		} finally {
			this.#isInMigration = false;
		}
	}

	async #load(): Promise<void> {
		this.#isLoading = true;

		try {
			await this._readAsync();
			this.#isDataLoaded = true;

			const steps = this.#initializeStore(this.#options);
			let step = steps.next();

			while (!step.done) {
				try {
					// eslint-disable-next-line no-await-in-loop
					await step.value;
				} catch (error: unknown) {
					step = steps.throw(error);
					continue;
				}

				step = steps.next();
			}
		} catch (error: unknown) {
			// Before the write: a callback that outlives the failed load must not change the data that write or a later one puts on disk.
			this.#isLoading = false;
			this.#isDataLoaded = false;

			// A failed migration keeps the migrations that completed before it. They still have to reach the disk.
			if (this.hasUnwrittenChanges) {
				this.#requestWrite();
				await this.#writeSequence;
			}

			this.#loaded.reject(error);
			throw error;
		}

		this.#isLoading = false;
		this.#loaded.resolve(this);

		if (!this.hasUnwrittenChanges) {
			return;
		}

		// What the load staged is written and announced now
		this._scheduleWrite();
		this.triggerChangeEvent();
	}

	// The store's own `load()` is let through: it works on the data it stages.
	#assertLoaded(): void {
		if (!this.#loaded.isResolved && !(loadScope.getStore() === this && this.#isLoading)) {
			throw new Error('The store is not loaded yet. Await `load()` before you use it.');
		}
	}

	/**
	Requests a write of the latest data through the single write sequence of the store.

	A request made while a write is in flight is served right after it, with the data of that moment. So writes never overlap and an older write cannot land on top of a newer one.
	*/
	#requestWrite(): void {
		if (this.#writeSequence) {
			this.#isWriteQueued = true;
		} else {
			this.#writeSequence = this.#runWriteSequence();
		}
	}

	async #runWriteSequence(): Promise<void> {
		do {
			this.#isWriteQueued = false;
			// eslint-disable-next-line no-await-in-loop
			await this.#writeLatest();
		} while (this.#isWriteQueued);

		this.#writeSequence = undefined;
	}

	/**
	Serializes, encrypts and writes the latest data, unless it is on disk already.

	Never rejects: a failure is logged and leaves `hasUnwrittenChanges` set, so that a later request tries again.
	*/
	async #writeLatest(): Promise<void> {
		const revision = this.#revision;

		if (revision === this.#writtenRevision) {
			return;
		}

		try {
			const {encryption} = this.#options;
			const serialized = this._serialize(this.#cache!);
			// Nothing is written before the encryption has succeeded
			await this._writeFile(encryption ? await encryption.encrypt(serialized) : serialized);
			this.#writtenRevision = revision;
		} catch (error: unknown) {
			this.#logWriteFailure(error);
		}
	}

	// Logs the error only, never the data.
	#logWriteFailure(error: unknown): void {
		console.error(`Failed to write the config file ${this.path}`, error);
	}
}

export type {Options, Schema} from './types.js';
