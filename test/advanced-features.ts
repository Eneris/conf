/* eslint-disable no-new, @typescript-eslint/no-empty-function, @typescript-eslint/naming-convention -- Tests construct stores only for their side effects, pass no-op callbacks, and write the `__internal__` key of the file */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {
	describe,
	it,
	beforeEach,
	afterEach,
	type TestContext,
} from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout} from 'node:timers/promises';
import {inspect} from 'node:util';
import {pEvent} from 'p-event';
import Conf, {type Options, type Schema} from '../source/index.js';
import {
	createMigrationTest,
	invalidDataScenarios,
	assertions,
	createTempDirectory,
	trackConf,
	getMigrationVersion,
	createNullProtoObject,
	until,
} from '../test-support/utilities.js';

// What `fs.promises.watch` returns when the OS watcher breaks: it reports the given events, then fails with the given error
const brokenWatcher = (events: Array<fs.promises.FileChangeInfo<string>>, error: Error): AsyncIterable<fs.promises.FileChangeInfo<string>> => ({
	[Symbol.asyncIterator]() {
		let index = 0;

		return {
			async next() {
				const event = events[index++];

				if (event === undefined) {
					throw error;
				}

				return {value: event, done: false};
			},
		};
	},
});

// `fs.promises.watch` is used on macOS and Windows only; Linux uses `fs.watchFile`
const isDirectoryWatcherUsed = process.platform === 'darwin' || process.platform === 'win32';

// Windows and root ignore the permission bits of a directory, so there a directory cannot be made unwritable
const canRestrictDirectory = process.platform !== 'win32' && process.getuid?.() !== 0;

// Takes the write access from `directory` until the test ends. The returned function gives it back earlier.
const makeUnwritable = (t: TestContext, directory: string): (() => void) => {
	const restore = () => {
		fs.chmodSync(directory, 0o755);
	};

	fs.chmodSync(directory, 0o555);
	t.after(restore);

	return restore;
};

// Records the errors that no code handled, which would crash the app
const collectCrashes = () => {
	const reported: string[] = [];
	const onUnhandledRejection = (reason: unknown) => {
		reported.push(`unhandledRejection: ${String(reason)}`);
	};

	const onUncaughtException = (error: Error) => {
		reported.push(`uncaughtException: ${error.message}`);
	};

	process.on('unhandledRejection', onUnhandledRejection);
	process.on('uncaughtException', onUncaughtException);

	return {
		reported,
		stop() {
			process.off('unhandledRejection', onUnhandledRejection);
			process.off('uncaughtException', onUncaughtException);
		},
	};
};

