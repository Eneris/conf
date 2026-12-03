/* eslint-disable no-new, @typescript-eslint/no-empty-function -- Tests construct stores only for their side effects and pass no-op callbacks */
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
import Conf, {type Schema} from '../source/index.js';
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
			const cwd = createTempDirectory();
			const configPath = path.join(cwd, 'config.json');
			const invalidData = JSON.stringify({count: 'many'});
			fs.writeFileSync(configPath, invalidData);

			await assert.rejects(new Conf<Store>({cwd, mode: 'async', schema}).load(), {message: /Config schema violation/v});
			assert.strictEqual(fs.readFileSync(configPath, 'utf8'), invalidData);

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
	});
});
