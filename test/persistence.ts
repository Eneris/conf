/* eslint-disable @typescript-eslint/no-empty-function, @typescript-eslint/naming-convention -- Tests silence the logging with no-op callbacks, and read the `__internal__` key of the file */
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
import Conf from '../source/index.js';
import {Persistence, type FileSystem} from '../source/persistence.js';
import {runAsync, runSync} from '../source/steps.js';
import {createTempDirectory, until} from '../test-support/utilities.js';

type Data = Record<string, unknown>;
type Mode = 'sync' | 'async';
type PersistenceOptions = ConstructorParameters<typeof Persistence<Data>>[0];

const modes: Mode[] = ['sync', 'async'];

const fileError = (code: string): NodeJS.ErrnoException => Object.assign(new Error(`${code}: simulated failure`), {code});

// A file system in memory. As with the real adapters, the async one returns promises and rejects where the sync one throws.
const createMemoryFileSystem = (mode: Mode) => {
	const files = new Map<string, {content: Buffer; mode: number | undefined}>();
	const directories = new Set<string>();
	// The operations that reached the file system, in order
	const calls: Array<keyof FileSystem> = [];
	// An operation listed here fails with its error
	const failures = new Map<keyof FileSystem, Error>();

	const perform = (operation: keyof FileSystem, action: () => unknown): unknown => {
		calls.push(operation);

		const failure = failures.get(operation);
		if (failure) {
			throw failure;
		}

		return action();
	};

	const run = (operation: keyof FileSystem, action: () => unknown): unknown =>
		mode === 'async' ? (async () => perform(operation, action))() : perform(operation, action);

	const write = (filePath: string, data: string | Buffer, fileMode: number | undefined): void => {
		files.set(filePath, {content: Buffer.from(data.toString()), mode: fileMode});
	};

	const fileSystem: FileSystem = {
		mkdir: directory => run('mkdir', () => directories.add(directory)),
		readFile: filePath => run('readFile', () => {
			const file = files.get(filePath);
			if (!file) {
				throw fileError('ENOENT');
			}

			return file.content;
		}),
		writeFile: (filePath, data, fileMode) => run('writeFile', () => {
			write(filePath, data, fileMode);
		}),
		writeFileAtomic: (filePath, data, fileMode) => run('writeFileAtomic', () => {
			write(filePath, data, fileMode);
		}),
	};

	return {
		fileSystem,
		files,
		directories,
		calls,
		failures,
	};
};

// A `Persistence` over the file system in memory, and the data that its owner would keep
const createStore = (mode: Mode, options: PersistenceOptions = {}) => {
	const memory = createMemoryFileSystem(mode);
	let data: Data = {};
	const persistence = new Persistence<Data>({cwd: path.resolve('store'), mode, ...options}, () => data, memory.fileSystem);

	return {
		persistence,
		memory,
		directory: path.dirname(persistence.path),
		change(value: Data): void {
			data = value;
			persistence.markChanged();
		},
		putFile(content: string): void {
			memory.files.set(persistence.path, {content: Buffer.from(content), mode: undefined});
		},
		fileText: (): string | undefined => memory.files.get(persistence.path)?.content.toString(),
	};
};

const toJson = (data: Data): string => JSON.stringify(data, undefined, '\t');

// Stands in for real encryption. It uses `this`, as an encryption object made from a class would.
const createEncryption = () => ({
	prefix: 'encrypted:',
	async encrypt(data: string): Promise<Buffer> {
		return Buffer.from(this.prefix + data);
	},
	async decrypt(data: Buffer): Promise<string> {
		return data.toString().slice(this.prefix.length);
	},
});