describe('Advanced Features', () => {
	it('migrations - schema-driven data coercion', () => {
		// Test using predefined invalid data scenarios
		const scenario = invalidDataScenarios.typeCoercion;

		const {conf} = createMigrationTest({
			projectVersion: '1.0.0',
			initialData: scenario.data,
			migrations: {'1.0.0': scenario.migration},
			schema: scenario.schema,
		});

		// All values should be properly coerced
		assert.strictEqual(conf.get('port'), 8080);
		assert.strictEqual(conf.get('enabled'), true);
		assert.strictEqual(conf.get('count'), 42);
		assert.strictEqual(typeof conf.get('port'), 'number');
		assert.strictEqual(typeof conf.get('enabled'), 'boolean');
		assert.strictEqual(typeof conf.get('count'), 'number');
	});

	it('migrations - data structure transformation', () => {
		const scenario = invalidDataScenarios.dataTransformation;

		const {conf} = createMigrationTest({
			projectVersion: '1.0.0',
			initialData: scenario.data,
			migrations: {'1.0.0': scenario.migration},
			schema: scenario.schema,
		});

		// String should be parsed into object structure
		assert.deepStrictEqual(conf.get('settings'), {key1: 'value1', key2: 'value2'});
	});

	it('migrations - error rollback behavior', () => {
		const {conf, configPath} = createMigrationTest({
			projectVersion: '1.0.0',
			initialData: {stable: 'data'},
			migrations: {
				'1.0.0'(store) {
					store.set('initial', true);
				},
			},
		});

		// Verify persisted data includes newly migrated fields
		const persisted = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
		assert.strictEqual(persisted.initial, true);

		// Migration failure should preserve original state
		assert.throws(() => {
			createMigrationTest({
				projectVersion: '2.0.0',
				migrations: {
					'1.0.0'(store) {
						store.set('initial', true);
					},
					'2.0.0'() {
						throw new Error('Intentional failure');
					},
				},
			});
		}, {message: /Intentional failure/v});

		// Original data structure should be preserved
		assert.strictEqual(conf.get('initial'), true);
		assert.strictEqual(getMigrationVersion(conf), '1.0.0');
	});

	it('migrations - internal state preservation', () => {
		let runCount = 0;

		const {conf} = createMigrationTest({
			projectVersion: '1.0.0',
			migrations: {
				'1.0.0'(store) {
					runCount++;
					store.set('test', true);
				},
			},
		});

		assertions.migrationStatePreserved(conf, '1.0.0');
		assert.strictEqual(runCount, 1);

		// Overwrite store - internal state should remain
		conf.store = {different: 'data'};
		assertions.migrationStatePreserved(conf, '1.0.0');

		// Migration re-run test is complex - just verify internal state preservation works
		assert.notStrictEqual(getMigrationVersion(conf), undefined);
	});

	it('migrations - dot notation edge cases', () => {
		const {conf} = createMigrationTest({
			projectVersion: '1.0.0',
			accessPropertiesByDotNotation: false,
			migrations: {
				'1.0.0'(store) {
					store.set('migrated', true);
					// Test literal dot notation keys
					store.set('key.with.dots', 'literal');
				},
			},
		});

		assertions.migrationStatePreserved(conf, '1.0.0');

		// Should handle literal keys without dot notation parsing
		assert.strictEqual(conf.get('key.with.dots'), 'literal');

		// Store overwrite should preserve internal state
		conf.store = {new: 'data'};
		assertions.migrationStatePreserved(conf, '1.0.0');
	});

	it('`watch` option watches for config file changes by another process', async () => {
		if (process.env.CI !== undefined && process.env.CI !== '') {
			// Skip file watcher tests in CI - file system events may not work reliably
			return;
		}

		const cwd = createTempDirectory();
		const conf1 = trackConf(new Conf({cwd, watch: true}));
		const conf2 = trackConf(new Conf({cwd, watch: true}));
		conf1.set('foo', '👾');

		let checks = 0;
		const checkFoo = (newValue: unknown, oldValue: unknown): void => {
			assert.strictEqual(newValue, '🐴');
			assert.strictEqual(oldValue, '👾');
			checks++;
		};

		await setTimeout(50);

		assert.strictEqual(conf2.get('foo'), undefined);
		assert.strictEqual(conf1.path, conf2.path);
		conf1.onDidChange('foo', checkFoo);

		await setTimeout(50);
		conf2.set('foo', '🐴');

		// Not the first `change` event: the watcher also reports conf1's own write about 100 ms later, with the old value
		await until(() => checks === 1);

		conf1._closeWatcher();
		conf2._closeWatcher();
	});

	it('`watch` option watches for config file changes by file write', async () => {
		if (process.env.CI !== undefined && process.env.CI !== '') {
			// Skip file watcher tests in CI - file system events may not work reliably
			return;
		}

		const cwd = createTempDirectory();
		const conf = trackConf(new Conf({cwd, watch: true}));
		conf.set('foo', '🐴');

		let checks = 0;
		const checkFoo = (newValue: unknown, oldValue: unknown): void => {
			assert.strictEqual(newValue, '🦄');
			assert.strictEqual(oldValue, '🐴');
			checks++;
		};

		conf.onDidChange('foo', checkFoo);

		const changePromise = pEvent(conf.events, 'change', {timeout: 3000});

		await setTimeout(50);
		const writePath = path.join(cwd, 'config.json');
		fs.writeFileSync(writePath, JSON.stringify({foo: '🦄'}));
		fs.statSync(writePath);

		await changePromise;
		assert.strictEqual(checks, 1);

		conf._closeWatcher();
	});

	it('`watch` option detects encrypted changes', async () => {
		if (process.env.CI !== undefined && process.env.CI !== '') {
			// Skip file watcher tests in CI - file system events may not work reliably
			return;
		}

		const cwd = createTempDirectory();
		const conf = trackConf(new Conf({cwd, watch: true}));
		const writer = trackConf(new Conf({cwd}));
		writer.set('foo', 'bar');

		const changePromise = pEvent(conf.events, 'change', {timeout: 3000});
		const history: Array<{newValue: unknown; oldValue: unknown}> = [];
		conf.onDidChange('foo', (newValue, oldValue) => {
			history.push({newValue, oldValue});
		});

		writer.set('foo', 'baz');
		await changePromise;

		assert.deepStrictEqual(history, [{newValue: 'baz', oldValue: undefined}]);

		conf._closeWatcher();
		writer._closeWatcher();
	});

	it('`watch` stops reporting changes after `_closeWatcher()`', async () => {
		if (process.env.CI !== undefined && process.env.CI !== '') {
			// Skip file watcher tests in CI - file system events may not work reliably
			return;
		}

		const conf = new Conf({cwd: createTempDirectory(), watch: true});
		// The watcher reports the constructor's own write about 100 ms later
		await setTimeout(200);

		let changes = 0;
		conf.events.addEventListener('change', () => {
			changes++;
		});

		conf._closeWatcher();
		fs.writeFileSync(conf.path, JSON.stringify({foo: 'x'}));
		await setTimeout(500);

		assert.strictEqual(changes, 0);
	});

	// The write of the new store fails and the change stays in memory. `_watch()` must not replace that data with an empty store.
	it('`watch` option - in sync mode with `onLoadFailure` a store whose first write failed keeps its defaults', (t: TestContext) => {
		if (!canRestrictDirectory) {
			return;
		}

		const logged = t.mock.method(console, 'error', () => {});
		const cwd = createTempDirectory();
		makeUnwritable(t, cwd);

		const conf = new Conf<{a: number}>({
			cwd,
			watch: true,
			defaults: {a: 1},
			onLoadFailure() {},
		});
		conf._closeWatcher();

		// The failed write is what this test is about
		t.assert.ok(logged.mock.callCount() >= 1);
		t.assert.strictEqual(conf.get('a'), 1);
		t.assert.strictEqual(conf.hasUnwrittenChanges, true);
	});

	// Needs the fix of `_watch()` and of `clearCache()` together: `fs.watchFile` calls its listener at once for the missing file, and the debounced `clearCache()` re-reads it
	it('`watch` option - on Linux a store whose first write failed keeps its defaults after the watcher reports the missing file', (t: TestContext) => {
		if (!canRestrictDirectory) {
			return;
		}

		t.mock.timers.enable({apis: ['setTimeout']});
		const watchFile = t.mock.method(fs, 'watchFile', () => undefined as unknown as fs.StatWatcher);
		t.mock.method(fs, 'unwatchFile', () => {});
		t.mock.method(console, 'error', () => {});
		const cwd = createTempDirectory();
		makeUnwritable(t, cwd);
		const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
		let conf: Conf<{a: number}>;
		// Only the constructor reads the platform: it is put back before anything else runs
		Object.defineProperty(process, 'platform', {...originalPlatform, value: 'linux'});
		try {
			conf = new Conf<{a: number}>({
				cwd,
				watch: true,
				defaults: {a: 1},
				onLoadFailure() {},
			});
		} finally {
			Object.defineProperty(process, 'platform', originalPlatform);
		}

		t.assert.strictEqual(watchFile.mock.callCount(), 1);
		t.assert.strictEqual(conf.get('a'), 1);

		// What `fs.watchFile` does for a file that is missing: it calls the listener at once. The change is debounced for a second.
		const listener = watchFile.mock.calls[0]!.arguments.at(-1) as () => void;
		listener();
		t.mock.timers.tick(1000);

		t.assert.strictEqual(conf.get('a'), 1);
		t.assert.strictEqual(conf.hasUnwrittenChanges, true);
		conf._closeWatcher();
		t.mock.timers.reset();
	});

	it('`watch` option - a watcher that fails to start does not fail the constructor', async (t: TestContext) => {
		if (!isDirectoryWatcherUsed) {
			return;
		}

		const watch = t.mock.method(fs.promises, 'watch', () => brokenWatcher([], new Error('EMFILE: too many open files, watch')));
		const crashes = collectCrashes();

		try {
			const conf = new Conf({cwd: createTempDirectory(), watch: true});
			await setTimeout(50);

			conf.set('foo', 'bar');
			t.assert.strictEqual(conf.get('foo'), 'bar');
			t.assert.deepStrictEqual(JSON.parse(fs.readFileSync(conf.path, 'utf8')), {foo: 'bar'});
			conf._closeWatcher();
		} finally {
			crashes.stop();
		}

		t.assert.strictEqual(watch.mock.callCount(), 1);
		t.assert.deepStrictEqual(crashes.reported, []);
	});

	it('`watch` option - a watcher error after the start stops the watching quietly', async (t: TestContext) => {
		if (!isDirectoryWatcherUsed) {
			return;
		}

		const crashes = collectCrashes();
		const cwd = createTempDirectory();
		const watch = t.mock.method(fs.promises, 'watch', () => brokenWatcher([{eventType: 'change', filename: 'config.json'}], new Error('EIO: i/o error, watch')));

		try {
			const conf = new Conf({cwd, watch: true});
			let changes = 0;
			conf.events.addEventListener('change', () => {
				changes++;
			});

			// The event the watcher reported before it failed is still handled, after the 100 ms debounce
			await setTimeout(300);
			t.assert.strictEqual(changes, 1);

			// The store keeps working without the watcher, and the failed watcher is not restarted
			conf.set('foo', 'bar');
			t.assert.strictEqual(conf.get('foo'), 'bar');
			t.assert.deepStrictEqual(JSON.parse(fs.readFileSync(conf.path, 'utf8')), {foo: 'bar'});
			conf._closeWatcher();
		} finally {
			crashes.stop();
		}

		t.assert.strictEqual(watch.mock.callCount(), 1);
		t.assert.deepStrictEqual(crashes.reported, []);
	});

	it('`watch` option - deleting the watched directory does not crash and the store can write again', async (t: TestContext) => {
		if (process.env.CI !== undefined && process.env.CI !== '') {
			// Skip file watcher tests in CI - file system events may not work reliably
			return;
		}

		const crashes = collectCrashes();
		const cwd = createTempDirectory();

		try {
			const conf = new Conf({cwd, watch: true});
			await setTimeout(200);

			fs.rmSync(cwd, {recursive: true, force: true});
			await setTimeout(300);

			conf.set('foo', 'bar');
			t.assert.deepStrictEqual(JSON.parse(fs.readFileSync(conf.path, 'utf8')), {foo: 'bar'});
			await setTimeout(300);
			conf._closeWatcher();
		} finally {
			crashes.stop();
		}

		t.assert.deepStrictEqual(crashes.reported, []);
	});

	it('`rootSchema` accepts root keywords without root `properties`', () => {
		const conf = new Conf({
			cwd: createTempDirectory(),
			rootSchema: {
				patternProperties: {
					'^.*$': {
						type: 'object',
						properties: {
							schedule: {type: 'string'},
							start: {type: 'boolean', default: true},
						},
					},
				},
			},
		});

		conf.set('task', {schedule: 'daily'});
		assert.deepStrictEqual(conf.get('task'), {schedule: 'daily', start: true});

		assert.throws(() => {
			conf.set('task', {schedule: 1});
		}, {message: 'Config schema violation: `task/schedule` must be string'});
	});

	it('`rootSchema` throws when it has a `properties` key', () => {
		assert.throws(() => {
			new Conf({
				cwd: createTempDirectory(),
				rootSchema: {
					properties: {foo: {type: 'string'}},
				},
			});
		}, {message: 'The `rootSchema` option must not contain a `properties` key. Use the `schema` option for properties.'});
	});

	it('.runAtomicChange()', async () => {
		if (process.env.CI !== undefined && process.env.CI !== '') {
			// Skip file watcher tests in CI - file system events may not work reliably
			return;
		}

		const cwd = createTempDirectory();
		const config = trackConf(new Conf({cwd}));

		config.set('count', 0);
		let changeCalled = 0;
		const unsubscribe = config.onDidChange('count', () => {
			changeCalled++;
		});

		await config.runAtomicChange(() => {
			for (let i = 0; i < 5; i++) {
				// @ts-ignore
				config.mutate('count', (current: number) => current + 1);
			}
		});

		unsubscribe();
		assert.strictEqual(changeCalled, 1);
		assert.strictEqual(config.get('count'), 5);
	});

	it('.setAtomicChangeLock()', async () => {
		if (process.env.CI !== undefined && process.env.CI !== '') {
			// Skip file watcher tests in CI - file system events may not work reliably
			return;
		}

		const cwd = createTempDirectory();
		const config = trackConf(new Conf({cwd}));

		config.set('count', 0);
		let changeCalled = 0;
		const unsubscribe = config.onDidChange('count', () => {
			changeCalled++;
		});

		const lock = await config.setAtomicChangeLock();

		for (let i = 0; i < 5; i++) {
			// @ts-ignore
			config.mutate('count', (current: number) => current + 1);
		}

		lock.resolve();

		unsubscribe();
		assert.strictEqual(changeCalled, 0);
		assert.strictEqual(config.get('count'), 5);
	});

	it('.setAtomicChangeLock() with existing lock', async () => {
		if (process.env.CI !== undefined && process.env.CI !== '') {
			// Skip file watcher tests in CI - file system events may not work reliably
			return;
		}

		const cwd = createTempDirectory();
		const config = trackConf(new Conf({cwd}));
		config.set('count', 0);

		let changeCalled = 0;
		const unsubscribe = config.onDidChange('count', () => {
			changeCalled++;
		});

		const firstLock = await config.setAtomicChangeLock();

		for (let i = 0; i < 5; i++) {
			// @ts-ignore
			config.mutate('count', (current: number) => current + 1);
		}

		firstLock.resolve();
		const secondLock = await config.setAtomicChangeLock();

		assert.strictEqual(changeCalled, 1);
		assert.strictEqual(config.get('count'), 5);

		for (let i = 0; i < 5; i++) {
			// @ts-ignore
			config.mutate('count', (current: number) => current + 1);
		}

		// Data changed but no change event yet
		assert.strictEqual(changeCalled, 1);
		assert.strictEqual(config.get('count'), 10);

		secondLock.resolve();

		await setTimeout(50); // Allow time for any changes to propagate

		unsubscribe();
		assert.strictEqual(changeCalled, 2);
		assert.strictEqual(config.get('count'), 10);
	});

	// The timeout turns a promise that never settles into a failure
	describe('async mode', {timeout: 30_000}, () => {
		// A reversible stand-in for real encryption, so that plaintext on disk can be told apart
		const encode = (data: string): Buffer => Buffer.from(Buffer.from(data).toString('base64'));
		const decode = (data: Buffer): string => Buffer.from(data.toString(), 'base64').toString();
		const encryption = {
			encrypt: async (data: string) => encode(data),
			decrypt: async (data: Buffer) => decode(data),
		};

		const readEncodedFile = (filePath: string): unknown => JSON.parse(decode(fs.readFileSync(filePath)));
		const readPlainFile = (filePath: string): unknown => JSON.parse(fs.readFileSync(filePath, 'utf8'));

		// Encryption whose every call stays pending until the test releases or fails it
		const createHeldEncryption = () => {
			const calls: Array<{data: string; release: () => void; fail: (error: Error) => void}> = [];
			let isHolding = true;

			return {
				calls,
				releaseAll() {
					isHolding = false;

					for (const call of calls) {
						call.release();
					}
				},
				encryption: {
					async encrypt(data: string): Promise<Buffer> {
						const {promise, resolve, reject} = Promise.withResolvers<Buffer>();
						const call = {
							data,
							release() {
								resolve(encode(data));
							},
							fail: reject,
						};
						calls.push(call);

						if (!isHolding) {
							call.release();
						}

						return promise;
					},
					decrypt: encryption.decrypt,
				},
			};
		};

		// Holds the first `fs.promises.mkdir` call from now on until `release()`, so that the write behind it stays in flight
		const holdFirstMkdir = (t: TestContext) => {
			const realMkdir = fs.promises.mkdir;
			const held = Promise.withResolvers<void>();
			let isFirst = true;
			const mkdir = t.mock.method(fs.promises, 'mkdir', async (...arguments_: Parameters<typeof realMkdir>) => {
				if (isFirst) {
					isFirst = false;
					await held.promise;
				}

				return realMkdir(...arguments_);
			});

			return {
				callCount: () => mkdir.mock.callCount(),
				release() {
					held.resolve();
				},
			};
		};

		it('the constructor does no file I/O', async () => {
			const cwd = path.join(createTempDirectory(), 'missing');
			const conf = new Conf({cwd, mode: 'async'});
			assert.strictEqual(fs.existsSync(cwd), false);

			// `load()` creates the directory, as the sync constructor does, and no file without a change
			await conf.load();
			assert.strictEqual(fs.existsSync(cwd), true);
			assert.strictEqual(fs.existsSync(conf.path), false);

			// A file that sync mode refuses in the constructor
			const corruptCwd = createTempDirectory();
			fs.writeFileSync(path.join(corruptCwd, 'config.json'), '🦄');
			assert.throws(() => {
				new Conf({cwd: corruptCwd});
			}, {name: 'SyntaxError'});
			const corrupt = new Conf({cwd: corruptCwd, mode: 'async'});
			await assert.rejects(corrupt.load(), {name: 'SyntaxError'});
		});

		it('does no synchronous file I/O', async (t: TestContext) => {
			const cwd = createTempDirectory();
			const syncCalls = (['readFileSync', 'writeFileSync', 'mkdirSync', 'existsSync'] as const)
				.map(name => t.mock.method(fs, name));
			const callsBelow = (directory: string) => syncCalls
				.flatMap(syncCall => syncCall.mock.calls)
				.filter(call => String(call.arguments[0]).startsWith(directory));

			const asyncCwd = path.join(cwd, 'async');
			const conf = new Conf({cwd: asyncCwd, mode: 'async', defaults: {foo: 'bar'}});
			await conf.load();
			conf.set('baz', 1);
			await conf.flush();
			t.assert.strictEqual(callsBelow(asyncCwd).length, 0);

			// The same in sync mode, to show that the spies see the store's calls
			const syncCwd = path.join(cwd, 'sync');
			new Conf({cwd: syncCwd, defaults: {foo: 'bar'}});
			t.assert.ok(callsBelow(syncCwd).length > 0);

			t.mock.restoreAll();
			t.assert.deepStrictEqual(readPlainFile(conf.path), {foo: 'bar', baz: 1});
		});

		it('refuses every access until `load()` has read the data', async () => {
			const cwd = createTempDirectory();
			fs.writeFileSync(path.join(cwd, 'config.json'), encode(JSON.stringify({foo: 'bar', list: []})));

			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const conf = new Conf<Record<string, unknown>>({
				cwd,
				defaults: {foo: 'default'},
				encryption: {
					encrypt: encryption.encrypt,
					async decrypt(data) {
						entered.resolve();
						await release.promise;
						return decode(data);
					},
				},
			});

			const accesses: Array<() => unknown> = [
				() => conf.get('foo'),
				() => conf.has('foo'),
				() => conf.store,
				() => conf.size,
				() => [...conf],
				() => {
					conf.set('foo', 'baz');
				},
				() => {
					conf.store = {foo: 'baz'};
				},
				() => {
					conf.delete('foo');
				},
				() => {
					conf.clear();
				},
				() => {
					conf.reset('foo');
				},
				() => {
					conf.merge('foo', {a: 1});
				},
				() => {
					conf.mutate('foo', (value: unknown) => value);
				},
				() => {
					conf.appendToArray('list', 1);
				},
				() => conf.onDidChange('foo', () => {}),
				() => conf.onDidAnyChange(() => {}),
			];
			const notLoaded = 'The store is not loaded yet. Await `load()` before you use it.';
			const assertAllRefused = (): void => {
				const refusals = accesses.map(access => {
					try {
						access();
					} catch (error) {
						return (error as Error).message;
					}

					return 'not refused';
				});
				assert.deepStrictEqual(refusals, accesses.map(() => notLoaded));
			};

			assertAllRefused();

			// Still refused while the load is in progress
			const loading = conf.load();
			await entered.promise;
			assertAllRefused();

			release.resolve();
			await loading;
			assert.strictEqual(conf.get('foo'), 'bar');
			await conf.flush();
		});

		it('concurrent `load()` calls share one load', async () => {
			const cwd = createTempDirectory();
			fs.writeFileSync(path.join(cwd, 'config.json'), encode(JSON.stringify({foo: 'bar'})));

			let reads = 0;
			const conf = new Conf({
				cwd,
				encryption: {
					encrypt: encryption.encrypt,
					async decrypt(data) {
						reads++;
						return decode(data);
					},
				},
			});

			await Promise.all([conf.load(), conf.load()]);
			await conf.load();
			assert.strictEqual(reads, 1);
			assert.strictEqual(conf.get('foo'), 'bar');
		});

		it('after `load()`, the data is in memory at once and written in the background', async () => {
			const cwd = createTempDirectory();
			const configPath = path.join(cwd, 'config.json');
			fs.writeFileSync(configPath, encode(JSON.stringify({foo: 'bar'})));

			const held = createHeldEncryption();
			const conf = new Conf({cwd, encryption: held.encryption, defaults: {unicorn: true}});
			await conf.load();
			assert.deepStrictEqual(conf.store, createNullProtoObject({unicorn: true, foo: 'bar'}));

			conf.set('foo', 'baz');
			assert.strictEqual(conf.get('foo'), 'baz');
			assert.strictEqual(conf.hasUnwrittenChanges, true);
			// The write is held: the disk still has the old data
			assert.deepStrictEqual(readEncodedFile(configPath), {foo: 'bar'});

			held.releaseAll();
			await conf.flush();
			assert.strictEqual(conf.hasUnwrittenChanges, false);
			assert.deepStrictEqual(readEncodedFile(configPath), {unicorn: true, foo: 'baz'});
		});

		it('an older write never lands on top of a newer one', async () => {
			const held = createHeldEncryption();
			const conf = new Conf({cwd: createTempDirectory(), encryption: held.encryption});
			await conf.load();
			assert.strictEqual(held.calls.length, 0);

			conf.set('value', 'A');
			conf.set('value', 'B');
			conf.set('value', 'C');
			// One write at a time: B and C wait behind A
			assert.strictEqual(held.calls.length, 1);
			assert.deepStrictEqual(JSON.parse(held.calls[0]!.data), {value: 'A'});

			held.calls[0]!.release();
			await until(() => held.calls.length === 2);
			// A is on disk before the next write starts, and that write carries the latest data
			assert.deepStrictEqual(readEncodedFile(conf.path), {value: 'A'});
			assert.deepStrictEqual(JSON.parse(held.calls[1]!.data), {value: 'C'});

			held.calls[1]!.release();
			await conf.flush();
			assert.strictEqual(held.calls.length, 2);
			assert.deepStrictEqual(readEncodedFile(conf.path), {value: 'C'});
		});

		it('stays dirty when the latest write fails, and a later `flush()` retries it', async (t: TestContext) => {
			const logged = t.mock.method(console, 'error', () => {});
			const held = createHeldEncryption();
			const conf = new Conf({cwd: createTempDirectory(), encryption: held.encryption});
			await conf.load();
			t.assert.strictEqual(conf.hasUnwrittenChanges, false);

			conf.set('secret', 'first-value');
			conf.set('secret', 'second-value');
			t.assert.strictEqual(conf.hasUnwrittenChanges, true);

			// The older write succeeds: still dirty, because of the newer change
			held.calls[0]!.release();
			await until(() => held.calls.length === 2);
			t.assert.strictEqual(conf.hasUnwrittenChanges, true);

			// The latest write fails: logged without the data, still dirty, the disk keeps the older data
			held.calls[1]!.fail(new Error('encryption failed'));
			await until(() => logged.mock.callCount() === 1);
			t.assert.strictEqual(conf.hasUnwrittenChanges, true);
			t.assert.deepStrictEqual(readEncodedFile(conf.path), {secret: 'first-value'});
			const loggedText = inspect(logged.mock.calls[0]!.arguments);
			t.assert.ok(loggedText.includes(conf.path));
			t.assert.ok(loggedText.includes('encryption failed'));
			t.assert.ok(!loggedText.includes('first-value'));
			t.assert.ok(!loggedText.includes('second-value'));

			// `flush()` retries once. When that fails too, it resolves and leaves the store dirty.
			const flushing = conf.flush();
			await until(() => held.calls.length === 3);
			held.calls[2]!.fail(new Error('encryption failed again'));
			await flushing;
			t.assert.strictEqual(held.calls.length, 3);
			t.assert.strictEqual(conf.hasUnwrittenChanges, true);
			t.assert.strictEqual(logged.mock.callCount(), 2);

			// The next retry succeeds
			held.releaseAll();
			await conf.flush();
			t.assert.strictEqual(held.calls.length, 4);
			t.assert.strictEqual(conf.hasUnwrittenChanges, false);
			t.assert.deepStrictEqual(readEncodedFile(conf.path), {secret: 'second-value'});
		});

		it('`flush()` also waits for a change made while it waits', async () => {
			const held = createHeldEncryption();
			const conf = new Conf({cwd: createTempDirectory(), encryption: held.encryption, writeTimeout: 60_000});
			await conf.load();

			conf.set('value', 'A');
			const flushing = conf.flush();
			// Made while A is being written, so this one waits for `writeTimeout`
			conf.set('value', 'B');

			held.releaseAll();
			await flushing;
			assert.strictEqual(conf.hasUnwrittenChanges, false);
			assert.deepStrictEqual(readEncodedFile(conf.path), {value: 'B'});
		});

		it('a failed write of the loaded data does not fail `load()`', async (t: TestContext) => {
			const logged = t.mock.method(console, 'error', () => {});
			const held = createHeldEncryption();
			const conf = new Conf({cwd: createTempDirectory(), encryption: held.encryption, defaults: {foo: 'bar'}});

			// The defaults have to be written, and that write fails
			await conf.load();
			t.assert.strictEqual(held.calls.length, 1);
			held.calls[0]!.fail(new Error('encryption failed'));
			await until(() => logged.mock.callCount() === 1);

			t.assert.strictEqual(conf.get('foo'), 'bar');
			t.assert.strictEqual(conf.hasUnwrittenChanges, true);
			t.assert.strictEqual(fs.existsSync(conf.path), false);

			held.releaseAll();
			await conf.flush();
			t.assert.deepStrictEqual(readEncodedFile(conf.path), {foo: 'bar'});
		});

		it('a clean `flush()` writes nothing', async () => {
			const cwd = createTempDirectory();
			let writes = 0;
			const countingEncryption = {
				async encrypt(data: string) {
					writes++;
					return encode(data);
				},
				decrypt: encryption.decrypt,
			};

			const conf = new Conf({cwd, encryption: countingEncryption});
			await conf.load();
			await conf.flush();
			assert.strictEqual(writes, 0);
			assert.strictEqual(fs.existsSync(conf.path), false);

			conf.set('foo', 'bar');
			await conf.flush();
			assert.strictEqual(writes, 1);

			await conf.flush();
			conf.writeToDisk();
			await conf.flush();
			assert.strictEqual(writes, 1);

			// Loading a store that needs no change writes nothing either
			const reopened = new Conf({cwd, encryption: countingEncryption});
			await reopened.load();
			await reopened.flush();
			assert.strictEqual(reopened.get('foo'), 'bar');
			assert.strictEqual(writes, 1);
		});

		it('`writeTimeout` - writes at once, then collects the later changes into one write', async () => {
			const written: unknown[] = [];
			const conf = new Conf({
				cwd: createTempDirectory(),
				writeTimeout: 100,
				encryption: {
					async encrypt(data) {
						written.push(JSON.parse(data));
						return encode(data);
					},
					decrypt: encryption.decrypt,
				},
			});
			await conf.load();

			conf.set('count', 1);
			conf.set('count', 2);
			conf.set('count', 3);
			await until(() => !conf.hasUnwrittenChanges);
			assert.deepStrictEqual(written, [{count: 1}, {count: 3}]);
			assert.deepStrictEqual(readEncodedFile(conf.path), {count: 3});
		});

		it('`flush()` does not wait for `writeTimeout`', async () => {
			const conf = new Conf({cwd: createTempDirectory(), mode: 'async', writeTimeout: 60_000});
			await conf.load();

			conf.set('count', 1);
			conf.set('count', 2);
			await conf.flush();
			assert.deepStrictEqual(readPlainFile(conf.path), {count: 2});
		});

		it('`writeToDisk()` requests the write and returns at once', async () => {
			const conf = new Conf({cwd: createTempDirectory(), mode: 'async', writeTimeout: 60_000});
			await conf.load();

			conf.set('count', 1);
			// Waits for `writeTimeout`
			conf.set('count', 2);

			conf.writeToDisk();
			assert.strictEqual(conf.hasUnwrittenChanges, true);
			await until(() => !conf.hasUnwrittenChanges);
			assert.deepStrictEqual(readPlainFile(conf.path), {count: 2});
		});

		it('`encryption` turns on async mode, even with `mode: \'sync\'`, and no plaintext reaches the disk', async () => {
			const held = createHeldEncryption();
			const conf = new Conf({cwd: createTempDirectory(), mode: 'sync', encryption: held.encryption});
			assert.throws(() => conf.get('password'), {message: /not loaded/v});

			await conf.load();
			conf.set('password', 'hunter2');
			assert.strictEqual(held.calls.length, 1);
			// Nothing is on disk before the encryption has succeeded
			await setTimeout(20);
			assert.strictEqual(fs.existsSync(conf.path), false);

			held.releaseAll();
			await conf.flush();
			assert.ok(!fs.readFileSync(conf.path, 'utf8').includes('hunter2'));
			assert.deepStrictEqual(readEncodedFile(conf.path), {password: 'hunter2'});
		});

		it('a failed `load()` rejects every call and leaves the file alone', async () => {
			const cwd = createTempDirectory();
			const configPath = path.join(cwd, 'config.json');
			fs.writeFileSync(configPath, 'not decryptable');

			const conf = new Conf({
				cwd,
				defaults: {foo: 'bar'},
				encryption: {
					encrypt: encryption.encrypt,
					async decrypt() {
						throw new Error('cannot decrypt');
					},
				},
			});

			await assert.rejects(conf.load(), {message: 'cannot decrypt'});
			assert.strictEqual(fs.readFileSync(configPath, 'utf8'), 'not decryptable');
			await assert.rejects(conf.load(), {message: 'cannot decrypt'});
			assert.throws(() => conf.get('foo'), {message: /not loaded/v});

			await conf.flush();
			assert.strictEqual(conf.hasUnwrittenChanges, false);
			assert.strictEqual(fs.readFileSync(configPath, 'utf8'), 'not decryptable');
		});

		it('`isLoaded` is `false` until `load()` has resolved', async () => {
			const cwd = createTempDirectory();
			fs.writeFileSync(path.join(cwd, 'config.json'), encode(JSON.stringify({foo: 'bar'})));

			const release = Promise.withResolvers<void>();
			const conf = new Conf({
				cwd,
				mode: 'async',
				encryption: {
					encrypt: encryption.encrypt,
					async decrypt(data) {
						await release.promise;
						return decode(data);
					},
				},
			});

			assert.strictEqual(conf.isLoaded, false);

			const loading = conf.load();
			assert.strictEqual(conf.isLoaded, false);

			release.resolve();
			await loading;
			assert.strictEqual(conf.isLoaded, true);
		});

		it('`whenLoaded` stays pending until `load()` is called, then resolves with it', async () => {
			const cwd = createTempDirectory();
			fs.writeFileSync(path.join(cwd, 'config.json'), encode(JSON.stringify({foo: 'bar'})));

			const release = Promise.withResolvers<void>();
			const conf = new Conf({
				cwd,
				mode: 'async',
				encryption: {
					encrypt: encryption.encrypt,
					async decrypt(data) {
						await release.promise;
						return decode(data);
					},
				},
			});

			let isSettled = false;
			const waiting = conf.whenLoaded.finally(() => {
				isSettled = true;
			});

			// It does not start the load: nothing settles it while nobody calls `load()`
			await setTimeout(20);
			assert.strictEqual(isSettled, false);
			assert.strictEqual(conf.isLoaded, false);

			// Still pending while the load is in progress
			const loading = conf.load();
			await setTimeout(20);
			assert.strictEqual(isSettled, false);

			release.resolve();
			await loading;
			await waiting;
			assert.strictEqual(isSettled, true);
			assert.strictEqual(conf.get('foo'), 'bar');

			// A `whenLoaded` read after the load is resolved too
			await conf.whenLoaded;
		});

		it('`whenLoaded` rejects with the error of a failed `load()`, and `isLoaded` stays `false`', async () => {
			const cwd = createTempDirectory();
			fs.writeFileSync(path.join(cwd, 'config.json'), 'not decryptable');

			const failure = new Error('cannot decrypt');
			const conf = new Conf({
				cwd,
				mode: 'async',
				encryption: {
					encrypt: encryption.encrypt,
					async decrypt() {
						throw failure;
					},
				},
			});

			const waiting = conf.whenLoaded;
			const isFailure = (error: unknown): boolean => error === failure;
			await assert.rejects(conf.load(), isFailure);
			await assert.rejects(waiting, isFailure);
			assert.strictEqual(conf.isLoaded, false);

			// A `whenLoaded` read after the failure rejects with the same error
			await assert.rejects(conf.whenLoaded, isFailure);
		});

		it('a `whenLoaded` that nobody reads does not cause an unhandled rejection when `load()` fails', async () => {
			const cwd = createTempDirectory();
			fs.writeFileSync(path.join(cwd, 'config.json'), 'not decryptable');

			const crashes = collectCrashes();

			try {
				const conf = new Conf({
					cwd,
					mode: 'async',
					encryption: {
						encrypt: encryption.encrypt,
						async decrypt() {
							throw new Error('cannot decrypt');
						},
					},
				});

				await assert.rejects(conf.load(), {message: 'cannot decrypt'});
				// `unhandledRejection` is raised after the microtask queue has drained
				await setTimeout(50);
			} finally {
				crashes.stop();
			}

			assert.deepStrictEqual(crashes.reported, []);
		});

		it('in sync mode, `isLoaded` is `true` and `whenLoaded` is already resolved', async () => {
			const conf = new Conf({cwd: createTempDirectory()});
			assert.strictEqual(conf.isLoaded, true);

			let isSettled = false;
			const waiting = conf.whenLoaded.then(() => {
				isSettled = true;
			});
			await waiting;
			assert.strictEqual(isSettled, true);
		});

		it('inside a migration, `whenLoaded` is already resolved and does not wait for the load', async () => {
			const cwd = createTempDirectory();
			// Migrations run for an existing file only
			fs.writeFileSync(path.join(cwd, 'config.json'), JSON.stringify({legacy: 'value'}));
			const waited: boolean[] = [];

			const conf = new Conf<Record<string, unknown>>({
				cwd,
				mode: 'async',
				projectVersion: '1.0.0',
				migrations: {
					async '1.0.0'(store) {
						// Would deadlock: the load waits for this migration
						await store.whenLoaded;
						waited.push(store.isLoaded);
						store.set('migrated', true);
					},
				},
			});

			await conf.load();
			assert.deepStrictEqual(waited, [false]);
			assert.strictEqual(conf.get('migrated'), true);
			await conf.whenLoaded;
			assert.strictEqual(conf.isLoaded, true);
		});

		it('`whenLoaded` resolves with the store itself', async () => {
			const syncConf = new Conf({cwd: createTempDirectory()});
			assert.strictEqual(await syncConf.whenLoaded, syncConf);

			const seenInMigration: unknown[] = [];
			const cwd = createTempDirectory();
			// Migrations run for an existing file only
			fs.writeFileSync(path.join(cwd, 'config.json'), JSON.stringify({legacy: 'value'}));
			const conf = new Conf<Record<string, unknown>>({
				cwd,
				mode: 'async',
				projectVersion: '1.0.0',
				migrations: {
					async '1.0.0'(store) {
						seenInMigration.push(await store.whenLoaded);
					},
				},
			});

			const waitingBeforeLoad = conf.whenLoaded;
			await conf.load();
			assert.strictEqual(await waitingBeforeLoad, conf);
			assert.strictEqual(await conf.whenLoaded, conf);
			assert.deepStrictEqual(seenInMigration.map(store => store === conf), [true]);
		});

		it('`load()` reports what it changed with one `change` event, and nothing when it changed nothing', async () => {
			const countChangeEvents = async (defaults?: Record<string, unknown>): Promise<number> => {
				const cwd = createTempDirectory();
				fs.writeFileSync(path.join(cwd, 'config.json'), JSON.stringify({foo: 'bar'}));
				const conf = new Conf({cwd, mode: 'async', defaults});

				let changeEvents = 0;
				conf.events.addEventListener('change', () => {
					changeEvents++;
				});

				await conf.load();
				await conf.flush();
				return changeEvents;
			};

			// The defaults add a key to the data of the file
			assert.strictEqual(await countChangeEvents({unicorn: true}), 1);
			assert.strictEqual(await countChangeEvents(), 0);
		});

		it('`flush()` before `load()` writes nothing, and during `load()` it waits for it', async () => {
			const cwd = createTempDirectory();
			const configPath = path.join(cwd, 'config.json');
			fs.writeFileSync(configPath, encode(JSON.stringify({foo: 'bar'})));

			const release = Promise.withResolvers<void>();
			const conf = new Conf({
				cwd,
				defaults: {unicorn: true},
				encryption: {
					encrypt: encryption.encrypt,
					async decrypt(data) {
						await release.promise;
						return decode(data);
					},
				},
			});

			conf.writeToDisk();
			await conf.flush();
			assert.deepStrictEqual(readEncodedFile(configPath), {foo: 'bar'});

			const loading = conf.load();
			let isFlushed = false;
			const flushing = (async () => {
				await conf.flush();
				isFlushed = true;
			})();
			await setTimeout(20);
			assert.strictEqual(isFlushed, false);

			release.resolve();
			await loading;
			await flushing;
			assert.strictEqual(conf.hasUnwrittenChanges, false);
			assert.deepStrictEqual(readEncodedFile(configPath), {foo: 'bar', unicorn: true});
		});

		it('keeps `schema`, `defaults` and `clearInvalidConfig`', async () => {
			type Store = {count: number; name?: string};
			const schema: Schema<Store> = {
				count: {type: 'number', default: 1},
				name: {type: 'string'},
			};
			const invalidData = JSON.stringify({count: 'many'});

			// The schema violation is repaired: `count` is reset to its schema default
			const withoutDefaults = createTempDirectory();
			fs.writeFileSync(path.join(withoutDefaults, 'config.json'), invalidData);
			const repaired = new Conf<Store>({cwd: withoutDefaults, mode: 'async', schema});
			await repaired.load();
			assert.strictEqual(repaired.get('count'), 1);

			const cwd = createTempDirectory();
			const configPath = path.join(cwd, 'config.json');
			fs.writeFileSync(configPath, invalidData);

			const conf = new Conf<Store>({
				cwd,
				mode: 'async',
				schema,
				clearInvalidConfig: true,
				defaults: {count: 2},
			});
			await conf.load();
			assert.strictEqual(conf.get('count'), 2);

			assert.throws(() => {
				conf.set('count', 'many');
			}, {message: /Config schema violation/v});
			assert.strictEqual(conf.get('count'), 2);

			await conf.flush();
			assert.deepStrictEqual(readPlainFile(configPath), {count: 2});
		});

		it('keeps `serialize` and `deserialize`', async () => {
			const cwd = createTempDirectory();
			const createConf = () => new Conf({
				cwd,
				mode: 'async',
				serialize: value => `custom:${JSON.stringify(value)}`,
				deserialize: text => JSON.parse(text.slice('custom:'.length)) as Record<string, unknown>,
			});

			const conf = createConf();
			await conf.load();
			conf.set('foo', 'bar');
			await conf.flush();
			assert.strictEqual(fs.readFileSync(conf.path, 'utf8'), 'custom:{"foo":"bar"}');

			const reopened = createConf();
			await reopened.load();
			assert.strictEqual(reopened.get('foo'), 'bar');
		});

		it('keeps `configFileMode`', async () => {
			if (process.platform === 'win32') {
				return;
			}

			const conf = new Conf({cwd: createTempDirectory(), mode: 'async', configFileMode: 0o600});
			await conf.load();
			conf.set('foo', 'bar');
			await conf.flush();
			// eslint-disable-next-line no-bitwise
			assert.strictEqual(fs.statSync(conf.path).mode & 0o777, 0o600);
		});

		it('writes with `atomically` outside a Snap', async (t: TestContext) => {
			const nonAtomicWrite = t.mock.method(fs.promises, 'writeFile');
			const conf = new Conf({cwd: createTempDirectory(), mode: 'async'});
			await conf.load();

			conf.set('foo', 'bar');
			await conf.flush();
			t.assert.strictEqual(nonAtomicWrite.mock.callCount(), 0);
		});

		describe('in a Snap', () => {
			let originalSnap: string | undefined;

			beforeEach(() => {
				originalSnap = process.env.SNAP;
				process.env.SNAP = '/snap/conf';
			});

			afterEach(() => {
				if (originalSnap === undefined) {
					delete process.env.SNAP;
				} else {
					process.env.SNAP = originalSnap;
				}
			});

			it('writes without `atomically`, as sync mode does', async (t: TestContext) => {
				const conf = new Conf({cwd: createTempDirectory(), mode: 'async'});
				await conf.load();
				conf.set('foo', 'bar');
				await conf.flush();

				const nonAtomicWrite = t.mock.method(fs.promises, 'writeFile');
				conf.set('foo', 'baz');
				await conf.flush();
				t.assert.strictEqual(nonAtomicWrite.mock.callCount(), 1);
				t.assert.deepStrictEqual(readPlainFile(conf.path), {foo: 'baz'});
			});
		});

		it('async mode refuses the `watch` option before any file I/O', () => {
			const cwd = path.join(createTempDirectory(), 'missing');
			const plainEncryption = {
				encrypt: async (data: string) => Buffer.from(data),
				decrypt: async (data: Buffer) => data.toString(),
			};

			assert.throws(() => {
				new Conf({cwd, mode: 'async', watch: true});
			}, {message: 'The `watch` option is not supported in async mode.'});

			// `encryption` turns on async mode
			assert.throws(() => {
				new Conf({cwd, encryption: plainEncryption, watch: true});
			}, {message: 'The `watch` option is not supported in async mode.'});

			assert.strictEqual(fs.existsSync(cwd), false);
		});

		it('async mode refuses `clearCache()` without reading the file', async (t: TestContext) => {
			const cwd = createTempDirectory();
			const conf = new Conf({cwd, mode: 'async'});
			const refusal = {message: '`clearCache()` is not supported in async mode.'};

			t.assert.throws(() => {
				conf.clearCache();
			}, refusal);

			await conf.load();
			conf.set('foo', 'bar');
			await conf.flush();

			// A change by another process is not picked up
			fs.writeFileSync(conf.path, JSON.stringify({foo: 'changed'}));
			const read = t.mock.method(fs, 'readFileSync');
			t.assert.throws(() => {
				conf.clearCache();
			}, refusal);
			t.assert.strictEqual(read.mock.callCount(), 0);
			t.assert.strictEqual(conf.get('foo'), 'bar');
		});

		it('`flushSync()` writes a change that waits for `writeTimeout`, from the ciphertext that was made ahead', async () => {
			// Nothing is held back: `calls` only records what was encrypted
			const held = createHeldEncryption();
			held.releaseAll();
			const conf = new Conf({cwd: createTempDirectory(), encryption: held.encryption, writeTimeout: 60_000});
			await conf.load();

			conf.set('count', 1);
			await until(() => !conf.hasUnwrittenChanges);

			// Waits for `writeTimeout`
			conf.set('count', 2);
			// One turn of the event loop, in which the waiting change is encrypted
			await setTimeout(1);

			conf.flushSync();
			assert.deepStrictEqual(readEncodedFile(conf.path), {count: 2});
			assert.strictEqual(conf.hasUnwrittenChanges, false);
			// `flushSync()` itself encrypts nothing
			assert.deepStrictEqual(held.calls.map(call => JSON.parse(call.data) as unknown), [{count: 1}, {count: 2}]);

			// Stops the `writeTimeout` timer
			conf.writeToDisk();
		});

		it('`flush()` writes the ciphertext that was made ahead and does not encrypt again', async () => {
			// Nothing is held back: `calls` only records what was encrypted
			const held = createHeldEncryption();
			held.releaseAll();
			const conf = new Conf({cwd: createTempDirectory(), encryption: held.encryption, writeTimeout: 60_000});
			await conf.load();

			conf.set('count', 1);
			await until(() => !conf.hasUnwrittenChanges);

			// Waits for `writeTimeout`, and is encrypted in the meantime
			conf.set('count', 2);
			await setTimeout(1);
			assert.deepStrictEqual(held.calls.map(call => JSON.parse(call.data) as unknown), [{count: 1}, {count: 2}]);

			await conf.flush();
			assert.strictEqual(held.calls.length, 2);
			assert.strictEqual(conf.hasUnwrittenChanges, false);
			assert.deepStrictEqual(readEncodedFile(conf.path), {count: 2});
		});

		it('`flushSync()` writes the newest finished encryption and leaves a change that is not encrypted yet unwritten', async (t: TestContext) => {
			const held = createHeldEncryption();
			const conf = new Conf({cwd: createTempDirectory(), encryption: held.encryption, writeTimeout: 60_000});
			await conf.load();

			conf.set('count', 1);
			held.calls[0]!.release();
			await until(() => !conf.hasUnwrittenChanges);

			conf.set('count', 2);
			await until(() => held.calls.length === 2);
			held.calls[1]!.release();
			// One turn of the event loop, in which the store keeps the ciphertext
			await setTimeout(1);

			// Its encryption stays held
			conf.set('count', 3);
			await until(() => held.calls.length === 3);

			const syncWrites = t.mock.method(fs, 'mkdirSync');
			conf.flushSync();
			t.assert.strictEqual(syncWrites.mock.callCount(), 1);
			t.assert.deepStrictEqual(readEncodedFile(conf.path), {count: 2});
			t.assert.strictEqual(conf.hasUnwrittenChanges, true);

			// Nothing newer is encrypted: nothing is written
			conf.flushSync();
			t.assert.strictEqual(syncWrites.mock.callCount(), 1);
			t.assert.deepStrictEqual(readEncodedFile(conf.path), {count: 2});
			t.assert.strictEqual(conf.hasUnwrittenChanges, true);

			held.calls[2]!.release();
			await conf.flush();
			t.assert.strictEqual(conf.hasUnwrittenChanges, false);
			t.assert.deepStrictEqual(readEncodedFile(conf.path), {count: 3});
		});

		for (const isEncrypted of [true, false]) {
			it(`${isEncrypted ? 'with' : 'without'} encryption - an older write in flight that lands after \`flushSync()\` is followed by a write of the latest data`, async (t: TestContext) => {
				// Nothing is held back: `calls` only records what was encrypted
				const held = createHeldEncryption();
				held.releaseAll();
				const readFile = isEncrypted ? readEncodedFile : readPlainFile;
				const conf = new Conf({
					cwd: createTempDirectory(),
					writeTimeout: 60_000,
					...(isEncrypted ? {encryption: held.encryption} : {mode: 'async'}),
				});
				await conf.load();
				// Installed after the load, which creates the directory of a missing file itself
				const mkdir = holdFirstMkdir(t);

				conf.set('count', 1);
				await until(() => mkdir.callCount() === 1);

				// Waits for `writeTimeout`, behind the write of 1 that is in flight
				conf.set('count', 2);
				// One turn of the event loop, in which the waiting change is encrypted
				await setTimeout(1);

				conf.flushSync();
				t.assert.deepStrictEqual(readFile(conf.path), {count: 2});

				// The write of 1 lands on top. One more write puts the latest data back, without a `flush()`.
				mkdir.release();
				await until(() => mkdir.callCount() === 2 && !conf.hasUnwrittenChanges);
				t.assert.deepStrictEqual(readFile(conf.path), {count: 2});
				t.assert.strictEqual(held.calls.length, isEncrypted ? 2 : 0);

				// Stops the `writeTimeout` timer
				conf.writeToDisk();
			});
		}

		it('a failed encryption ahead is not tried again while nothing changes, and the next write tries once more and logs', async (t: TestContext) => {
			const logged = t.mock.method(console, 'error', () => {});
			const crashes = collectCrashes();
			const held = createHeldEncryption();
			const conf = new Conf({cwd: createTempDirectory(), encryption: held.encryption, writeTimeout: 60_000});

			try {
				await conf.load();

				conf.set('count', 1);
				held.calls[0]!.release();
				await until(() => !conf.hasUnwrittenChanges);

				conf.set('count', 2);
				await until(() => held.calls.length === 2);
				held.calls[1]!.fail(new Error('encryption failed'));
				// `unhandledRejection` is raised after the microtask queue has drained
				await setTimeout(50);
				t.assert.strictEqual(held.calls.length, 2);
				t.assert.strictEqual(logged.mock.callCount(), 0);

				conf.flushSync();
				t.assert.deepStrictEqual(readEncodedFile(conf.path), {count: 1});
				t.assert.strictEqual(conf.hasUnwrittenChanges, true);
				t.assert.strictEqual(logged.mock.callCount(), 0);

				// The write encrypts once more. When that fails too, it is logged once.
				const flushing = conf.flush();
				await until(() => held.calls.length === 3);
				held.calls[2]!.fail(new Error('encryption failed again'));
				await flushing;
				t.assert.strictEqual(held.calls.length, 3);
				t.assert.strictEqual(logged.mock.callCount(), 1);
				t.assert.strictEqual(conf.hasUnwrittenChanges, true);

				held.releaseAll();
				await conf.flush();
				t.assert.deepStrictEqual(readEncodedFile(conf.path), {count: 2});
			} finally {
				crashes.stop();
			}

			t.assert.deepStrictEqual(crashes.reported, []);
		});

		it('a failed `flushSync()` is logged without the data, does not throw, and leaves the change unwritten', async (t: TestContext) => {
			const logged = t.mock.method(console, 'error', () => {});
			const conf = new Conf({cwd: createTempDirectory(), encryption, writeTimeout: 60_000});
			await conf.load();

			conf.set('secret', 'first-value');
			await until(() => !conf.hasUnwrittenChanges);

			// Waits for `writeTimeout`
			conf.set('secret', 'second-value');
			// One turn of the event loop, in which the waiting change is encrypted
			await setTimeout(1);

			const failingWrite = t.mock.method(fs, 'mkdirSync', () => {
				throw Object.assign(new Error('EACCES: simulated failure'), {code: 'EACCES'});
			});
			conf.flushSync();
			t.assert.strictEqual(failingWrite.mock.callCount(), 1);
			t.assert.strictEqual(logged.mock.callCount(), 1);
			const loggedText = inspect(logged.mock.calls[0]!.arguments);
			t.assert.ok(loggedText.includes(conf.path));
			t.assert.ok(loggedText.includes('EACCES'));
			t.assert.ok(!loggedText.includes('first-value'));
			t.assert.ok(!loggedText.includes('second-value'));
			t.assert.strictEqual(conf.hasUnwrittenChanges, true);
			t.assert.deepStrictEqual(readEncodedFile(conf.path), {secret: 'first-value'});

			failingWrite.mock.restore();
			await conf.flush();
			t.assert.deepStrictEqual(readEncodedFile(conf.path), {secret: 'second-value'});
		});

		for (const mode of ['async', 'sync'] as const) {
			it(`${mode} mode without encryption - \`flushSync()\` writes a change that waits for \`writeTimeout\` before it returns`, async () => {
				const conf = new Conf({cwd: createTempDirectory(), mode, writeTimeout: 60_000});
				await conf.load();

				conf.set('count', 1);
				await until(() => !conf.hasUnwrittenChanges);

				// Waits for `writeTimeout`
				conf.set('count', 2);
				assert.strictEqual(conf.hasUnwrittenChanges, true);

				conf.flushSync();
				assert.deepStrictEqual(readPlainFile(conf.path), {count: 2});
				assert.strictEqual(conf.hasUnwrittenChanges, false);

				// Stops the `writeTimeout` timer, which `flushSync()` leaves running in async mode
				if (mode === 'async') {
					conf.writeToDisk();
				}
			});
		}

		it('sync mode - a failed `flushSync()` is logged and does not throw', (t: TestContext) => {
			const logged = t.mock.method(console, 'error', () => {});
			const conf = new Conf({cwd: createTempDirectory(), writeTimeout: 60_000});

			conf.set('count', 1);
			// Waits for `writeTimeout`
			conf.set('count', 2);

			const failingWrite = t.mock.method(fs, 'mkdirSync', () => {
				throw Object.assign(new Error('EACCES: simulated failure'), {code: 'EACCES'});
			});
			conf.flushSync();
			t.assert.strictEqual(logged.mock.callCount(), 1);
			t.assert.ok(inspect(logged.mock.calls[0]!.arguments).includes('EACCES'));
			t.assert.strictEqual(conf.hasUnwrittenChanges, true);
			t.assert.deepStrictEqual(readPlainFile(conf.path), {count: 1});

			failingWrite.mock.restore();
			conf.flushSync();
			t.assert.strictEqual(logged.mock.callCount(), 1);
			t.assert.strictEqual(conf.hasUnwrittenChanges, false);
			t.assert.deepStrictEqual(readPlainFile(conf.path), {count: 2});
		});

		it('`flushSync()` writes nothing before `load()` and nothing inside a migration, whose changes are written when the load finishes', async () => {
			const cwd = createTempDirectory();
			const configPath = path.join(cwd, 'config.json');
			const original = JSON.stringify({legacy: 'value'});
			fs.writeFileSync(configPath, original);
			let fileInsideMigration: string | undefined;

			const conf = new Conf<Record<string, unknown>>({
				cwd,
				mode: 'async',
				projectVersion: '1.0.0',
				migrations: {
					'1.0.0'(store) {
						store.set('migrated', true);
						store.flushSync();
						fileInsideMigration = fs.readFileSync(configPath, 'utf8');
					},
				},
			});

			conf.flushSync();
			assert.strictEqual(fs.readFileSync(configPath, 'utf8'), original);

			await conf.load();
			assert.strictEqual(fileInsideMigration, original);

			await conf.flush();
			assert.deepStrictEqual(readPlainFile(configPath), {legacy: 'value', migrated: true, __internal__: {migrations: {version: '1.0.0'}}});
		});

		it('a change made behind a write in flight is encrypted ahead, also when it does not wait for `writeTimeout`', async (t: TestContext) => {
			// Nothing is held back: `calls` only records what was encrypted
			const held = createHeldEncryption();
			held.releaseAll();
			const conf = new Conf({cwd: createTempDirectory(), encryption: held.encryption, writeTimeout: 60_000});
			await conf.load();
			// Installed after the load, which creates the directory of a missing file itself
			const mkdir = holdFirstMkdir(t);

			conf.set('count', 1);
			await until(() => mkdir.callCount() === 1);

			// Stops the `writeTimeout` timer, so the next change is requested at once, behind the write of 1 that is in flight
			conf.writeToDisk();
			conf.set('count', 2);
			// One turn of the event loop, in which the waiting change is encrypted
			await setTimeout(1);
			t.assert.deepStrictEqual(held.calls.map(call => JSON.parse(call.data) as unknown), [{count: 1}, {count: 2}]);
			t.assert.strictEqual(mkdir.callCount(), 1);

			conf.flushSync();
			t.assert.deepStrictEqual(readEncodedFile(conf.path), {count: 2});

			// The write of 1 lands on top, and the write behind it puts the latest data back
			mkdir.release();
			await until(() => mkdir.callCount() === 2 && !conf.hasUnwrittenChanges);
			t.assert.deepStrictEqual(readEncodedFile(conf.path), {count: 2});
			t.assert.strictEqual(held.calls.length, 2);

			// Stops the `writeTimeout` timer
			conf.writeToDisk();
		});

		it('a write that waited for an encryption ahead that failed encrypts the latest data itself and logs nothing', async (t: TestContext) => {
			const logged = t.mock.method(console, 'error', () => {});
			const held = createHeldEncryption();
			const conf = new Conf({cwd: createTempDirectory(), encryption: held.encryption, writeTimeout: 60_000});
			await conf.load();

			conf.set('count', 1);
			held.calls[0]!.release();
			await until(() => !conf.hasUnwrittenChanges);

			// Encrypted ahead, and that encryption stays held
			conf.set('count', 2);
			await until(() => held.calls.length === 2);

			conf.set('count', 3);
			const flushing = conf.flush();
			held.calls[1]!.fail(new Error('encryption failed'));
			held.releaseAll();
			await flushing;

			t.assert.deepStrictEqual(held.calls.map(call => JSON.parse(call.data) as unknown), [{count: 1}, {count: 2}, {count: 3}]);
			t.assert.strictEqual(logged.mock.callCount(), 0);
			t.assert.strictEqual(conf.hasUnwrittenChanges, false);
			t.assert.deepStrictEqual(readEncodedFile(conf.path), {count: 3});
		});

		// Holds every `fs.promises.mkdir` call from now on, so that each background write can be let through or failed on its own
		const holdEveryMkdir = (t: TestContext) => {
			const realMkdir = fs.promises.mkdir;
			const calls: Array<PromiseWithResolvers<void>> = [];
			t.mock.method(fs.promises, 'mkdir', async (...arguments_: Parameters<typeof realMkdir>) => {
				const held = Promise.withResolvers<void>();
				calls.push(held);
				await held.promise;
				return realMkdir(...arguments_);
			});

			return calls;
		};

		it('`flushSync()` writes a change whose own write is still in flight', async (t: TestContext) => {
			const held = createHeldEncryption();
			held.releaseAll();
			const conf = new Conf({cwd: createTempDirectory(), encryption: held.encryption, writeTimeout: 60_000});
			await conf.load();
			const mkdirs = holdEveryMkdir(t);

			// The first change after an idle time is written at once. Its ciphertext is ready, and the file write is held.
			conf.set('count', 1);
			await until(() => mkdirs.length === 1);
			t.assert.strictEqual(fs.existsSync(conf.path), false);

			conf.flushSync();
			t.assert.deepStrictEqual(readEncodedFile(conf.path), {count: 1});
			t.assert.strictEqual(conf.hasUnwrittenChanges, false);

			mkdirs[0]!.resolve();
			await conf.flush();
			t.assert.deepStrictEqual(readEncodedFile(conf.path), {count: 1});
			t.assert.strictEqual(held.calls.length, 1);

			// Stops the `writeTimeout` timer
			conf.writeToDisk();
		});

		it('`flushSync()` before anything is encrypted writes nothing and logs nothing', async (t: TestContext) => {
			const logged = t.mock.method(console, 'error', () => {});
			const held = createHeldEncryption();
			const conf = new Conf({cwd: createTempDirectory(), encryption: held.encryption, writeTimeout: 60_000});
			await conf.load();

			conf.set('count', 1);
			conf.flushSync();
			t.assert.strictEqual(fs.existsSync(conf.path), false);
			t.assert.strictEqual(conf.hasUnwrittenChanges, true);
			t.assert.strictEqual(logged.mock.callCount(), 0);

			held.releaseAll();
			await conf.flush();
			t.assert.deepStrictEqual(readEncodedFile(conf.path), {count: 1});

			// Stops the `writeTimeout` timer, which a `flush()` that only waits for the write in flight leaves running
			conf.writeToDisk();
		});

		// The app calls `flushSync()` once per window when the session ends
		for (const kind of ['encrypted', 'plain async', 'sync'] as const) {
			it(`${kind} store - repeated \`flushSync()\` calls write a change once, and a store with nothing unwritten is not written`, async (t: TestContext) => {
				const kindOptions = {encrypted: {encryption}, 'plain async': {mode: 'async'}, sync: {}} as const;
				const conf = new Conf({cwd: createTempDirectory(), writeTimeout: 60_000, ...kindOptions[kind]});
				await conf.load();
				const syncWrites = t.mock.method(fs, 'mkdirSync');

				// Nothing was ever changed
				conf.flushSync();
				conf.flushSync();
				t.assert.strictEqual(syncWrites.mock.callCount(), 0);
				t.assert.strictEqual(fs.existsSync(conf.path), false);

				conf.set('count', 1);
				await until(() => !conf.hasUnwrittenChanges);
				// Waits for `writeTimeout`
				conf.set('count', 2);
				await setTimeout(1);
				const writesBefore = syncWrites.mock.callCount();

				conf.flushSync();
				conf.flushSync();
				conf.flushSync();
				t.assert.strictEqual(syncWrites.mock.callCount(), writesBefore + 1);
				t.assert.strictEqual(conf.hasUnwrittenChanges, false);

				// Stops the `writeTimeout` timer
				conf.writeToDisk();
			});
		}

		for (const outcome of ['succeeds', 'fails'] as const) {
			it(`a change made while an encryption ahead runs is encrypted after it, one at a time, also when that one ${outcome}`, async (t: TestContext) => {
				const logged = t.mock.method(console, 'error', () => {});
				const held = createHeldEncryption();
				const conf = new Conf({cwd: createTempDirectory(), encryption: held.encryption, writeTimeout: 60_000});
				await conf.load();

				conf.set('count', 1);
				held.calls[0]!.release();
				await until(() => !conf.hasUnwrittenChanges);

				conf.set('count', 2);
				await until(() => held.calls.length === 2);
				conf.set('count', 3);
				await setTimeout(1);
				// The encryption of 2 is still running: no second one beside it
				t.assert.strictEqual(held.calls.length, 2);

				if (outcome === 'succeeds') {
					held.calls[1]!.release();
				} else {
					held.calls[1]!.fail(new Error('encryption failed'));
				}

				// Without any `flush()`
				await until(() => held.calls.length === 3);
				held.calls[2]!.release();
				await setTimeout(1);

				conf.flushSync();
				t.assert.deepStrictEqual(readEncodedFile(conf.path), {count: 3});
				t.assert.strictEqual(conf.hasUnwrittenChanges, false);
				t.assert.strictEqual(held.calls.length, 3);
				t.assert.strictEqual(logged.mock.callCount(), 0);

				// Stops the `writeTimeout` timer
				conf.writeToDisk();
			});
		}

		it('a write waits for the encryption that runs, and `flushSync()` can write its result while the write goes on', async () => {
			const held = createHeldEncryption();
			const conf = new Conf({cwd: createTempDirectory(), encryption: held.encryption, writeTimeout: 60_000});
			await conf.load();

			conf.set('count', 1);
			held.calls[0]!.release();
			await until(() => !conf.hasUnwrittenChanges);

			// Encrypted ahead, and that encryption stays held
			conf.set('count', 2);
			await until(() => held.calls.length === 2);
			conf.set('count', 3);
			const flushing = conf.flush();
			await setTimeout(1);
			assert.strictEqual(held.calls.length, 2);

			held.calls[1]!.release();
			await until(() => held.calls.length === 3);
			// The encryption of 3 is running, that of 2 is done
			conf.flushSync();
			assert.deepStrictEqual(readEncodedFile(conf.path), {count: 2});
			assert.strictEqual(conf.hasUnwrittenChanges, true);

			held.calls[2]!.release();
			await flushing;
			assert.strictEqual(held.calls.length, 3);
			assert.strictEqual(conf.hasUnwrittenChanges, false);
			assert.deepStrictEqual(readEncodedFile(conf.path), {count: 3});
		});

		it('every `flushSync()` puts the newest data on disk, also after an older write in flight has landed on top of it', async (t: TestContext) => {
			const held = createHeldEncryption();
			held.releaseAll();
			const conf = new Conf({cwd: createTempDirectory(), encryption: held.encryption, writeTimeout: 60_000});
			await conf.load();
			const mkdirs = holdEveryMkdir(t);

			conf.set('count', 1);
			await until(() => mkdirs.length === 1);

			conf.set('count', 2);
			await setTimeout(1);
			conf.flushSync();
			t.assert.deepStrictEqual(readEncodedFile(conf.path), {count: 2});

			conf.set('count', 3);
			await setTimeout(1);
			conf.flushSync();
			t.assert.deepStrictEqual(readEncodedFile(conf.path), {count: 3});

			// The write of 1 lands on top, and the write that repairs that is held
			mkdirs[0]!.resolve();
			await until(() => mkdirs.length === 2);
			t.assert.deepStrictEqual(readEncodedFile(conf.path), {count: 1});
			t.assert.strictEqual(conf.hasUnwrittenChanges, true);

			conf.flushSync();
			t.assert.deepStrictEqual(readEncodedFile(conf.path), {count: 3});
			t.assert.strictEqual(conf.hasUnwrittenChanges, false);

			mkdirs[1]!.resolve();
			await conf.flush();
			t.assert.deepStrictEqual(readEncodedFile(conf.path), {count: 3});
			t.assert.strictEqual(conf.hasUnwrittenChanges, false);
			t.assert.strictEqual(held.calls.length, 3);

			// Stops the `writeTimeout` timer
			conf.writeToDisk();
		});

		it('an older write in flight that fails after `flushSync()` leaves the newest data on disk and the store clean', async (t: TestContext) => {
			const logged = t.mock.method(console, 'error', () => {});
			const held = createHeldEncryption();
			held.releaseAll();
			const conf = new Conf({cwd: createTempDirectory(), encryption: held.encryption, writeTimeout: 60_000});
			await conf.load();
			const mkdirs = holdEveryMkdir(t);

			conf.set('count', 1);
			await until(() => mkdirs.length === 1);
			conf.set('count', 2);
			await setTimeout(1);
			conf.flushSync();

			mkdirs[0]!.reject(new Error('EACCES: simulated failure'));
			await until(() => logged.mock.callCount() === 1);
			// Time for the queued write, which has nothing to do
			await setTimeout(10);
			t.assert.strictEqual(mkdirs.length, 1);
			t.assert.deepStrictEqual(readEncodedFile(conf.path), {count: 2});
			t.assert.strictEqual(conf.hasUnwrittenChanges, false);

			// Stops the `writeTimeout` timer
			conf.writeToDisk();
		});

		it('when the write that repairs an overtaken `flushSync()` fails, the next `flushSync()` writes the newest data again', async (t: TestContext) => {
			const logged = t.mock.method(console, 'error', () => {});
			const held = createHeldEncryption();
			held.releaseAll();
			const conf = new Conf({cwd: createTempDirectory(), encryption: held.encryption, writeTimeout: 60_000});
			await conf.load();
			const mkdirs = holdEveryMkdir(t);

			conf.set('count', 1);
			await until(() => mkdirs.length === 1);
			conf.set('count', 2);
			await setTimeout(1);
			conf.flushSync();

			mkdirs[0]!.resolve();
			await until(() => mkdirs.length === 2);
			mkdirs[1]!.reject(new Error('EACCES: simulated failure'));
			await until(() => logged.mock.callCount() === 1);
			t.assert.deepStrictEqual(readEncodedFile(conf.path), {count: 1});
			t.assert.strictEqual(conf.hasUnwrittenChanges, true);

			conf.flushSync();
			t.assert.deepStrictEqual(readEncodedFile(conf.path), {count: 2});
			t.assert.strictEqual(conf.hasUnwrittenChanges, false);
			t.assert.strictEqual(held.calls.length, 2);

			// Stops the `writeTimeout` timer
			conf.writeToDisk();
		});

		it('a change that `flushSync()` could not write is written when `writeTimeout` ends', async () => {
			const held = createHeldEncryption();
			const conf = new Conf({cwd: createTempDirectory(), encryption: held.encryption, writeTimeout: 1000});
			await conf.load();

			// 1 is written at once, 2 waits for `writeTimeout`
			conf.set('count', 1);
			conf.set('count', 2);
			held.calls[0]!.release();
			await until(() => held.calls.length === 2 && fs.existsSync(conf.path));
			await setTimeout(10);

			// The encryption of 2 is still running
			conf.flushSync();
			assert.deepStrictEqual(readEncodedFile(conf.path), {count: 1});
			assert.strictEqual(conf.hasUnwrittenChanges, true);

			// No `flush()` and no further change: only the timer can bring 2 to the disk
			held.releaseAll();
			await until(() => !conf.hasUnwrittenChanges);
			assert.deepStrictEqual(readEncodedFile(conf.path), {count: 2});
		});
	});
});

describe('A failed read or decryption is retried once', () => {
	const modes = ['sync', 'async'] as const;
	// Taken before any test replaces `fs.readFileSync`
	const realReadFileSync = fs.readFileSync;
	const encode = (data: string): Buffer => Buffer.from(Buffer.from(data).toString('base64'));
	const decode = (data: Buffer): string => Buffer.from(data.toString(), 'base64').toString();
	const fileError = (code: string): NodeJS.ErrnoException => Object.assign(new Error(`${code}: simulated failure`), {code});

	// Fails the first `failures` reads of `filePath` with `error`. Every later read reaches the real file system. `count()` is the number of reads of `filePath`.
	const interceptReads = (t: TestContext, mode: 'sync' | 'async', filePath: string, failures: number, error: Error) => {
		let reads = 0;
		const shouldFail = (file: unknown): boolean => {
			if (file !== filePath) {
				return false;
			}

			reads++;
			return reads <= failures;
		};

		if (mode === 'sync') {
			const original = fs.readFileSync;
			t.mock.method(fs, 'readFileSync', ((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
				if (shouldFail(file)) {
					throw error;
				}

				return Reflect.apply(original, fs, [file, ...rest]) as unknown;
			}) as typeof fs.readFileSync);
		} else {
			const original = fs.promises.readFile;
			t.mock.method(fs.promises, 'readFile', (async (file: unknown, ...rest: unknown[]) => {
				if (shouldFail(file)) {
					throw error;
				}

				return Reflect.apply(original, fs.promises, [file, ...rest]) as unknown;
			}) as typeof fs.promises.readFile);
		}

		return {count: (): number => reads};
	};

	// Encryption that counts its decryptions. The first `failures` of them reject with `error`.
	const createCountingEncryption = (failures: number, error: Error, decrypted = decode) => {
		let decryptions = 0;

		return {
			count: (): number => decryptions,
			encryption: {
				encrypt: async (data: string) => encode(data),
				async decrypt(data: Buffer): Promise<string> {
					decryptions++;

					if (decryptions <= failures) {
						throw error;
					}

					return decrypted(data);
				},
			},
		};
	};

	it('async mode - a read that fails once with `EBUSY` is retried, and `load()` resolves with the data', async (t: TestContext) => {
		const cwd = createTempDirectory();
		const conf = new Conf({cwd, mode: 'async'});
		fs.writeFileSync(conf.path, JSON.stringify({foo: 'bar'}));
		const reads = interceptReads(t, 'async', conf.path, 1, fileError('EBUSY'));

		await conf.load();

		t.assert.strictEqual(conf.get('foo'), 'bar');
		t.assert.strictEqual(reads.count(), 2);
	});

	it('sync mode - a read that fails once with `EBUSY` is retried, and the constructor returns with the data', (t: TestContext) => {
		const cwd = createTempDirectory();
		const configPath = path.join(cwd, 'config.json');
		fs.writeFileSync(configPath, JSON.stringify({foo: 'bar'}));
		const reads = interceptReads(t, 'sync', configPath, 1, fileError('EBUSY'));

		const conf = new Conf({cwd});

		t.assert.strictEqual(conf.get('foo'), 'bar');
		t.assert.strictEqual(reads.count(), 2);
	});

	it('a decryption that rejects once is retried, and `load()` resolves with the data', async (t: TestContext) => {
		const cwd = createTempDirectory();
		const counting = createCountingEncryption(1, new Error('keychain is locked'));
		const conf = new Conf({cwd, encryption: counting.encryption});
		fs.writeFileSync(conf.path, encode(JSON.stringify({foo: 'bar'})));

		await conf.load();

		t.assert.strictEqual(conf.get('foo'), 'bar');
		t.assert.strictEqual(counting.count(), 2);
	});

	it('a decryption that always rejects is tried twice, then `load()` rejects with the same error and the file is untouched', async (t: TestContext) => {
		const cwd = createTempDirectory();
		const failure = new Error('cannot decrypt');
		const counting = createCountingEncryption(Infinity, failure);
		const conf = new Conf({cwd, defaults: {foo: 'bar'}, encryption: counting.encryption});
		fs.writeFileSync(conf.path, 'not decryptable');

		await t.assert.rejects(conf.load(), (error: unknown) => error === failure);
		await conf.flush();

		t.assert.strictEqual(counting.count(), 2);
		t.assert.strictEqual(fs.readFileSync(conf.path, 'utf8'), 'not decryptable');
	});

	it('`clearInvalidConfig` - a decryption that always rejects clears the store, after two tries', async (t: TestContext) => {
		const cwd = createTempDirectory();
		const counting = createCountingEncryption(Infinity, new Error('cannot decrypt'));
		const conf = new Conf({
			cwd,
			defaults: {foo: 'bar'},
			clearInvalidConfig: true,
			encryption: counting.encryption,
		});
		fs.writeFileSync(conf.path, 'not decryptable');

		await conf.load();

		t.assert.deepStrictEqual(conf.store, createNullProtoObject({foo: 'bar'}));
		t.assert.strictEqual(counting.count(), 2);
	});

	// Guard: a failed read of the file is not a decryption failure, so nothing is cleared
	for (const mode of modes) {
		it(`${mode} mode - \`clearInvalidConfig\` does not clear a file that cannot be read (\`EACCES\`): the error is passed on and the file is untouched`, async (t: TestContext) => {
			const cwd = createTempDirectory();
			const configPath = path.join(cwd, 'config.json');
			fs.writeFileSync(configPath, JSON.stringify({foo: 'bar'}));
			const failure = fileError('EACCES');
			interceptReads(t, mode, configPath, Infinity, failure);

			// Sync mode fails in the constructor, async mode in `load()`
			let conf: Conf<{unicorn: boolean}> | undefined;
			const options = {
				cwd,
				mode,
				defaults: {unicorn: true},
				clearInvalidConfig: true,
			};
			const open = async (): Promise<void> => {
				const created = new Conf(options);
				conf = created;
				await created.load();
			};

			await t.assert.rejects(open(), (error: unknown) => error === failure);
			await conf?.flush();

			// The sync read is intercepted for this path, so the file is read through the real function
			t.assert.strictEqual(realReadFileSync(configPath, 'utf8'), JSON.stringify({foo: 'bar'}));
		});
	}

	// Guard: only the read and the decryption are tried again
	it('a decrypted text that is not JSON is not retried: it is decrypted once, then cleared under `clearInvalidConfig`', async (t: TestContext) => {
		const cwd = createTempDirectory();
		const counting = createCountingEncryption(0, new Error('unused'), () => '🦄');
		const conf = new Conf({
			cwd,
			defaults: {foo: 'bar'},
			clearInvalidConfig: true,
			encryption: counting.encryption,
		});
		fs.writeFileSync(conf.path, 'encrypted');

		await conf.load();

		t.assert.deepStrictEqual(conf.store, createNullProtoObject({foo: 'bar'}));
		t.assert.strictEqual(counting.count(), 1);
	});

	// Reads of `filePath` in order: a given error is thrown, `undefined` reaches the real file system. Later reads reach it as well.
	const interceptReadSequence = (t: TestContext, filePath: string, sequence: Array<Error | undefined>): void => {
		const original = fs.promises.readFile;
		let reads = 0;

		t.mock.method(fs.promises, 'readFile', (async (file: unknown, ...rest: unknown[]) => {
			const error = file === filePath ? sequence[reads++] : undefined;

			if (error) {
				throw error;
			}

			return Reflect.apply(original, fs.promises, [file, ...rest]) as unknown;
		}) as typeof fs.promises.readFile);
	};

	it('`load()` rejects with the error of the second try, not the first', async (t: TestContext) => {
		const cwd = createTempDirectory();
		const conf = new Conf({cwd, mode: 'async'});
		fs.writeFileSync(conf.path, JSON.stringify({foo: 'bar'}));
		const second = fileError('EIO');
		interceptReadSequence(t, conf.path, [fileError('EBUSY'), second]);

		await t.assert.rejects(conf.load(), (error: unknown) => error === second);
	});

	it('`clearInvalidConfig` - a decryption that fails, then a read that fails on the second try, is not cleared: the read error is passed on', async (t: TestContext) => {
		const cwd = createTempDirectory();
		const counting = createCountingEncryption(Infinity, new Error('keychain is locked'));
		const conf = new Conf({
			cwd,
			defaults: {foo: 'bar'},
			clearInvalidConfig: true,
			encryption: counting.encryption,
		});
		fs.writeFileSync(conf.path, 'not decryptable');
		const second = fileError('EACCES');
		interceptReadSequence(t, conf.path, [undefined, second]);

		await t.assert.rejects(conf.load(), (error: unknown) => error === second);
		await conf.flush();

		t.assert.strictEqual(counting.count(), 1);
		t.assert.strictEqual(fs.readFileSync(conf.path, 'utf8'), 'not decryptable');
	});

	it('`clearInvalidConfig` - a read that failed on the first try, then a decryption that fails on the second, is cleared', async (t: TestContext) => {
		const cwd = createTempDirectory();
		const counting = createCountingEncryption(Infinity, new Error('cannot decrypt'));
		const conf = new Conf({
			cwd,
			defaults: {foo: 'bar'},
			clearInvalidConfig: true,
			encryption: counting.encryption,
		});
		fs.writeFileSync(conf.path, 'not decryptable');
		interceptReadSequence(t, conf.path, [fileError('EBUSY')]);

		await conf.load();

		t.assert.deepStrictEqual(conf.store, createNullProtoObject({foo: 'bar'}));
		t.assert.strictEqual(counting.count(), 1);
	});

	// A missing file is a new store, not a failure to try again
	for (const mode of modes) {
		it(`${mode} mode - a missing file is read once and gives the defaults`, async (t: TestContext) => {
			const cwd = createTempDirectory();
			const configPath = path.join(cwd, 'config.json');
			const reads = interceptReads(t, mode, configPath, 0, fileError('EBUSY'));
			const conf = new Conf({cwd, mode, defaults: {foo: 'bar'}});

			await conf.load();

			t.assert.strictEqual(conf.get('foo'), 'bar');
			t.assert.strictEqual(reads.count(), 1);
		});
	}

	it('a read that fails once and then finds no file gives the defaults', async (t: TestContext) => {
		const cwd = createTempDirectory();
		const conf = new Conf({cwd, mode: 'async', defaults: {foo: 'bar'}});
		interceptReadSequence(t, conf.path, [fileError('EBUSY')]);

		await conf.load();

		t.assert.strictEqual(conf.get('foo'), 'bar');
	});

	it('a decryption that resolves with nothing is not tried again: it is decrypted once, and `load()` rejects with the parse error', async (t: TestContext) => {
		const cwd = createTempDirectory();
		const counting = createCountingEncryption(0, new Error('unused'), () => undefined as unknown as string);
		const conf = new Conf({cwd, encryption: counting.encryption});
		fs.writeFileSync(conf.path, 'encrypted');

		await t.assert.rejects(conf.load(), SyntaxError);

		t.assert.strictEqual(counting.count(), 1);
	});

	// `onLoadFailure` keeps the app running: a store whose load failed is reset as a new store, then the callback hears of the error.
	describe('`onLoadFailure`', () => {
		const readJson = (filePath: string): unknown => JSON.parse(realReadFileSync(filePath, 'utf8'));
		const writeFailure = (t: TestContext) => t.mock.method(fs, 'mkdirSync', () => {
			throw fileError('EACCES');
		});

		// What `console.error` was called with, as text
		const loggedText = (logged: {mock: {calls: Array<{arguments: unknown[]}>}}): string => inspect(logged.mock.calls.map(call => call.arguments));

		it('async mode - a read that fails on both tries resets the store to the defaults, and the callback gets the error once', async (t: TestContext) => {
			const cwd = createTempDirectory();
			const failures: unknown[] = [];
			const conf = new Conf({
				cwd,
				mode: 'async',
				defaults: {foo: 'bar'},
				onLoadFailure(error) {
					failures.push(error);
				},
			});
			fs.writeFileSync(conf.path, JSON.stringify({foo: 'old', extra: 1}));
			const second = fileError('EIO');
			interceptReadSequence(t, conf.path, [fileError('EBUSY'), second]);

			await conf.load();
			await conf.whenLoaded;
			await conf.flush();

			t.assert.strictEqual(conf.isLoaded, true);
			t.assert.deepStrictEqual(conf.store, createNullProtoObject({foo: 'bar'}));
			t.assert.strictEqual(failures.length, 1);
			t.assert.strictEqual(failures[0], second);
			t.assert.deepStrictEqual(readJson(conf.path), {foo: 'bar'});
		});

		it('a decryption that rejects on both tries resets the store to the defaults, and the callback gets the error once', async (t: TestContext) => {
			const cwd = createTempDirectory();
			const failure = new Error('keychain is locked');
			const counting = createCountingEncryption(Infinity, failure);
			const failures: unknown[] = [];
			const conf = new Conf({
				cwd,
				defaults: {foo: 'bar'},
				encryption: counting.encryption,
				onLoadFailure(error) {
					failures.push(error);
				},
			});
			fs.writeFileSync(conf.path, 'not decryptable');

			await conf.load();
			await conf.flush();

			t.assert.strictEqual(conf.isLoaded, true);
			t.assert.deepStrictEqual(conf.store, createNullProtoObject({foo: 'bar'}));
			t.assert.strictEqual(counting.count(), 2);
			t.assert.strictEqual(failures.length, 1);
			t.assert.strictEqual(failures[0], failure);
			const encoded = fs.readFileSync(conf.path);
			t.assert.deepStrictEqual(JSON.parse(decode(encoded)), {foo: 'bar'});
		});

		for (const mode of modes) {
			it(`${mode} mode - a file that is not JSON resets the store without \`clearInvalidConfig\`, and the callback gets the \`SyntaxError\``, async (t: TestContext) => {
				const cwd = createTempDirectory();
				const failures: unknown[] = [];
				const options = {
					cwd,
					mode,
					defaults: {foo: 'bar'},
					onLoadFailure(error: unknown) {
						failures.push(error);
					},
				};
				fs.writeFileSync(path.join(cwd, 'config.json'), '{not json');

				const conf = new Conf(options);
				await conf.load();
				await conf.flush();

				t.assert.deepStrictEqual(conf.store, createNullProtoObject({foo: 'bar'}));
				t.assert.strictEqual(failures.length, 1);
				t.assert.ok(failures[0] instanceof SyntaxError);
				t.assert.deepStrictEqual(readJson(conf.path), {foo: 'bar'});
			});

			// Guard: `clearInvalidConfig` runs first, and a store it clears did not fail to load
			it(`${mode} mode - \`clearInvalidConfig\` clears a file that is not JSON, and the callback is not called`, async (t: TestContext) => {
				const cwd = createTempDirectory();
				const failures: unknown[] = [];
				fs.writeFileSync(path.join(cwd, 'config.json'), '{not json');

				const conf = new Conf({
					cwd,
					mode,
					defaults: {foo: 'bar'},
					clearInvalidConfig: true,
					onLoadFailure(error) {
						failures.push(error);
					},
				});
				await conf.load();

				t.assert.deepStrictEqual(conf.store, createNullProtoObject({foo: 'bar'}));
				t.assert.deepStrictEqual(failures, []);
			});
		}

		it('async mode - a migration that throws resets the store as a new one: no migration runs again, the version is the project version, `initMigration` runs once', async (t: TestContext) => {
			const cwd = createTempDirectory();
			const calls: string[] = [];
			const boom = new Error('boom');
			const failures: unknown[] = [];
			const conf = new Conf({
				cwd,
				mode: 'async',
				projectVersion: '1.0.0',
				defaults: {foo: 'bar'},
				migrations: {
					'0.9.0'(store) {
						calls.push('0.9.0');
						store.set('fromFirst', true);
					},
					'1.0.0'() {
						calls.push('1.0.0');
						throw boom;
					},
				},
				initMigration() {
					calls.push('initMigration');
				},
				onLoadFailure(error) {
					failures.push(error);
				},
			});
			fs.writeFileSync(conf.path, JSON.stringify({legacy: 'value', __internal__: {migrations: {version: '0.8.0'}}}));

			await conf.load();
			await conf.flush();

			t.assert.deepStrictEqual(calls, ['0.9.0', '1.0.0', 'initMigration']);
			t.assert.deepStrictEqual(conf.store, createNullProtoObject({foo: 'bar'}));
			t.assert.strictEqual(getMigrationVersion(conf), '1.0.0');
			t.assert.deepStrictEqual(readJson(conf.path), {foo: 'bar', __internal__: {migrations: {version: '1.0.0'}}});
			t.assert.strictEqual(failures.length, 1);
			t.assert.ok(failures[0] instanceof Error);
			t.assert.match(failures[0].message, /^Something went wrong during the migration!/v);
			t.assert.strictEqual(failures[0].cause, boom);
		});

		it('sync mode - a read that fails on both tries gives the defaults and the constructor returns, with the callback called once', (t: TestContext) => {
			const cwd = createTempDirectory();
			const configPath = path.join(cwd, 'config.json');
			const failure = fileError('EIO');
			const failures: unknown[] = [];
			fs.writeFileSync(configPath, JSON.stringify({foo: 'old'}));
			interceptReads(t, 'sync', configPath, 2, failure);

			const conf = new Conf({
				cwd,
				defaults: {foo: 'bar'},
				onLoadFailure(error) {
					failures.push(error);
				},
			});

			t.assert.deepStrictEqual(conf.store, createNullProtoObject({foo: 'bar'}));
			t.assert.deepStrictEqual(failures, [failure]);
			t.assert.deepStrictEqual(readJson(configPath), {foo: 'bar'});
		});

		it('sync mode - a migration that throws gives the defaults and the constructor returns, with the callback called once', (t: TestContext) => {
			const cwd = createTempDirectory();
			const boom = new Error('boom');
			const failures: unknown[] = [];
			fs.writeFileSync(path.join(cwd, 'config.json'), JSON.stringify({legacy: 'value'}));

			const conf = new Conf({
				cwd,
				projectVersion: '1.0.0',
				defaults: {foo: 'bar'},
				migrations: {
					'1.0.0'() {
						throw boom;
					},
				},
				onLoadFailure(error) {
					failures.push(error);
				},
			});

			t.assert.deepStrictEqual(conf.store, createNullProtoObject({foo: 'bar'}));
			t.assert.strictEqual(getMigrationVersion(conf), '1.0.0');
			t.assert.strictEqual(failures.length, 1);
			t.assert.ok(failures[0] instanceof Error);
			t.assert.strictEqual(failures[0].cause, boom);
		});

		// A sync write that fails is logged and never thrown, during the load and after it. The change stays in memory and unwritten.
		it('sync mode - a read and a write that both fail: the constructor returns with the defaults, the failure is logged, and a later `set()` does not throw either', (t: TestContext) => {
			const cwd = createTempDirectory();
			const configPath = path.join(cwd, 'config.json');
			const failure = fileError('EIO');
			const failures: unknown[] = [];
			fs.writeFileSync(configPath, JSON.stringify({foo: 'old'}));
			interceptReads(t, 'sync', configPath, 2, failure);
			writeFailure(t);
			const logged = t.mock.method(console, 'error', () => {});

			const conf = new Conf({
				cwd,
				defaults: {foo: 'bar'},
				onLoadFailure(error) {
					failures.push(error);
				},
			});

			t.assert.deepStrictEqual(conf.store, createNullProtoObject({foo: 'bar'}));
			t.assert.deepStrictEqual(failures, [failure]);
			t.assert.strictEqual(logged.mock.callCount(), 1);
			t.assert.ok(loggedText(logged).includes('EACCES'));
			t.assert.strictEqual(conf.hasUnwrittenChanges, true);

			// Neither call throws: a throw fails the test
			conf.set('foo', 'changed');
			t.assert.strictEqual(conf.get('foo'), 'changed');
			t.assert.strictEqual(logged.mock.callCount(), 2);

			conf.writeToDisk();
			t.assert.strictEqual(logged.mock.callCount(), 3);
			t.assert.strictEqual(conf.hasUnwrittenChanges, true);
		});

		it('sync mode - a readable file whose migrations cannot be written is not reset: the migrated data is served, the failure is logged, and a later `set()` does not throw', (t: TestContext) => {
			const cwd = createTempDirectory();
			const failures: unknown[] = [];
			fs.writeFileSync(path.join(cwd, 'config.json'), JSON.stringify({legacy: 'value'}));
			writeFailure(t);
			const logged = t.mock.method(console, 'error', () => {});

			const conf = new Conf({
				cwd,
				projectVersion: '1.0.0',
				migrations: {
					'1.0.0'(store) {
						store.set('migrated', true);
					},
				},
				onLoadFailure(error) {
					failures.push(error);
				},
			});

			t.assert.strictEqual(conf.get('migrated'), true);
			t.assert.strictEqual(conf.get('legacy'), 'value');
			t.assert.deepStrictEqual(failures, []);
			t.assert.ok(logged.mock.callCount() >= 1);
			t.assert.ok(loggedText(logged).includes('EACCES'));
			t.assert.strictEqual(conf.hasUnwrittenChanges, true);

			const loggedBefore = logged.mock.callCount();
			// Does not throw: a throw fails the test
			conf.set('later', 1);
			t.assert.strictEqual(conf.get('later'), 1);
			t.assert.ok(logged.mock.callCount() > loggedBefore);
		});

		// Guard: without the option nothing changes in sync mode, a write that fails during the constructor throws
		it('sync mode - without the option, a write that fails during the constructor still throws', (t: TestContext) => {
			const cwd = createTempDirectory();
			fs.writeFileSync(path.join(cwd, 'config.json'), JSON.stringify({legacy: 'value'}));
			writeFailure(t);

			t.assert.throws(() => new Conf({
				cwd,
				projectVersion: '1.0.0',
				migrations: {
					'1.0.0'(store) {
						store.set('migrated', true);
					},
				},
			}), {code: 'EACCES'});
		});

		// A reset that fails is a bug in `defaults`, the schema or `initMigration`, never a disk error. The file stays as it was.
		for (const mode of modes) {
			it(`${mode} mode - a reset that fails passes its error on, does not call the callback, and leaves the file untouched, also the migrations that had completed`, async (t: TestContext) => {
				const cwd = createTempDirectory();
				const configPath = path.join(cwd, 'config.json');
				const original = JSON.stringify({legacy: 'value', __internal__: {migrations: {version: '0.8.0'}}});
				fs.writeFileSync(configPath, original);
				const failures: unknown[] = [];

				const open = async (): Promise<void> => {
					const conf = new Conf({
						cwd,
						mode,
						projectVersion: '1.0.0',
						migrations: {
							'0.9.0'(store) {
								store.set('fromFirst', true);
							},
							'1.0.0'() {
								throw new Error('migration failed');
							},
						},
						initMigration() {
							throw new Error('init failed');
						},
						onLoadFailure(error) {
							failures.push(error);
						},
					});
					await conf.load();
				};

				await t.assert.rejects(open(), {message: /init failed/v});
				t.assert.deepStrictEqual(failures, []);
				t.assert.strictEqual(realReadFileSync(configPath, 'utf8'), original);
			});
		}

		it('async mode - a callback that throws is logged, `load()` still resolves, and the callback sees a loaded store', async (t: TestContext) => {
			const cwd = createTempDirectory();
			const logged = t.mock.method(console, 'error', () => {});
			let isLoadedInside: boolean | undefined;
			const conf = new Conf({
				cwd,
				mode: 'async',
				defaults: {foo: 'bar'},
				onLoadFailure() {
					isLoadedInside = conf.isLoaded;
					throw new Error('callback failed');
				},
			});
			fs.writeFileSync(conf.path, '{not json');

			await conf.load();

			t.assert.strictEqual(isLoadedInside, true);
			t.assert.strictEqual(conf.get('foo'), 'bar');
			t.assert.ok(loggedText(logged).includes('callback failed'));
		});

		it('sync mode - a callback that throws is logged, and the constructor returns', (t: TestContext) => {
			const cwd = createTempDirectory();
			const logged = t.mock.method(console, 'error', () => {});
			fs.writeFileSync(path.join(cwd, 'config.json'), '{not json');

			const conf = new Conf({
				cwd,
				defaults: {foo: 'bar'},
				onLoadFailure() {
					throw new Error('callback failed');
				},
			});

			t.assert.strictEqual(conf.get('foo'), 'bar');
			t.assert.strictEqual(logged.mock.callCount(), 1);
			t.assert.ok(loggedText(logged).includes('callback failed'));
		});

		it('async mode - a callback that does not throw logs nothing', async (t: TestContext) => {
			const cwd = createTempDirectory();
			const logged = t.mock.method(console, 'error', () => {});
			let calls = 0;
			const conf = new Conf({
				cwd,
				mode: 'async',
				defaults: {foo: 'bar'},
				onLoadFailure() {
					calls++;
				},
			});
			fs.writeFileSync(conf.path, '{not json');

			await conf.load();
			await conf.flush();

			t.assert.strictEqual(calls, 1);
			t.assert.strictEqual(logged.mock.callCount(), 0);
		});

		// A reset that failed leaves the old file as it is. A later `flush()` or `writeToDisk()` must not put the half-made reset on top of it,
		// which is what an app's flush on quit would do.
		it('async mode - after a reset that failed, `flush()` and `writeToDisk()` write nothing, and the file stays byte-identical', async (t: TestContext) => {
			const cwd = createTempDirectory();
			const original = JSON.stringify({legacy: 'value', __internal__: {migrations: {version: '0.8.0'}}});
			const conf = new Conf({
				cwd,
				mode: 'async',
				projectVersion: '1.0.0',
				migrations: {
					'0.9.0'(store) {
						store.set('fromFirst', true);
					},
					'1.0.0'() {
						throw new Error('migration failed');
					},
				},
				initMigration() {
					throw new Error('init failed');
				},
				onLoadFailure() {},
			});
			fs.writeFileSync(conf.path, original);

			await t.assert.rejects(conf.load(), {message: /init failed/v});
			await conf.flush();
			conf.writeToDisk();
			await conf.flush();
			// Longer than any `writeTimeout` of a write that was queued behind the load
			await setTimeout(30);

			t.assert.strictEqual(fs.readFileSync(conf.path, 'utf8'), original);
			t.assert.throws(() => conf.get('legacy'), {message: /not loaded/v});
		});

		for (const mode of modes) {
			for (const thrown of [undefined, 'plain string']) {
				it(`${mode} mode - the load throwing ${inspect(thrown)}, which is not an Error, reaches the callback as it is`, async (t: TestContext) => {
					const cwd = createTempDirectory();
					const failures: unknown[] = [];
					fs.writeFileSync(path.join(cwd, 'config.json'), '{}');

					const conf = new Conf({
						cwd,
						mode,
						deserialize() {
							// eslint-disable-next-line @typescript-eslint/only-throw-error -- The case under test is a thrown value that is no Error
							throw thrown;
						},
						onLoadFailure(error) {
							failures.push(error);
						},
					});
					await conf.load();

					t.assert.deepStrictEqual(failures, [thrown]);
				});
			}
		}

		it('async mode - concurrent `load()` calls and a waiting `whenLoaded` share one reset: the callback is called once, and one `change` event follows', async (t: TestContext) => {
			const cwd = createTempDirectory();
			const failures: unknown[] = [];
			const conf = new Conf({
				cwd,
				mode: 'async',
				defaults: {foo: 'bar'},
				onLoadFailure(error) {
					failures.push(error);
				},
			});
			fs.writeFileSync(conf.path, '{not json');
			let changeEvents = 0;
			conf.events.addEventListener('change', () => {
				changeEvents++;
			});
			const waiting = conf.whenLoaded;

			await Promise.all([conf.load(), conf.load()]);
			await conf.load();
			await waiting;
			await conf.flush();

			t.assert.strictEqual(failures.length, 1);
			t.assert.strictEqual(changeEvents, 1);
			t.assert.deepStrictEqual(readJson(conf.path), {foo: 'bar'});
		});

		// The reset data replaces the old file (documented), also when the reset store has nothing to write on its own: no defaults, no migrations
		for (const mode of modes) {
			it(`${mode} mode - a store with no defaults and no migrations still replaces the file that could not be loaded`, async (t: TestContext) => {
				const cwd = createTempDirectory();
				const failures: unknown[] = [];
				fs.writeFileSync(path.join(cwd, 'config.json'), '{not json');

				const conf = new Conf({
					cwd,
					mode,
					onLoadFailure(error) {
						failures.push(error);
					},
				});
				await conf.load();
				await conf.flush();

				t.assert.strictEqual(failures.length, 1);
				t.assert.deepStrictEqual(conf.store, createNullProtoObject({}));
				// A file that still cannot be parsed would fail, and be reported, at every start
				t.assert.deepStrictEqual(readJson(conf.path), {});
			});
		}

		it('sync mode - the writes of the load are held until the constructor has finished, and later writes are made at once', (t: TestContext) => {
			const cwd = createTempDirectory();
			const configPath = path.join(cwd, 'config.json');
			const original = JSON.stringify({legacy: 'value'});
			fs.writeFileSync(configPath, original);
			let fileInsideMigration: string | undefined;
			let isLoadedInsideMigration: boolean | undefined;

			const conf = new Conf({
				cwd,
				projectVersion: '1.0.0',
				migrations: {
					'1.0.0'(store) {
						store.set('migrated', true);
						fileInsideMigration = realReadFileSync(configPath, 'utf8');
						isLoadedInsideMigration = store.isLoaded;
					},
				},
				onLoadFailure() {},
			});

			t.assert.strictEqual(fileInsideMigration, original);
			t.assert.strictEqual(isLoadedInsideMigration, true);
			t.assert.deepStrictEqual(readJson(configPath), {legacy: 'value', migrated: true, __internal__: {migrations: {version: '1.0.0'}}});
			t.assert.strictEqual(conf.hasUnwrittenChanges, false);

			conf.set('later', 1);

			t.assert.deepStrictEqual(readJson(configPath), {
				legacy: 'value',
				migrated: true,
				later: 1,
				__internal__: {migrations: {version: '1.0.0'}},
			});
		});

		// The `writeTimeout` timer is a write too: a throw from it would be an uncaught exception that ends the app
		it('sync mode - a write that the `writeTimeout` timer makes and that fails is logged, not thrown', (t: TestContext) => {
			t.mock.timers.enable({apis: ['setTimeout']});
			const cwd = createTempDirectory();
			fs.writeFileSync(path.join(cwd, 'config.json'), JSON.stringify({foo: 'bar'}));
			const conf = new Conf({
				cwd,
				writeTimeout: 100,
				onLoadFailure() {},
			});
			writeFailure(t);
			const logged = t.mock.method(console, 'error', () => {});

			// Written at once, which fails and starts the timer. The second change waits for it.
			conf.set('count', 1);
			conf.set('count', 2);
			t.assert.strictEqual(logged.mock.callCount(), 1);

			t.mock.timers.tick(100);

			t.assert.strictEqual(logged.mock.callCount(), 2);
			t.assert.ok(loggedText(logged).includes('EACCES'));
			t.assert.strictEqual(conf.hasUnwrittenChanges, true);
			t.assert.strictEqual(conf.get('count'), 2);
			t.mock.timers.reset();
		});

		// A change that is not on disk yet stays in memory: `clearCache()` must not bring back the older file, and the next write retries
		it('sync mode - `clearCache()` keeps a change whose write failed, and `flush()` writes it once the directory is writable again', async (t: TestContext) => {
			if (!canRestrictDirectory) {
				return;
			}

			const cwd = createTempDirectory();
			const configPath = path.join(cwd, 'config.json');
			fs.writeFileSync(configPath, JSON.stringify({a: 1}));
			const conf = new Conf<{a: number}>({cwd, onLoadFailure() {}});
			const restore = makeUnwritable(t, cwd);
			const logged = t.mock.method(console, 'error', () => {});

			conf.set('a', 2);
			t.assert.strictEqual(logged.mock.callCount(), 1);
			t.assert.strictEqual(conf.hasUnwrittenChanges, true);

			conf.clearCache();

			t.assert.strictEqual(conf.get('a'), 2);
			t.assert.strictEqual(conf.hasUnwrittenChanges, true);

			restore();
			await conf.flush();

			t.assert.deepStrictEqual(readJson(configPath), {a: 2});
			t.assert.strictEqual(conf.hasUnwrittenChanges, false);
		});

		// A failed reset passes its error on and leaves the file untouched. A migration that writes inside the load must not break that.
		for (const [name, write] of [
			['`writeToDisk()`', (store: Conf) => {
				store.writeToDisk();
			}],
			['`flush()`', (store: Conf) => {
				store.flush();
			}],
			['`flushSync()`', (store: Conf) => {
				store.flushSync();
			}],
		] as const) {
			it(`sync mode - a migration that calls ${name} and then throws, followed by a failed reset, leaves the file untouched`, (t: TestContext) => {
				const cwd = createTempDirectory();
				const configPath = path.join(cwd, 'config.json');
				const original = JSON.stringify({old: true, __internal__: {migrations: {version: '0.0.1'}}});
				fs.writeFileSync(configPath, original);
				const failures: unknown[] = [];

				// The error of the failed reset reaches the caller, wrapped with the text of a failed migration
				t.assert.throws(() => {
					new Conf({
						cwd,
						projectVersion: '1.0.0',
						migrations: {
							'1.0.0'(store) {
								store.set('a', 1);
								write(store);
								throw new Error('migration failed');
							},
						},
						initMigration() {
							throw new Error('init failed');
						},
						onLoadFailure(error) {
							failures.push(error);
						},
					});
				}, {message: /init failed/v});

				t.assert.strictEqual(realReadFileSync(configPath, 'utf8'), original);
				t.assert.strictEqual(failures.length, 0);
			});
		}

		// Guard: the writes a migration asks for are only held back, so they still reach the disk when the load has finished
		it('sync mode - a migration that calls `writeToDisk()` and `flush()` and succeeds writes nothing inside the load, and its changes are on disk afterwards', (t: TestContext) => {
			const cwd = createTempDirectory();
			const configPath = path.join(cwd, 'config.json');
			const original = JSON.stringify({old: true});
			fs.writeFileSync(configPath, original);
			let fileInsideMigration: string | undefined;

			const conf = new Conf({
				cwd,
				projectVersion: '1.0.0',
				migrations: {
					'1.0.0'(store) {
						store.set('a', 1);
						store.writeToDisk();
						void store.flush();
						fileInsideMigration = realReadFileSync(configPath, 'utf8');
					},
				},
				onLoadFailure() {},
			});

			t.assert.strictEqual(fileInsideMigration, original);
			t.assert.deepStrictEqual(readJson(configPath), {old: true, a: 1, __internal__: {migrations: {version: '1.0.0'}}});
			t.assert.strictEqual(conf.hasUnwrittenChanges, false);
		});

		// Guard: the same for `flushSync()`, which writes at once outside a load
		it('sync mode - a migration that calls `flushSync()` and succeeds writes nothing inside the load, and its changes are on disk afterwards', (t: TestContext) => {
			const cwd = createTempDirectory();
			const configPath = path.join(cwd, 'config.json');
			const original = JSON.stringify({old: true});
			fs.writeFileSync(configPath, original);
			let fileInsideMigration: string | undefined;

			const conf = new Conf({
				cwd,
				projectVersion: '1.0.0',
				migrations: {
					'1.0.0'(store) {
						store.set('a', 1);
						store.flushSync();
						fileInsideMigration = realReadFileSync(configPath, 'utf8');
					},
				},
				onLoadFailure() {},
			});

			t.assert.strictEqual(fileInsideMigration, original);
			t.assert.deepStrictEqual(readJson(configPath), {old: true, a: 1, __internal__: {migrations: {version: '1.0.0'}}});
			t.assert.strictEqual(conf.hasUnwrittenChanges, false);
		});
	});
});