describe('Persistence', () => {
	for (const mode of modes) {
		describe(`${mode} mode`, () => {
			it('`read()` gives `undefined` for a missing file and creates its directory', async () => {
				const {persistence, memory, directory} = createStore(mode);

				assert.strictEqual(await persistence.read(), undefined);
				assert.deepStrictEqual(memory.calls, ['readFile', 'mkdir']);
				assert.deepStrictEqual([...memory.directories], [directory]);
			});

			it('`read()` gives the deserialized data of an existing file', async () => {
				const {persistence, putFile} = createStore(mode);
				putFile('{"foo":"bar"}');
				assert.deepStrictEqual(await persistence.read(), {data: {foo: 'bar'}});

				const custom = createStore(mode, {deserialize: text => ({text})});
				custom.putFile('not JSON');
				assert.deepStrictEqual(await custom.persistence.read(), {data: {text: 'not JSON'}});
			});

			it('`read()` keeps a file that deserializes to `undefined` apart from a missing file', async () => {
				const {persistence, memory, putFile} = createStore(mode, {deserialize: () => undefined as unknown as Data});
				putFile('');

				assert.deepStrictEqual(await persistence.read(), {data: undefined});
				assert.deepStrictEqual(memory.calls, ['readFile']);
			});

			it('`read()` passes on an error other than a missing file, after one retry', async () => {
				const {persistence, memory, putFile} = createStore(mode);
				putFile('{}');
				memory.failures.set('readFile', fileError('EACCES'));

				// A failed read is tried once more before it is passed on
				await assert.rejects(async () => persistence.read(), {code: 'EACCES'});
				assert.deepStrictEqual(memory.calls, ['readFile', 'readFile']);
			});

			it('`read()` does not retry an unparsable file: the file is read once', async () => {
				const {persistence, memory, putFile} = createStore(mode);
				putFile('🦄');

				await assert.rejects(async () => persistence.read(), {name: 'SyntaxError'});
				assert.deepStrictEqual(memory.calls, ['readFile']);

				const custom = createStore(mode, {
					deserialize() {
						throw new SyntaxError('cannot deserialize');
					},
				});
				custom.putFile('{}');

				await assert.rejects(async () => custom.persistence.read(), {message: 'cannot deserialize'});
				assert.deepStrictEqual(custom.memory.calls, ['readFile']);
			});

			it('`writeNow()` creates the directory, then writes the serialized latest data atomically with `configFileMode`', async () => {
				const {persistence, memory, directory, change, fileText} = createStore(mode, {configFileMode: 0o600});
				assert.strictEqual(persistence.hasUnwrittenChanges, false);

				change({foo: 'stale'});
				change({foo: 'bar'});
				assert.strictEqual(persistence.hasUnwrittenChanges, true);

				persistence.writeNow();
				// Sync mode has written before it returns. Async mode has started the write, and waits for the file system from here on.
				assert.deepStrictEqual(memory.calls, mode === 'async' ? ['mkdir'] : ['mkdir', 'writeFileAtomic']);
				assert.strictEqual(persistence.hasUnwrittenChanges, mode === 'async');
				await persistence.flush();
				assert.strictEqual(persistence.hasUnwrittenChanges, false);

				assert.deepStrictEqual(memory.calls, ['mkdir', 'writeFileAtomic']);
				assert.deepStrictEqual([...memory.directories], [directory]);
				assert.strictEqual(fileText(), toJson({foo: 'bar'}));
				assert.strictEqual(memory.files.get(persistence.path)?.mode, 0o600);

				const custom = createStore(mode, {serialize: value => `custom:${JSON.stringify(value)}`});
				custom.change({foo: 'bar'});
				custom.persistence.writeNow();
				await custom.persistence.flush();
				assert.strictEqual(custom.fileText(), 'custom:{"foo":"bar"}');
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

				it('`writeNow()` writes in place', async () => {
					const {persistence, memory, change, fileText} = createStore(mode);

					change({foo: 'bar'});
					persistence.writeNow();
					await persistence.flush();

					assert.deepStrictEqual(memory.calls, ['mkdir', 'writeFile']);
					assert.strictEqual(fileText(), toJson({foo: 'bar'}));
				});
			});

			it('`writeNow()` falls back to a write in place when the atomic write fails with `EXDEV`', async () => {
				const {persistence, memory, change, fileText} = createStore(mode);
				memory.failures.set('writeFileAtomic', fileError('EXDEV'));

				change({foo: 'bar'});
				persistence.writeNow();
				await persistence.flush();

				assert.deepStrictEqual(memory.calls, ['mkdir', 'writeFileAtomic', 'writeFile']);
				assert.strictEqual(fileText(), toJson({foo: 'bar'}));
				assert.strictEqual(persistence.hasUnwrittenChanges, false);
			});
		});
	}

	it('sync mode - `writeNow()` throws when the write fails, and the change stays unwritten', () => {
		const {persistence, memory, change, fileText} = createStore('sync');
		memory.failures.set('writeFileAtomic', fileError('EACCES'));

		change({foo: 'bar'});
		assert.throws(() => {
			persistence.writeNow();
		}, {code: 'EACCES'});

		assert.deepStrictEqual(memory.calls, ['mkdir', 'writeFileAtomic']);
		assert.strictEqual(persistence.hasUnwrittenChanges, true);
		assert.strictEqual(fileText(), undefined);
	});

	it('async mode - a failed write is logged without the data, the change stays unwritten, and each `flush()` retries it once', async (t: TestContext) => {
		const logged = t.mock.method(console, 'error', () => {});
		const {persistence, memory, change, fileText} = createStore('async');
		memory.failures.set('writeFileAtomic', fileError('EACCES'));

		change({secret: 'hunter2'});
		persistence.writeNow();
		await until(() => logged.mock.callCount() === 1);

		t.assert.strictEqual(persistence.hasUnwrittenChanges, true);
		t.assert.strictEqual(fileText(), undefined);
		const loggedText = inspect(logged.mock.calls[0]!.arguments);
		t.assert.ok(loggedText.includes(`Failed to write the config file ${persistence.path}`));
		t.assert.ok(loggedText.includes('EACCES'));
		t.assert.ok(!loggedText.includes('hunter2'));

		// One more attempt, which fails too: `flush()` resolves and leaves the change unwritten
		await persistence.flush();
		t.assert.strictEqual(logged.mock.callCount(), 2);
		t.assert.strictEqual(persistence.hasUnwrittenChanges, true);

		memory.failures.clear();
		await persistence.flush();
		t.assert.strictEqual(logged.mock.callCount(), 2);
		t.assert.strictEqual(persistence.hasUnwrittenChanges, false);
		t.assert.strictEqual(fileText(), toJson({secret: 'hunter2'}));
	});

	it('async mode - `read()` decrypts before it deserializes', async () => {
		const deserialized: string[] = [];
		const {persistence, putFile} = createStore('async', {
			encryption: createEncryption(),
			deserialize(text) {
				deserialized.push(text);
				return JSON.parse(text) as Data;
			},
		});
		putFile('encrypted:{"foo":"bar"}');

		assert.deepStrictEqual(await persistence.read(), {data: {foo: 'bar'}});
		assert.deepStrictEqual(deserialized, ['{"foo":"bar"}']);
	});

	it('async mode - `writeNow()` encrypts at once, and nothing reaches the file system before the encryption has succeeded', async () => {
		const encryption = createEncryption();
		const encrypted = Promise.withResolvers<void>();
		const received: string[] = [];
		const {persistence, memory, change, fileText} = createStore('async', {
			encryption: {
				async encrypt(data) {
					received.push(data);
					await encrypted.promise;
					return encryption.encrypt(data);
				},
				decrypt: async data => encryption.decrypt(data),
			},
		});

		change({secret: 'hunter2'});
		persistence.writeNow();
		assert.deepStrictEqual(received, [toJson({secret: 'hunter2'})]);

		await setTimeout(20);
		assert.deepStrictEqual(memory.calls, []);

		encrypted.resolve();
		await persistence.flush();
		assert.deepStrictEqual(memory.calls, ['mkdir', 'writeFileAtomic']);
		assert.strictEqual(fileText(), `encrypted:${toJson({secret: 'hunter2'})}`);
	});

	it('sync mode - `scheduleWrite()` writes at once, then collects the changes of `writeTimeout` into one write', (t: TestContext) => {
		t.mock.timers.enable({apis: ['setTimeout']});
		const {persistence, memory, change, fileText} = createStore('sync', {writeTimeout: 100});
		const countWrites = (): number => memory.calls.filter(call => call === 'writeFileAtomic').length;

		change({count: 1});
		persistence.scheduleWrite();
		t.assert.strictEqual(fileText(), toJson({count: 1}));
		t.assert.strictEqual(persistence.hasUnwrittenChanges, false);

		// Inside `writeTimeout`: these wait
		change({count: 2});
		persistence.scheduleWrite();
		change({count: 3});
		persistence.scheduleWrite();
		t.assert.strictEqual(countWrites(), 1);
		t.assert.strictEqual(persistence.hasUnwrittenChanges, true);
		t.assert.strictEqual(fileText(), toJson({count: 1}));

		t.mock.timers.tick(100);
		t.assert.strictEqual(fileText(), toJson({count: 3}));
		t.assert.strictEqual(countWrites(), 2);
		t.assert.strictEqual(persistence.hasUnwrittenChanges, false);

		// The timer wrote the waiting change, so nothing waits anymore: the next change is written at once, and its timer writes nothing more
		change({count: 9});
		persistence.scheduleWrite();
		t.assert.strictEqual(countWrites(), 3);
		t.mock.timers.tick(100);
		t.assert.strictEqual(countWrites(), 3);

		// `writeNow()` does not wait: it writes the waiting change and stops the timer
		change({count: 4});
		persistence.scheduleWrite();
		change({count: 5});
		persistence.scheduleWrite();
		t.assert.strictEqual(countWrites(), 4);
		t.assert.strictEqual(persistence.hasUnwrittenChanges, true);

		persistence.writeNow();
		t.assert.strictEqual(fileText(), toJson({count: 5}));
		t.assert.strictEqual(persistence.hasUnwrittenChanges, false);
		t.assert.strictEqual(countWrites(), 5);

		t.mock.timers.tick(100);
		t.assert.strictEqual(countWrites(), 5);
	});
});