describe('schema repair at load', () => {
	const modes = ['sync', 'async'] as const;
	const readJson = (filePath: string): unknown => JSON.parse(fs.readFileSync(filePath, 'utf8'));
	type Violation = {error: Error; resetKeys: string[] | undefined};

	// Loads a store whose file is `data`, and collects what `onSchemaViolation` gets
	const loadRepaired = async (data: unknown, options: Partial<Options<Record<string, unknown>>>) => {
		const cwd = createTempDirectory();
		const configPath = path.join(cwd, 'config.json');
		fs.writeFileSync(configPath, JSON.stringify(data));
		const violations: Violation[] = [];
		const conf = new Conf({
			cwd,
			onSchemaViolation(violation) {
				violations.push(violation);
			},
			...options,
		});
		await conf.load();
		await conf.flush();

		return {conf, configPath, violations};
	};

	for (const mode of modes) {
		it(`${mode} mode - a top-level property of the wrong type is reset to its default, other keys stay, the file is rewritten, and the callback is called once`, async (t: TestContext) => {
			const {conf, configPath, violations} = await loadRepaired({bad: 'not-a-number', good: 'kept'}, {
				mode,
				schema: {bad: {type: 'number', default: 1}, good: {type: 'string'}},
			});

			t.assert.deepStrictEqual(conf.store, createNullProtoObject({bad: 1, good: 'kept'}));
			t.assert.deepStrictEqual(readJson(configPath), {bad: 1, good: 'kept'});
			t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [['bad']]);
			const error = violations[0]?.error;
			t.assert.ok(error instanceof Error);
			t.assert.match(error.message, /^Config schema violation:/v);
		});
	}

	it('a property of the wrong type without a default is deleted', async (t: TestContext) => {
		const {conf, configPath, violations} = await loadRepaired({bad: 'not-a-number', good: 'kept'}, {
			schema: {bad: {type: 'number'}, good: {type: 'string'}},
		});

		t.assert.deepStrictEqual(conf.store, createNullProtoObject({good: 'kept'}));
		t.assert.deepStrictEqual(readJson(configPath), {good: 'kept'});
		t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [['bad']]);
	});

	it('a nested property is reset to its nested default, and its siblings stay', async (t: TestContext) => {
		const {conf, violations} = await loadRepaired({obj: {x: 5, y: 9}}, {
			schema: {obj: {type: 'object', properties: {x: {type: 'string'}, y: {type: 'number'}}}},
			defaults: {obj: {x: 'd', y: 1}},
		});

		t.assert.deepStrictEqual(conf.get('obj'), {x: 'd', y: 9});
		t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [['obj.x']]);
	});

	it('items that fail inside an array are removed one by one, and the array default is not used', async (t: TestContext) => {
		const {conf, violations} = await loadRepaired({list: ['a', 1, 'b'], other: 1}, {
			schema: {list: {type: 'array', items: {type: 'number'}, default: [0]}},
		});

		t.assert.deepStrictEqual(conf.get('list'), [1]);
		t.assert.strictEqual(conf.get('other'), 1);
		t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [['list[0]', 'list[2]']]);
	});

	for (const mode of modes) {
		it(`${mode} mode - a malformed item is removed from the array, the others stay, the file is rewritten, and defaults are not used`, async (t: TestContext) => {
			const {conf, configPath, violations} = await loadRepaired({list: [{id: 1}, {id: 'x'}, {id: 3}], other: 'kept'}, {
				mode,
				schema: {list: {type: 'array', items: {type: 'object', properties: {id: {type: 'number'}}}}},
				defaults: {list: [{id: 9}]},
			});

			t.assert.deepStrictEqual(conf.get('list'), [{id: 1}, {id: 3}]);
			t.assert.strictEqual(conf.get('other'), 'kept');
			t.assert.deepStrictEqual(readJson(configPath), {list: [{id: 1}, {id: 3}], other: 'kept'});
			t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [['list[1]']]);
		});

		it(`${mode} mode - a malformed item is removed when the array has no default`, async (t: TestContext) => {
			const {conf, configPath, violations} = await loadRepaired({list: [{id: 1}, {id: 'x'}, {id: 3}]}, {
				mode,
				schema: {list: {type: 'array', items: {type: 'object', properties: {id: {type: 'number'}}}}},
			});

			t.assert.deepStrictEqual(conf.get('list'), [{id: 1}, {id: 3}]);
			t.assert.deepStrictEqual(readJson(configPath), {list: [{id: 1}, {id: 3}]});
			t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [['list[1]']]);
		});

		it(`${mode} mode - several malformed items of one array are removed with their original indices in the reset keys`, async (t: TestContext) => {
			const {conf, configPath, violations} = await loadRepaired({list: [{id: 'a'}, {id: 2}, {id: 'b'}]}, {
				mode,
				schema: {list: {type: 'array', items: {type: 'object', properties: {id: {type: 'number'}}}}},
			});

			t.assert.deepStrictEqual(conf.get('list'), [{id: 2}]);
			t.assert.deepStrictEqual(readJson(configPath), {list: [{id: 2}]});
			t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [['list[0]', 'list[2]']]);
		});

		it(`${mode} mode - a bad element of an array inside an array is removed from the inner array, and an unrelated key survives`, async (t: TestContext) => {
			const {conf, configPath, violations} = await loadRepaired({m: [[1], [2, 'x'], [3]], other: 'kept'}, {
				mode,
				schema: {m: {type: 'array', items: {type: 'array', items: {type: 'number'}}}},
			});

			t.assert.deepStrictEqual(conf.get('m'), [[1], [2], [3]]);
			t.assert.strictEqual(conf.get('other'), 'kept');
			t.assert.deepStrictEqual(readJson(configPath), {m: [[1], [2], [3]], other: 'kept'});
			t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [['m[1][1]']]);
		});

		it(`${mode} mode - a bad element of an array in an object in an array is removed from the innermost array`, async (t: TestContext) => {
			const {conf, configPath, violations} = await loadRepaired({list: [{tags: ['a', 5]}]}, {
				mode,
				schema: {
					list: {
						type: 'array',
						items: {type: 'object', properties: {tags: {type: 'array', items: {type: 'string'}}}},
					},
				},
			});

			t.assert.deepStrictEqual(conf.get('list'), [{tags: ['a']}]);
			t.assert.deepStrictEqual(readJson(configPath), {list: [{tags: ['a']}]});
			t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [['list[0].tags[1]']]);
		});

		it(`${mode} mode - an item that misses a required key is removed`, async (t: TestContext) => {
			const {conf, configPath, violations} = await loadRepaired({list: [{id: 1}, {name: 'no id'}, {id: 3}]}, {
				mode,
				schema: {
					list: {
						type: 'array',
						items: {type: 'object', properties: {id: {type: 'number'}, name: {type: 'string'}}, required: ['id']},
					},
				},
			});

			t.assert.deepStrictEqual(conf.get('list'), [{id: 1}, {id: 3}]);
			t.assert.deepStrictEqual(readJson(configPath), {list: [{id: 1}, {id: 3}]});
			t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [['list[1]']]);
		});

		it(`${mode} mode - two errors in one item remove that item once`, async (t: TestContext) => {
			const {conf, violations} = await loadRepaired({list: [{a: 'x', b: 'y'}, {a: 1, b: 2}]}, {
				mode,
				schema: {
					list: {
						type: 'array',
						items: {type: 'object', properties: {a: {type: 'number'}, b: {type: 'number'}}},
					},
				},
			});

			t.assert.deepStrictEqual(conf.get('list'), [{a: 1, b: 2}]);
			t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [['list[0]']]);
		});

		it(`${mode} mode - an error in an element inside a removed item is dropped, and the item is removed`, async (t: TestContext) => {
			// `outer[0]` fails on `name`, and `outer[0].inner[1]` fails too: only the outer item is removed and reported
			const {conf, violations} = await loadRepaired({outer: [{name: 1, inner: [1, 'x']}, {name: 'b', inner: [2]}]}, {
				mode,
				schema: {
					outer: {
						type: 'array',
						items: {
							type: 'object',
							properties: {name: {type: 'string'}, inner: {type: 'array', items: {type: 'number'}}},
						},
					},
				},
			});

			t.assert.deepStrictEqual(conf.get('outer'), [{name: 'b', inner: [2]}]);
			t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [['outer[0]']]);
		});

		// Guard: an error on the array itself resets that array like any property
		it(`${mode} mode - an array that fails \`maxItems\` is reset to its own default`, async (t: TestContext) => {
			const {conf, configPath, violations} = await loadRepaired({list: [1, 2, 3], other: 'kept'}, {
				mode,
				schema: {
					list: {
						type: 'array',
						items: {type: 'number'},
						maxItems: 2,
						default: [0],
					},
				},
			});

			t.assert.deepStrictEqual(conf.get('list'), [0]);
			t.assert.strictEqual(conf.get('other'), 'kept');
			t.assert.deepStrictEqual(readJson(configPath), {list: [0], other: 'kept'});
			t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [['list']]);
		});

		it(`${mode} mode - an array that fails \`maxItems\` is deleted when it has no default`, async (t: TestContext) => {
			const {conf, configPath, violations} = await loadRepaired({list: [1, 2, 3], other: 'kept'}, {
				mode,
				schema: {list: {type: 'array', items: {type: 'number'}, maxItems: 2}},
			});

			t.assert.deepStrictEqual(conf.store, createNullProtoObject({other: 'kept'}));
			t.assert.deepStrictEqual(readJson(configPath), {other: 'kept'});
			t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [['list']]);
		});
	}

	it('an error in an array inside an array item removes only the bad element of the inner array', async (t: TestContext) => {
		const {conf, violations} = await loadRepaired({outer: [{name: 'a', inner: [1, 'x']}, {name: 'b', inner: [2]}]}, {
			schema: {
				outer: {
					type: 'array',
					items: {
						type: 'object',
						properties: {name: {type: 'string'}, inner: {type: 'array', items: {type: 'number'}}},
					},
				},
			},
		});

		t.assert.deepStrictEqual(conf.get('outer'), [{name: 'a', inner: [1]}, {name: 'b', inner: [2]}]);
		t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [['outer[0].inner[1]']]);
	});

	for (const mode of modes) {
		// Guard: the check of the defaults works on a copy, the objects the caller passed in stay as they were
		it(`${mode} mode - a malformed item of a \`defaults\` array fails the load, and the caller's \`defaults\` object stays as passed`, async (t: TestContext) => {
			const defaults = {list: [1, 'x', 3]};
			const original = structuredClone(defaults);

			await t.assert.rejects(loadRepaired({other: 'kept'}, {
				mode,
				schema: {list: {type: 'array', items: {type: 'number'}}},
				defaults,
			}), {message: 'Config schema violation: `list/1` must be number'});
			t.assert.deepStrictEqual(defaults, original);
		});

		it(`${mode} mode - a malformed item of a nested \`defaults\` array fails the load, and the caller's \`defaults\` object stays as passed`, async (t: TestContext) => {
			const defaults = {obj: {list: [1, 'x', 3]}};
			const original = structuredClone(defaults);

			await t.assert.rejects(loadRepaired({other: 'kept'}, {
				mode,
				schema: {
					obj: {
						type: 'object',
						properties: {list: {type: 'array', items: {type: 'number'}}},
					},
				},
				defaults,
			}), {message: 'Config schema violation: `obj/list/1` must be number'});
			t.assert.deepStrictEqual(defaults, original);
		});

		it(`${mode} mode - a malformed item of a schema \`default\` array fails the load, and the caller's schema stays as passed`, async (t: TestContext) => {
			const schemaDefault = [1, 'x', 3];
			const schema = {
				list: {
					type: 'array',
					items: {type: 'number'},
					default: schemaDefault,
				},
			} as const;

			await t.assert.rejects(loadRepaired({other: 'kept'}, {mode, schema}), {message: 'Config schema violation: `list/1` must be number'});
			t.assert.deepStrictEqual(schemaDefault, [1, 'x', 3]);
			t.assert.deepStrictEqual(schema.list.default, [1, 'x', 3]);
		});

		// The reset that `onLoadFailure` runs checks the defaults again, fails the same way, and the load fails with that error
		it(`${mode} mode - a malformed item in a \`defaults\` array fails the load also with \`onLoadFailure\`, which is not called, and \`defaults\` stays as passed`, async (t: TestContext) => {
			const defaults = {list: [1, 'x', 3]};
			const failures: unknown[] = [];
			const violations: Violation[] = [];

			await t.assert.rejects(loadRepaired({}, {
				mode,
				schema: {list: {type: 'array', items: {type: 'number'}}},
				defaults,
				onLoadFailure(error) {
					failures.push(error);
				},
				onSchemaViolation(violation) {
					violations.push(violation);
				},
			}), {message: 'Config schema violation: `list/1` must be number'});
			t.assert.deepStrictEqual(failures, []);
			t.assert.deepStrictEqual(violations, []);
			t.assert.deepStrictEqual(defaults, {list: [1, 'x', 3]});
		});

		// Defaults that break the schema fail the load, whatever the file holds
		for (const data of [undefined, {}, {list: [1, 'y']}, null, {list: 'oops'}]) {
			const file = data === undefined ? 'no file' : `a file holding \`${JSON.stringify(data)}\``;
			it(`${mode} mode - a malformed item in a \`defaults\` array fails the load with ${file}`, async (t: TestContext) => {
				const options = {
					mode,
					schema: {list: {type: 'array', items: {type: 'number'}}},
					defaults: {list: [1, 'x', 3]},
				} as const;
				const load = async () => data === undefined ? new Conf({cwd: createTempDirectory(), ...options}).load() : loadRepaired(data, options);

				await t.assert.rejects(load, {message: 'Config schema violation: `list/1` must be number'});
			});
		}

		// Only the keys the defaults hold are checked: a required key they leave out may come from the file
		it(`${mode} mode - \`defaults\` that leave out a required root key load when the file has it`, async (t: TestContext) => {
			const {conf} = await loadRepaired({b: 2}, {
				mode,
				rootSchema: {required: ['a', 'b']},
				schema: {a: {type: 'number'}, b: {type: 'number'}},
				defaults: {a: 1},
			});

			t.assert.deepStrictEqual(conf.store, createNullProtoObject({a: 1, b: 2}));
		});

		it(`${mode} mode - \`defaults\` that leave out a required nested key load when the file has it`, async (t: TestContext) => {
			const {conf} = await loadRepaired({obj: {a: 3, b: 2}}, {
				mode,
				schema: {
					obj: {
						type: 'object',
						properties: {a: {type: 'number'}, b: {type: 'number'}},
						required: ['a', 'b'],
					},
				},
				defaults: {obj: {a: 1}},
			});

			t.assert.deepStrictEqual(conf.get('obj'), {a: 3, b: 2});
		});

		// A root error that is not about a key the root must not have is no violation of the defaults
		it(`${mode} mode - \`defaults\` that fall short of a root \`minProperties\` load when the file has the other keys`, async (t: TestContext) => {
			const {conf} = await loadRepaired({b: 2, c: 3, d: 4}, {
				mode,
				rootSchema: {minProperties: 3},
				schema: {
					a: {type: 'number'},
					b: {type: 'number'},
					c: {type: 'number'},
					d: {type: 'number'},
				},
				defaults: {a: 1},
			});

			t.assert.deepStrictEqual(conf.store, createNullProtoObject({
				a: 1,
				b: 2,
				c: 3,
				d: 4,
			}));
		});

		// The file `{}` has no property to reset, so the whole store is reset, and the defaults miss the required `b` too
		it(`${mode} mode - a whole-store reset whose defaults fail the schema throws the violation`, async (t: TestContext) => {
			await t.assert.rejects(loadRepaired({}, {
				mode,
				rootSchema: {required: ['a', 'b']},
				defaults: {a: 1},
			}), {message: 'Config schema violation: `` must have required property \'a\'; `` must have required property \'b\''});
		});

		it(`${mode} mode - \`defaults\` with a key the root must not have fail the load`, async (t: TestContext) => {
			await t.assert.rejects(loadRepaired({a: 2}, {
				mode,
				rootSchema: {additionalProperties: false},
				schema: {a: {type: 'number'}},
				defaults: {a: 1, extra: true},
			}), {message: 'Config schema violation: `` must NOT have additional properties'});
		});

		it(`${mode} mode - \`defaults\` with a key the root must not have fail the load, when \`unevaluatedProperties\` forbids it`, async (t: TestContext) => {
			await t.assert.rejects(loadRepaired({a: 2}, {
				mode,
				rootSchema: {unevaluatedProperties: false},
				schema: {a: {type: 'number'}},
				defaults: {a: 1, extra: true},
			}), {message: 'Config schema violation: `` must NOT have unevaluated properties'});
		});

		// A root `propertyNames` error names the key it rejects, so it is no root error without a key
		it(`${mode} mode - \`defaults\` with a key the root \`propertyNames\` rejects fail the load`, async (t: TestContext) => {
			await t.assert.rejects(loadRepaired({a: 2}, {
				mode,
				rootSchema: {propertyNames: {pattern: '^[a-z]+$'}},
				schema: {a: {type: 'number'}},
				defaults: {a: 1, Bad: true},
			}), {message: /^Config schema violation: .*(?:propertyName|property name|pattern)/v});
		});

		// The check of the defaults runs before the file is read and repaired, so the failed load leaves the file as it was
		it(`${mode} mode - \`defaults\` with a key the root \`propertyNames\` rejects fail the load before the file is repaired, and the file stays as it was`, async (t: TestContext) => {
			const cwd = createTempDirectory();
			const configPath = path.join(cwd, 'config.json');
			const original = JSON.stringify({a: 'x'});
			fs.writeFileSync(configPath, original);
			const violations: Violation[] = [];

			// Sync mode throws in the constructor, async mode rejects in `load()`
			await t.assert.rejects(async () => new Conf<Record<string, unknown>>({
				cwd,
				mode,
				rootSchema: {propertyNames: {pattern: '^[a-z]+$'}},
				schema: {a: {type: 'number'}},
				defaults: {a: 1, Bad: true},
				onSchemaViolation(violation) {
					violations.push(violation);
				},
			}).load(), {message: 'Config schema violation: `` must match pattern "^[a-z]+$"; `` property name must be valid'});

			t.assert.deepStrictEqual(violations, []);
			t.assert.strictEqual(fs.readFileSync(configPath, 'utf8'), original);
		});

		it(`${mode} mode - \`defaults\` with only keys the root \`propertyNames\` accepts load`, async (t: TestContext) => {
			const {conf} = await loadRepaired({a: 2}, {
				mode,
				rootSchema: {propertyNames: {pattern: '^[a-z]+$'}},
				schema: {a: {type: 'number'}},
				defaults: {a: 1},
			});

			t.assert.strictEqual(conf.get('a'), 2);
		});

		// Only the fatal errors are in the message: the missing required key is left out
		it(`${mode} mode - the violation of \`defaults\` names the wrong key and not the required key they leave out`, async (t: TestContext) => {
			await t.assert.rejects(loadRepaired({b: 2}, {
				mode,
				rootSchema: {required: ['a', 'b']},
				schema: {a: {type: 'number'}, b: {type: 'number'}},
				defaults: {a: 'x'},
			}), {message: 'Config schema violation: `a` must be number'});
		});

		it(`${mode} mode - a nested \`defaults\` value of the wrong type fails the load, even when the file overrides it with a valid one`, async (t: TestContext) => {
			await t.assert.rejects(loadRepaired({obj: {a: 5}}, {
				mode,
				schema: {obj: {type: 'object', properties: {a: {type: 'number'}}}},
				defaults: {obj: {a: 'x'}},
			}), {message: 'Config schema violation: `obj/a` must be number'});
		});

		it(`${mode} mode - a \`defaults\` value of the wrong type fails the load, even when the file overrides it with a valid one`, async (t: TestContext) => {
			await t.assert.rejects(loadRepaired({foo: 'valid'}, {
				mode,
				schema: {foo: {type: 'string'}},
				defaults: {foo: 1},
			}), {message: 'Config schema violation: `foo` must be string'});
		});

		it(`${mode} mode - a schema \`default\` of the wrong type fails the load, even when the file overrides it with a valid one`, async (t: TestContext) => {
			await t.assert.rejects(loadRepaired({foo: 'valid'}, {
				mode,
				schema: {foo: {type: 'string', default: 1}},
			}), {message: 'Config schema violation: `foo` must be string'});
		});

		it(`${mode} mode - \`defaults\` that fail the schema fail the load together with \`migrations\``, async (t: TestContext) => {
			let calls = 0;
			await t.assert.rejects(loadRepaired({list: [1]}, {
				mode,
				projectVersion: '1.0.0',
				migrations: {
					'1.0.0'() {
						calls++;
					},
				},
				schema: {list: {type: 'array', items: {type: 'number'}}},
				defaults: {list: [1, 'x', 3]},
			}), {message: 'Config schema violation: `list/1` must be number'});
			t.assert.strictEqual(calls, 0);
		});

		it(`${mode} mode - \`defaults\` that fail the schema fail the load together with \`initMigration\``, async (t: TestContext) => {
			await t.assert.rejects(loadRepaired({}, {
				mode,
				projectVersion: '1.0.0',
				initMigration() {
					// Not reached
				},
				schema: {foo: {type: 'string'}},
				defaults: {foo: 1},
			}), {message: 'Config schema violation: `foo` must be string'});
		});

		it(`${mode} mode - a tuple item of the wrong type is removed`, async (t: TestContext) => {
			const {conf, configPath, violations} = await loadRepaired({pair: ['a', 'b']}, {
				mode,
				ajvOptions: {strictTuples: false},
				schema: {
					pair: {
						type: 'array',
						prefixItems: [{type: 'string'}, {type: 'number'}],
					},
				},
			});

			t.assert.deepStrictEqual(conf.get('pair'), ['a']);
			t.assert.deepStrictEqual(readJson(configPath), {pair: ['a']});
			t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [['pair[1]']]);
		});

		it(`${mode} mode - when every item is malformed the array becomes empty, and the array default is not used`, async (t: TestContext) => {
			const {conf, configPath, violations} = await loadRepaired({list: ['a', 'b', 'c']}, {
				mode,
				schema: {
					list: {
						type: 'array',
						items: {type: 'number'},
						default: [9],
					},
				},
			});

			t.assert.deepStrictEqual(conf.get('list'), []);
			t.assert.deepStrictEqual(readJson(configPath), {list: []});
			t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [['list[0]', 'list[1]', 'list[2]']]);
		});

		it(`${mode} mode - removals at several depths of one array tree each hit the item they were reported for`, async (t: TestContext) => {
			// Removing `list[1]` shifts `list[2]`, and the removals inside `list[0].tags` shift their own array
			const {conf, configPath, violations} = await loadRepaired({list: [{tags: ['a', 5, 'b', 7]}, 'not an object', {tags: [1]}]}, {
				mode,
				schema: {
					list: {
						type: 'array',
						items: {
							type: 'object',
							properties: {tags: {type: 'array', items: {type: 'string'}}},
						},
					},
				},
			});

			t.assert.deepStrictEqual(conf.get('list'), [{tags: ['a', 'b']}, {tags: []}]);
			t.assert.deepStrictEqual(readJson(configPath), {list: [{tags: ['a', 'b']}, {tags: []}]});
			t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [['list[0].tags[1]', 'list[0].tags[3]', 'list[1]', 'list[2].tags[0]']]);
		});

		it(`${mode} mode - a nested array that fails \`maxItems\` removes the outer item that holds it`, async (t: TestContext) => {
			const {conf, configPath, violations} = await loadRepaired({outer: [{inner: [1, 2, 3]}, {inner: [1]}]}, {
				mode,
				schema: {
					outer: {
						type: 'array',
						items: {
							type: 'object',
							properties: {inner: {type: 'array', items: {type: 'number'}, maxItems: 2}},
						},
					},
				},
			});

			t.assert.deepStrictEqual(conf.get('outer'), [{inner: [1]}]);
			t.assert.deepStrictEqual(readJson(configPath), {outer: [{inner: [1]}]});
			t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [['outer[0]']]);
		});

		// Removing items can break `minItems`: the next pass resets the array itself, here to its default
		it(`${mode} mode - a removal that breaks \`minItems\` is repaired by a second pass that resets the array to its default`, async (t: TestContext) => {
			const {conf, configPath, violations} = await loadRepaired({list: [1, 'x'], other: 'kept'}, {
				mode,
				schema: {list: {type: 'array', items: {type: 'number'}, minItems: 2}},
				defaults: {list: [7, 8]},
			});

			t.assert.deepStrictEqual(conf.store, createNullProtoObject({list: [7, 8], other: 'kept'}));
			t.assert.deepStrictEqual(readJson(configPath), {list: [7, 8], other: 'kept'});
			t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [['list[1]', 'list']]);
		});
	}

	it('sync mode - `clearCache()` on a hand-edited file with a malformed array item removes the item and calls the callback once', (t: TestContext) => {
		const cwd = createTempDirectory();
		const violations: Violation[] = [];
		const conf = new Conf({
			cwd,
			schema: {list: {type: 'array', items: {type: 'number'}}},
			onSchemaViolation(violation) {
				violations.push(violation);
			},
		});
		conf.set('list', [1]);
		fs.writeFileSync(conf.path, JSON.stringify({list: [1, 'x', 3]}));

		conf.clearCache();

		t.assert.deepStrictEqual(conf.get('list'), [1, 3]);
		t.assert.deepStrictEqual(readJson(conf.path), {list: [1, 3]});
		t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [['list[1]']]);
	});

	it('the reset keys follow the order of the schema errors, not of the file', async (t: TestContext) => {
		const {conf, violations} = await loadRepaired({a: 'x', b: 'y'}, {
			schema: {b: {type: 'number', default: 2}, a: {type: 'number', default: 1}},
		});

		t.assert.deepStrictEqual(conf.store, createNullProtoObject({a: 1, b: 2}));
		t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [['b', 'a']]);
	});

	it('a key that a nested `additionalProperties: false` rejects is deleted, and nothing else', async (t: TestContext) => {
		const {conf, violations} = await loadRepaired({obj: {a: 1, z: 2}, top: 1}, {
			schema: {obj: {type: 'object', properties: {a: {type: 'number'}}, additionalProperties: false}},
		});

		t.assert.deepStrictEqual(conf.store, createNullProtoObject({obj: {a: 1}, top: 1}));
		t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [['obj.z']]);
	});

	it('a missing required nested key is set from `defaults`, and without a default its parent object is reset', async (t: TestContext) => {
		const schema = {
			obj: {
				type: 'object',
				properties: {a: {type: 'string'}, b: {type: 'number'}},
				required: ['a', 'b'],
			},
			other: {type: 'string'},
		} as const;

		const withDefault = await loadRepaired({obj: {b: 5}}, {schema, defaults: {obj: {a: 'x', b: 1}}});
		t.assert.deepStrictEqual(withDefault.conf.get('obj'), {a: 'x', b: 5});
		t.assert.deepStrictEqual(withDefault.violations.map(violation => violation.resetKeys), [['obj.a']]);

		const withoutDefault = await loadRepaired({obj: {b: 5}, other: 'kept'}, {schema});
		t.assert.deepStrictEqual(withoutDefault.conf.store, createNullProtoObject({other: 'kept'}));
		t.assert.deepStrictEqual(withoutDefault.violations.map(violation => violation.resetKeys), [['obj']]);
	});

	// `__internal__` counts toward the root keywords when the file is read: the defaults plus `__internal__` are 2 properties
	it('a root error resets the whole store to the defaults and keeps the recorded version, without `initMigration`', async (t: TestContext) => {
		let calls = 0;
		const {conf, violations} = await loadRepaired({
			a: 1,
			b: 2,
			c: 3,
			__internal__: {migrations: {version: '0.5.0'}},
		}, {
			rootSchema: {maxProperties: 2},
			defaults: {a: 9},
			projectVersion: '1.0.0',
			initMigration() {
				calls++;
			},
		});

		t.assert.deepStrictEqual(conf.store, createNullProtoObject({a: 9}));
		t.assert.strictEqual(getMigrationVersion(conf), '0.5.0');
		t.assert.strictEqual(calls, 0);
		t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [undefined]);
	});

	for (const mode of modes) {
		it(`${mode} mode - data that the migrations leave invalid is repaired after them, the version is recorded, and the migrations do not run again`, async (t: TestContext) => {
			let calls = 0;
			const options = {
				mode,
				projectVersion: '1.0.0',
				schema: {port: {type: 'number', default: 80}},
				migrations: {
					'1.0.0'(store: Conf) {
						calls++;
						store.set('migrated', true);
					},
				},
			} as const;
			const {conf, violations} = await loadRepaired({port: '8080'}, options);

			t.assert.strictEqual(conf.get('port'), 80);
			t.assert.strictEqual(conf.get('migrated'), true);
			t.assert.strictEqual(getMigrationVersion(conf), '1.0.0');
			t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [['port']]);

			const second = new Conf({cwd: path.dirname(conf.path), ...options});
			await second.load();
			t.assert.strictEqual(calls, 1);
			t.assert.strictEqual(second.get('port'), 80);
		});

		it(`${mode} mode - a schema violation does not call \`onLoadFailure\``, async (t: TestContext) => {
			const failures: unknown[] = [];
			const {conf, violations} = await loadRepaired({count: 'many', name: 'kept'}, {
				mode,
				schema: {count: {type: 'number', default: 1}, name: {type: 'string'}},
				onLoadFailure(error) {
					failures.push(error);
				},
			});

			t.assert.deepStrictEqual(failures, []);
			t.assert.deepStrictEqual(conf.store, createNullProtoObject({count: 1, name: 'kept'}));
			t.assert.strictEqual(violations.length, 1);
		});

		it(`${mode} mode - with \`clearInvalidConfig\` a schema violation is repaired, and the keys that passed stay`, async (t: TestContext) => {
			const {conf, violations} = await loadRepaired({count: 'many', name: 'kept'}, {
				mode,
				schema: {count: {type: 'number', default: 1}, name: {type: 'string'}},
				clearInvalidConfig: true,
			});

			t.assert.deepStrictEqual(conf.store, createNullProtoObject({count: 1, name: 'kept'}));
			t.assert.strictEqual(violations.length, 1);
		});

		it(`${mode} mode - a callback that throws is logged, and the load succeeds`, async (t: TestContext) => {
			const logged = t.mock.method(console, 'error', () => {});
			const {conf} = await loadRepaired({count: 'many'}, {
				mode,
				schema: {count: {type: 'number', default: 1}},
				onSchemaViolation() {
					throw new Error('callback failed');
				},
			});

			t.assert.strictEqual(conf.get('count'), 1);
			t.assert.strictEqual(logged.mock.callCount(), 1);
			const loggedText = inspect(logged.mock.calls.map(call => call.arguments));
			t.assert.ok(loggedText.includes('onSchemaViolation'));
			t.assert.ok(loggedText.includes('callback failed'));
		});

		// Guard: nothing to repair
		it(`${mode} mode - valid data does not call the callback`, async (t: TestContext) => {
			const {conf, violations} = await loadRepaired({count: 3}, {
				mode,
				schema: {count: {type: 'number', default: 1}},
			});

			t.assert.strictEqual(conf.get('count'), 3);
			t.assert.deepStrictEqual(violations, []);
		});

		// Guard: defaults that fail the schema cannot repair anything
		it(`${mode} mode - \`defaults\` that fail the schema throw their own violation, not the file's, and with \`onLoadFailure\` the load fails without the callback`, async (t: TestContext) => {
			const schema = {foo: {type: 'string'}, n: {type: 'number'}} as const;
			const defaults = {foo: 1} as unknown as {foo: string};
			const data = {foo: 2, n: 'x'};

			await t.assert.rejects(loadRepaired(data, {mode, schema, defaults}), {message: 'Config schema violation: `foo` must be string'});

			const failures: unknown[] = [];
			await t.assert.rejects(loadRepaired(data, {
				mode,
				schema,
				defaults,
				onLoadFailure(error) {
					failures.push(error);
				},
			}), {message: /^Config schema violation:/v});
			t.assert.deepStrictEqual(failures, []);
		});

		for (const data of [null, []]) {
			it(`${mode} mode - a file holding \`${JSON.stringify(data)}\` loads the defaults as a whole-store reset, without \`onLoadFailure\``, async (t: TestContext) => {
				const failures: unknown[] = [];
				const {conf, configPath, violations} = await loadRepaired(data, {
					mode,
					schema: {foo: {type: 'string', default: 'bar'}},
					onLoadFailure(error) {
						failures.push(error);
					},
				});

				t.assert.deepStrictEqual(conf.store, createNullProtoObject({foo: 'bar'}));
				t.assert.deepStrictEqual(readJson(configPath), {foo: 'bar'});
				t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [undefined]);
				t.assert.deepStrictEqual(failures, []);
			});
		}
	}

	it('sync mode - `clearCache()` on a hand-edited invalid file repairs it instead of throwing, and calls the callback once', (t: TestContext) => {
		const cwd = createTempDirectory();
		const violations: Violation[] = [];
		const conf = new Conf({
			cwd,
			schema: {foo: {type: 'string', default: 'bar'}},
			onSchemaViolation(violation) {
				violations.push(violation);
			},
		});
		conf.set('foo', 'set');
		fs.writeFileSync(conf.path, JSON.stringify({foo: 1}));

		conf.clearCache();

		t.assert.strictEqual(conf.get('foo'), 'bar');
		t.assert.deepStrictEqual(readJson(conf.path), {foo: 'bar'});
		t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [['foo']]);
	});

	it('async mode - a load that repaired dispatches one `change` event, and the callback sees a loaded store', async (t: TestContext) => {
		const cwd = createTempDirectory();
		fs.writeFileSync(path.join(cwd, 'config.json'), JSON.stringify({count: 'many'}));
		let isLoadedInside: boolean | undefined;
		const conf = new Conf({
			cwd,
			mode: 'async',
			schema: {count: {type: 'number', default: 1}},
			onSchemaViolation() {
				isLoadedInside = conf.isLoaded;
			},
		});
		let changes = 0;
		conf.events.addEventListener('change', () => {
			changes++;
		});

		await conf.load();

		t.assert.strictEqual(changes, 1);
		t.assert.strictEqual(isLoadedInside, true);
		t.assert.strictEqual(conf.get('count'), 1);
	});

	it('a path inside another failed path is left out of the reset keys', async (t: TestContext) => {
		// `obj` itself fails (`maxProperties`), and so does `obj.x`: only `obj` is reset and reported
		const {conf, violations} = await loadRepaired({other: 'bad', obj: {x: 'bad', y: 2}}, {
			schema: {
				other: {type: 'number', default: 7},
				obj: {
					type: 'object',
					properties: {x: {type: 'number'}, y: {type: 'number'}},
					maxProperties: 1,
				},
			},
			defaults: {obj: {y: 3}},
		});

		t.assert.deepStrictEqual(conf.store, createNullProtoObject({other: 7, obj: {y: 3}}));
		t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [['other', 'obj']]);
	});

	it('property names with a dot, a slash or a tilde are reset at their own path, and reported with dot-prop escapes', async (t: TestContext) => {
		// The JSON Pointer of the key `~1` is `~01`: decoding `~0` before `~1` would turn it into a slash
		const {conf, violations} = await loadRepaired({
			'a.b': 'bad',
			'c/d': 'bad',
			'~1': 'bad',
			'e~f': 'bad',
			ok: 1,
		}, {
			schema: {
				'a.b': {type: 'number', default: 1},
				'c/d': {type: 'number', default: 2},
				'~1': {type: 'number', default: 3},
				'e~f': {type: 'number', default: 4},
			},
		});

		t.assert.deepStrictEqual(conf.store, createNullProtoObject({
			'a.b': 1,
			'c/d': 2,
			'~1': 3,
			'e~f': 4,
			ok: 1,
		}));
		t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [[String.raw`a\.b`, 'c/d', '~1', 'e~f']]);
	});

	it('a violation that one pass does not repair is repaired by the next pass', async (t: TestContext) => {
		// With `allErrors: false` ajv reports one error, so the second failing property is found only after the first pass
		const {conf, configPath, violations} = await loadRepaired({a: 'bad', b: 'bad', kept: 1}, {
			ajvOptions: {allErrors: false},
			schema: {a: {type: 'number', default: 1}, b: {type: 'number', default: 2}, kept: {type: 'number'}},
			defaults: {a: 10},
		});

		// `a` gets the `defaults` option over the schema default, `b` its schema default, and `kept` stays
		t.assert.deepStrictEqual(conf.store, createNullProtoObject({a: 10, b: 2, kept: 1}));
		t.assert.deepStrictEqual(readJson(configPath), {a: 10, b: 2, kept: 1});
		t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [['a', 'b']]);
	});

	for (const mode of modes) {
		const profileSchema = {
			profile: {
				type: 'object',
				required: ['name', 'age'],
				properties: {name: {type: 'string'}, age: {type: 'number'}},
			},
			other: {type: 'number'},
		} as const;

		// The first pass deletes `profile.age`, which leaves `profile` without its required key, so the second pass deletes `profile`
		it(`${mode} mode - a required key without a default is deleted, then its parent object in the next pass`, async (t: TestContext) => {
			const {conf, configPath, violations} = await loadRepaired({profile: {name: 'x', age: 'bad'}, other: 1}, {
				mode,
				schema: profileSchema,
			});

			t.assert.deepStrictEqual(conf.store, createNullProtoObject({other: 1}));
			t.assert.deepStrictEqual(readJson(configPath), {other: 1});
			t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [['profile.age', 'profile']]);
		});

		// Guard: one pass is enough when the default fills the key, so no second pass runs
		it(`${mode} mode - a required key with a default is repaired in one pass, and its siblings stay`, async (t: TestContext) => {
			const {conf, configPath, violations} = await loadRepaired({profile: {name: 'x', age: 'bad'}, other: 1}, {
				mode,
				schema: profileSchema,
				defaults: {profile: {name: 'anon', age: 0}},
			});

			t.assert.deepStrictEqual(conf.store, createNullProtoObject({profile: {name: 'x', age: 0}, other: 1}));
			t.assert.deepStrictEqual(readJson(configPath), {profile: {name: 'x', age: 0}, other: 1});
			t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [['profile.age']]);
		});

		// The removal of the item breaks `minItems`, and the array has no default, so the next pass deletes it
		it(`${mode} mode - an array that a removal leaves too short and without a default is deleted in the next pass`, async (t: TestContext) => {
			const {conf, configPath, violations} = await loadRepaired({tabs: [{url: 'a'}, {title: 'b'}], other: 1}, {
				mode,
				schema: {
					tabs: {type: 'array', minItems: 2, items: {type: 'object', required: ['url']}},
					other: {type: 'number'},
				},
			});

			t.assert.deepStrictEqual(conf.store, createNullProtoObject({other: 1}));
			t.assert.deepStrictEqual(readJson(configPath), {other: 1});
			t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [['tabs[1]', 'tabs']]);
		});

		// Each level requires the one below, so every pass exposes the next violation: the leaf, `a.b.c`, `a.b`, `a`
		it(`${mode} mode - a chain that needs three passes is repaired, and the callback gets the keys of all passes once`, async (t: TestContext) => {
			const {conf, configPath, violations} = await loadRepaired({a: {b: {c: 'bad'}}, other: 1}, {
				mode,
				schema: {
					a: {
						type: 'object',
						required: ['b'],
						properties: {b: {type: 'object', required: ['c'], properties: {c: {type: 'number'}}}},
					},
					other: {type: 'number'},
				},
			});

			t.assert.deepStrictEqual(conf.store, createNullProtoObject({other: 1}));
			t.assert.deepStrictEqual(readJson(configPath), {other: 1});
			t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [['a.b.c', 'a.b', 'a']]);
			t.assert.match(violations[0]!.error.message, /^Config schema violation: `a\/b\/c` must be number/v);
		});

		// Guard for the limit: the fourth pass would be needed, so the whole store is reset from the defaults and `other` is lost
		it(`${mode} mode - a chain that needs four passes ends in a whole-store reset from the defaults`, async (t: TestContext) => {
			const {conf, configPath, violations} = await loadRepaired({a: {b: {c: {d: 'bad'}}}, other: 1}, {
				mode,
				schema: {
					a: {
						type: 'object',
						required: ['b'],
						properties: {
							b: {
								type: 'object',
								required: ['c'],
								properties: {c: {type: 'object', required: ['d'], properties: {d: {type: 'number'}}}},
							},
						},
					},
					other: {type: 'number'},
				},
				defaults: {other: 2},
			});

			t.assert.deepStrictEqual(conf.store, createNullProtoObject({other: 2}));
			t.assert.deepStrictEqual(readJson(configPath), {other: 2});
			t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [undefined]);
		});

		it(`${mode} mode - \`schemaRepairPasses: 1\` repairs in one pass only, so a violation that needs two ends in a whole-store reset`, async (t: TestContext) => {
			const options = {schemaRepairPasses: 1};
			const {conf, configPath, violations} = await loadRepaired({profile: {name: 'x', age: 'bad'}, other: 1}, {
				...options,
				mode,
				schema: profileSchema,
				defaults: {other: 2},
			});

			t.assert.deepStrictEqual(conf.store, createNullProtoObject({other: 2}));
			t.assert.deepStrictEqual(readJson(configPath), {other: 2});
			t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [undefined]);
		});

		it(`${mode} mode - \`schemaRepairPasses: 4\` repairs the chain that needs four passes`, async (t: TestContext) => {
			const options = {schemaRepairPasses: 4};
			const {conf, violations} = await loadRepaired({a: {b: {c: {d: 'bad'}}}, other: 1}, {
				...options,
				mode,
				schema: {
					a: {
						type: 'object',
						required: ['b'],
						properties: {
							b: {
								type: 'object',
								required: ['c'],
								properties: {c: {type: 'object', required: ['d'], properties: {d: {type: 'number'}}}},
							},
						},
					},
					other: {type: 'number'},
				},
			});

			t.assert.deepStrictEqual(conf.store, createNullProtoObject({other: 1}));
			t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [['a.b.c.d', 'a.b.c', 'a.b', 'a']]);
		});
	}

	for (const schemaRepairPasses of [0, -1, 1.5, NaN, '3']) {
		it(`the \`schemaRepairPasses\` option ${inspect(schemaRepairPasses)} that is no positive integer throws a TypeError at construction`, (t: TestContext) => {
			const options = {schemaRepairPasses: schemaRepairPasses as unknown as number};

			t.assert.throws(() => new Conf({cwd: createTempDirectory(), ...options}), TypeError);
		});
	}

	for (const mode of modes) {
		// The file passes the schema and so do the defaults, but the merge of both does not
		it(`${mode} mode - data that fails the schema only after the defaults are merged in is repaired`, async (t: TestContext) => {
			const {conf, configPath, violations} = await loadRepaired({a: 'x'}, {
				mode,
				rootSchema: {maxProperties: 1},
				defaults: {b: 'y'},
			});

			t.assert.deepStrictEqual(conf.store, createNullProtoObject({b: 'y'}));
			t.assert.deepStrictEqual(readJson(configPath), {b: 'y'});
			t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [undefined]);
		});

		for (const data of ['text', 42, true]) {
			it(`${mode} mode - a file holding the ${typeof data} \`${JSON.stringify(data)}\` loads the defaults as a whole-store reset`, async (t: TestContext) => {
				const {conf, configPath, violations} = await loadRepaired(data, {
					mode,
					schema: {foo: {type: 'string', default: 'bar'}},
				});

				t.assert.deepStrictEqual(conf.store, createNullProtoObject({foo: 'bar'}));
				t.assert.deepStrictEqual(readJson(configPath), {foo: 'bar'});
				t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [undefined]);
			});
		}

		it(`${mode} mode - the callback is not called when the repair of the defaults fails, and the load throws the violation`, async (t: TestContext) => {
			let calls = 0;
			await t.assert.rejects(loadRepaired({foo: 2}, {
				mode,
				schema: {foo: {type: 'string'}},
				defaults: {foo: 1},
				onSchemaViolation() {
					calls++;
				},
			}), {message: /^Config schema violation:/v});
			t.assert.strictEqual(calls, 0);
		});
	}

	it('`watch` option - a change by another process that breaks the schema is repaired and reported', async (t: TestContext) => {
		if (process.env.CI !== undefined && process.env.CI !== '') {
			// File system events do not work reliably in CI
			return;
		}

		const cwd = createTempDirectory();
		const violations: Violation[] = [];
		const conf = trackConf(new Conf<Record<string, unknown>>({
			cwd,
			watch: true,
			schema: {foo: {type: 'string', default: 'bar'}},
			onSchemaViolation(violation) {
				violations.push(violation);
			},
		}));
		conf.set('foo', 'set');

		await setTimeout(50);
		fs.writeFileSync(conf.path, JSON.stringify({foo: 1}));

		await until(() => violations.length === 1);
		t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [['foo']]);
		t.assert.strictEqual(conf.get('foo'), 'bar');
		await until(() => (readJson(conf.path) as {foo: unknown}).foo === 'bar');

		conf._closeWatcher();
	});

	for (const mode of modes) {
		// A key of the file that is named like an `Object.prototype` member has no default of its own. The nested defaults object inherits that member, but it is not a default.
		it(`${mode} mode - a rejected key named like an \`Object.prototype\` member is deleted, and the load neither fails nor calls \`onLoadFailure\``, async (t: TestContext) => {
			const failures: unknown[] = [];
			const {conf, configPath, violations} = await loadRepaired({obj: {a: 1, toString: 5}}, {
				mode,
				schema: {obj: {type: 'object', additionalProperties: false, properties: {a: {type: 'number'}}}},
				defaults: {obj: {a: 1}},
				onLoadFailure(error) {
					failures.push(error);
				},
			});

			t.assert.deepStrictEqual(failures, []);
			t.assert.deepStrictEqual(conf.get('obj'), {a: 1});
			t.assert.deepStrictEqual(readJson(configPath), {obj: {a: 1}});
			t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [['obj.toString']]);
		});

		// Guard: the `unevaluatedProperty` param names the key to delete
		it(`${mode} mode - a key that a nested \`unevaluatedProperties: false\` rejects is deleted`, async (t: TestContext) => {
			const {conf, violations} = await loadRepaired({obj: {a: 1, z: 2}, top: 1}, {
				mode,
				schema: {obj: {type: 'object', properties: {a: {type: 'number'}}, unevaluatedProperties: false}},
			});

			t.assert.deepStrictEqual(conf.store, createNullProtoObject({obj: {a: 1}, top: 1}));
			t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [['obj.z']]);
		});

		// Guard: `dependentRequired` reports the missing key like `required` does
		it(`${mode} mode - a key that a nested \`dependentRequired\` misses is set from \`defaults\``, async (t: TestContext) => {
			const {conf, violations} = await loadRepaired({obj: {a: 1}}, {
				mode,
				schema: {
					obj: {
						type: 'object',
						properties: {a: {type: 'number'}, b: {type: 'number'}},
						dependentRequired: {a: ['b']},
					},
				},
				defaults: {obj: {b: 7}},
			});

			t.assert.deepStrictEqual(conf.get('obj'), {a: 1, b: 7});
			t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [['obj.b']]);
		});

		// The key that `propertyNames` rejects is the reset path, not its parent: the siblings of the bad key stay
		it(`${mode} mode - a key that a nested \`propertyNames\` rejects is deleted, and the good keys of the object and the file stay`, async (t: TestContext) => {
			const {conf, configPath, violations} = await loadRepaired({sites: {good: 1, alsogood: 2, BAD: 3}, other: 'keep'}, {
				mode,
				schema: {
					sites: {
						type: 'object',
						propertyNames: {pattern: '^[a-z]+$'},
						additionalProperties: {type: 'number'},
					},
				},
			});

			t.assert.deepStrictEqual(conf.get('sites'), {good: 1, alsogood: 2});
			t.assert.strictEqual(conf.get('other'), 'keep');
			t.assert.deepStrictEqual(readJson(configPath), {sites: {good: 1, alsogood: 2}, other: 'keep'});
			t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [['sites.BAD']]);
		});

		it(`${mode} mode - a key that the root \`propertyNames\` rejects is deleted, and it is no whole-store reset`, async (t: TestContext) => {
			const {conf, configPath, violations} = await loadRepaired({good: 1, keep: 2, BAD: 3}, {
				mode,
				rootSchema: {propertyNames: {pattern: '^[a-z]+$'}},
			});

			t.assert.deepStrictEqual(conf.store, createNullProtoObject({good: 1, keep: 2}));
			t.assert.deepStrictEqual(readJson(configPath), {good: 1, keep: 2});
			t.assert.deepStrictEqual(violations.map(violation => violation.resetKeys), [['BAD']]);
		});

		// Guard: defaults that break the schema fail the load with or without `onLoadFailure`, call neither callback, and write nothing
		for (const hasOnLoadFailure of [false, true]) {
			it(`${mode} mode - \`defaults\` that break the schema fail the load ${hasOnLoadFailure ? 'with' : 'without'} \`onLoadFailure\`, and the file stays as it was`, async (t: TestContext) => {
				const cwd = createTempDirectory();
				const configPath = path.join(cwd, 'config.json');
				const original = JSON.stringify({foo: 'x', n: 'bad'});
				fs.writeFileSync(configPath, original);
				const failures: unknown[] = [];
				const violations: Violation[] = [];

				// Sync mode throws in the constructor, async mode rejects in `load()`
				await t.assert.rejects(async () => new Conf<Record<string, unknown>>({
					cwd,
					mode,
					schema: {foo: {type: 'string'}, n: {type: 'number'}},
					defaults: {foo: 1},
					...(hasOnLoadFailure && {
						onLoadFailure(error: unknown) {
							failures.push(error);
						},
					}),
					onSchemaViolation(violation) {
						violations.push(violation);
					},
				}).load(), {message: 'Config schema violation: `foo` must be string'});

				t.assert.deepStrictEqual(failures, []);
				t.assert.deepStrictEqual(violations, []);
				t.assert.strictEqual(fs.readFileSync(configPath, 'utf8'), original);
			});
		}
	}
});