// What an app relies on when it forces the data to disk before it quits
describe('Conf - forced writes', () => {
	const readFile = (filePath: string): unknown => JSON.parse(fs.readFileSync(filePath, 'utf8'));

	it('sync mode - `writeToDisk()` writes a change that waits for `writeTimeout` before it returns', () => {
		const conf = new Conf({cwd: createTempDirectory(), writeTimeout: 60_000});
		conf.set('count', 1);
		// Waits for `writeTimeout`
		conf.set('count', 2);
		assert.strictEqual(conf.hasUnwrittenChanges, true);
		assert.deepStrictEqual(readFile(conf.path), {count: 1});

		conf.writeToDisk();
		assert.strictEqual(conf.hasUnwrittenChanges, false);
		assert.deepStrictEqual(readFile(conf.path), {count: 2});
	});

	it('async mode - `flush()` writes a change that waits for `writeTimeout` with no write in flight', async () => {
		const conf = new Conf({cwd: createTempDirectory(), mode: 'async', writeTimeout: 60_000});
		await conf.load();

		conf.set('count', 1);
		await until(() => !conf.hasUnwrittenChanges);

		// Waits for `writeTimeout`
		conf.set('count', 2);
		assert.strictEqual(conf.hasUnwrittenChanges, true);
		assert.deepStrictEqual(readFile(conf.path), {count: 1});

		await conf.flush();
		assert.strictEqual(conf.hasUnwrittenChanges, false);
		assert.deepStrictEqual(readFile(conf.path), {count: 2});
	});
});

describe('Persistence - write sequence', () => {
	it('sync mode - `flush()` and `writeNow()` write nothing when the data is on disk already', async () => {
		const {persistence, memory, change} = createStore('sync');

		await persistence.flush();
		assert.deepStrictEqual(memory.calls, []);

		change({foo: 'bar'});
		persistence.writeNow();
		memory.calls.length = 0;

		await persistence.flush();
		assert.deepStrictEqual(memory.calls, []);
	});

	it('sync mode - a timer that finds no waiting change writes nothing, and the next `scheduleWrite()` writes at once', (t: TestContext) => {
		t.mock.timers.enable({apis: ['setTimeout']});
		const {persistence, memory, change, fileText} = createStore('sync', {writeTimeout: 100});
		const countWrites = (): number => memory.calls.filter(call => call === 'writeFileAtomic').length;

		change({count: 1});
		persistence.scheduleWrite();
		t.assert.strictEqual(countWrites(), 1);

		t.mock.timers.tick(100);
		t.assert.strictEqual(countWrites(), 1);

		change({count: 2});
		persistence.scheduleWrite();
		t.assert.strictEqual(countWrites(), 2);
		t.assert.strictEqual(fileText(), toJson({count: 2}));
		t.assert.strictEqual(persistence.hasUnwrittenChanges, false);

		persistence.writeNow();
		t.mock.timers.reset();
	});
});

describe('Persistence - encryption', () => {
	it('async mode - a failed encryption is logged without the data, writes nothing, and leaves the change unwritten', async (t: TestContext) => {
		const logged = t.mock.method(console, 'error', () => {});
		const {persistence, memory, change} = createStore('async', {
			encryption: {
				async encrypt() {
					throw new Error('encryption unavailable');
				},
				decrypt: async data => data.toString(),
			},
		});

		change({secret: 'hunter2'});
		persistence.writeNow();
		await until(() => logged.mock.callCount() === 1);

		t.assert.deepStrictEqual(memory.calls, []);
		t.assert.strictEqual(persistence.hasUnwrittenChanges, true);
		const loggedText = inspect(logged.mock.calls[0]!.arguments);
		t.assert.ok(loggedText.includes('encryption unavailable'));
		t.assert.ok(!loggedText.includes('hunter2'));
	});

	it('async mode - `read()` passes on a failed decryption', async () => {
		const {persistence, memory, putFile} = createStore('async', {
			encryption: {
				encrypt: async data => Buffer.from(data),
				async decrypt() {
					throw new Error('decryption unavailable');
				},
			},
		});
		putFile('encrypted');

		// A failed decryption is tried once more before it is passed on: the file is read and decrypted twice
		await assert.rejects(async () => persistence.read(), {message: 'decryption unavailable'});
		assert.deepStrictEqual(memory.calls, ['readFile', 'readFile']);
	});

	it('async mode - the written file is what `read()` decrypts', async () => {
		const {persistence, change} = createStore('async', {encryption: createEncryption()});

		change({foo: 'bar'});
		persistence.writeNow();
		await persistence.flush();

		assert.deepStrictEqual(await persistence.read(), {data: {foo: 'bar'}});
	});
});

describe('steps', () => {
	it('`runSync()` hands each yielded value back and gives the result', () => {
		const result = runSync((function * () {
			const first = (yield 1) as number;
			const second = (yield first + 1) as number;
			return second * 10;
		})());

		assert.strictEqual(result, 20);
	});

	it('`runSync()` throws what the steps throw', () => {
		assert.throws(() => {
			runSync((function * () {
				yield undefined;
				throw new Error('steps failed');
			})());
		}, {message: 'steps failed'});
	});

	it('`runAsync()` starts the first step at once, awaits each yielded value, and hands the settled value back', async () => {
		const log: string[] = [];
		const result = runAsync((function * () {
			log.push('first step');
			const value = (yield Promise.resolve('settled')) as string;
			log.push(value);
			return 'done';
		})());

		assert.deepStrictEqual(log, ['first step']);
		assert.strictEqual(await result, 'done');
		assert.deepStrictEqual(log, ['first step', 'settled']);
	});

	it('`runAsync()` throws a rejection back in at the `yield`, where the steps can catch it', async () => {
		const result = await runAsync((function * () {
			try {
				yield Promise.reject(new Error('rejected'));
				return 'not caught';
			} catch (error: unknown) {
				return `caught ${(error as Error).message}`;
			}
		})());

		assert.strictEqual(result, 'caught rejected');
	});

	it('`runAsync()` rejects with what the steps throw, and with a rejection they do not catch', async () => {
		await assert.rejects(runAsync((function * () {
			yield undefined;
			throw new Error('steps failed');
		})()), {message: 'steps failed'});

		await assert.rejects(runAsync((function * () {
			yield Promise.reject(new Error('rejected'));
		})()), {message: 'rejected'});
	});
});

describe('Conf - persistence', () => {
	it('sync mode - `clearCache()` keeps the cache while a change waits for `writeTimeout`', () => {
		const conf = new Conf({cwd: createTempDirectory(), writeTimeout: 60_000});
		conf.set('count', 1);
		// Waits for `writeTimeout`
		conf.set('count', 2);
		// Another process changes the file in the meantime
		fs.writeFileSync(conf.path, JSON.stringify({count: 99}));

		// Reading the file now would lose the change that waits
		conf.clearCache();
		assert.strictEqual(conf.get('count'), 2);

		conf.writeToDisk();
		assert.deepStrictEqual(JSON.parse(fs.readFileSync(conf.path, 'utf8')), {count: 2});
		fs.writeFileSync(conf.path, JSON.stringify({count: 99}));
		conf.clearCache();
		assert.strictEqual(conf.get('count'), 99);
	});

	for (const mode of modes) {
		it(`${mode} mode - a config file that \`deserialize\` turns into \`undefined\` is an existing store: migrations run, \`initMigration\` does not`, async () => {
			const cwd = createTempDirectory();
			const configPath = path.join(cwd, 'config.json');
			fs.writeFileSync(configPath, '');
			const ran: string[] = [];

			const conf = new Conf({
				cwd,
				mode,
				projectVersion: '1.0.0',
				deserialize: () => undefined as unknown as Record<string, unknown>,
				migrations: {
					'1.0.0'() {
						ran.push('1.0.0');
					},
				},
				initMigration() {
					ran.push('initMigration');
				},
			});
			await conf.load();
			await conf.flush();

			assert.deepStrictEqual(ran, ['1.0.0']);
			assert.deepStrictEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')), {__internal__: {migrations: {version: '1.0.0'}}});
		});
	}
});
