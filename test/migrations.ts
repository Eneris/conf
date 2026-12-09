/* eslint-disable @typescript-eslint/naming-convention, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-empty-function, no-new -- Migration keys are version strings, stores hold loosely typed values, and tests pass no-op migrations and construct stores only for their side effects */
import process from 'node:process';
import fs from 'node:fs';
import path from 'node:path';
import {Buffer} from 'node:buffer';
import {setTimeout as delay} from 'node:timers/promises';
import {describe, it} from 'node:test';
import assert from 'node:assert/strict';
import Conf from '../source/index.js';
import {
	createMigrationTest,
	createMigrationOrderTracker,
	createVersionTest,
	specialCharacterData,
	generateLargeDataset,
	assertions,
	invalidDataScenarios,
	createTempDirectory,
	createNullProtoObject,
	createExistingConfig,
	getMigrationVersion,
	until,
} from '../test-support/utilities.js';

describe('Migrations', () => {
	// Edge case tests for migrations
	describe('Edge Cases', () => {
		it('migrations - semver range evaluation', () => {
			const {tracker, createMigration} = createMigrationOrderTracker();

			const {conf} = createMigrationTest({
				projectVersion: '1.8.0',
				migrations: {
					'>=1.0.0 <2.0.0': createMigration('range1'),
					'>=1.5.0': createMigration('range2'), // Should run
					'1.8.0': createMigration('exact'), // Exact match
					'>2.0.0': createMigration('future'), // Should not run
				},
			});

			// Should run applicable migrations
			assert.deepStrictEqual(tracker, ['range1', 'range2', 'exact']);
			assert.strictEqual(conf.get('future'), undefined);
		});

		it('migrations - execution order', () => {
			const {tracker, createMigration} = createMigrationOrderTracker();

			const {conf} = createMigrationTest({
				projectVersion: '3.0.0',
				migrations: {
					'1.0.0': createMigration('v1'),
					'1.5.0': createMigration('v1.5'),
					'2.0.0': createMigration('v2'),
					'3.0.0': createMigration('v3'),
				},
			});

			// Should execute all applicable migrations
			assert.deepStrictEqual(tracker, ['v1', 'v1.5', 'v2', 'v3']);
		});

		it('migrations - version skipping behavior', () => {
			const {tracker, createMigration} = createMigrationOrderTracker();

			// Start with version 1.0.0
			const {cwd} = createMigrationTest({
				projectVersion: '1.0.0',
				migrations: {
					'1.0.0': createMigration('v1'),
				},
			});

			assert.deepStrictEqual(tracker, ['v1']);

			// Jump directly to 3.0.0 (skip 2.0.0)
			tracker.length = 0;
			const conf2 = new Conf({
				cwd,
				projectVersion: '3.0.0',
				migrations: {
					'1.0.0': createMigration('v1'), // Won't run again
					'2.0.0': createMigration('v2'), // Should run
					'3.0.0': createMigration('v3'), // Should run
				},
			});

			assert.deepStrictEqual(tracker, ['v2', 'v3']);
		});

		it('migrations - idempotency and state consistency', () => {
			const {tracker, createMigration} = createMigrationOrderTracker();

			// First migration run
			const {conf: conf1, cwd} = createMigrationTest({
				projectVersion: '2.0.0',
				migrations: {
					'1.0.0': createMigration('v1'),
					'2.0.0': createMigration('v2'),
				},
			});

			const firstRunTracker = [...tracker];

			// Second run with same version
			tracker.length = 0;
			const conf2 = new Conf({
				cwd,
				projectVersion: '2.0.0',
				migrations: {
					'1.0.0': createMigration('v1'),
					'2.0.0': createMigration('v2'),
				},
			});

			// Should not run migrations again
			assert.deepStrictEqual(tracker, []);
			assert.deepStrictEqual(firstRunTracker, ['v1', 'v2']);
		});

		it('migrations - error handling and hook integration', () => {
			const hooks: Array<{version: string; phase: string}> = [];

			assert.throws(() => {
				createMigrationTest({
					projectVersion: '2.0.0',
					beforeEachMigration(store, context) {
						hooks.push({version: context.toVersion, phase: 'before'});
						if (context.toVersion === '1.5.0') {
							throw new Error('Hook prevented migration');
						}
					},
					migrations: {
						'1.0.0'(store) {
							store.set('v1', true);
						},
						'1.5.0'(store) {
							store.set('v1.5', true); // Should not execute
						},
						'2.0.0'(store) {
							store.set('v2', true); // Should not execute
						},
					},
				});
			}, /Hook prevented migration/v);

			// Hook should have been called for first two migrations only
			assert.deepStrictEqual(hooks, [
				{version: '1.0.0', phase: 'before'},
				{version: '1.5.0', phase: 'before'},
			]);
		});

		it('migrations - character encoding preservation', () => {
			const {conf: conf1, cwd} = createMigrationTest({
				projectVersion: '1.0.0',
				migrations: {
					'1.0.0'(store) {
						store.set('special', specialCharacterData);
					},
				},
			});

			// Verify special characters survive migration
			const special = conf1.get('special') as typeof specialCharacterData;
			assert.strictEqual(special.unicode, '🦄✨🌈 Unicode test');
			assert.strictEqual(special.mixedScripts, 'Hello 世界 🌍 مرحبا');
			assert.strictEqual(special.rtlText, 'العربية עברית');

			// Load again with new migration
			const conf2 = new Conf({
				cwd,
				projectVersion: '2.0.0',
				migrations: {
					'1.0.0'() {},
					'2.0.0'(store) {
						const storedSpecial = store.get('special') as typeof specialCharacterData;
						store.set('combined', Object.values(storedSpecial).join(' '));
					},
				},
			});

			// Verify characters still intact after second migration
			assert.ok((conf2.get('combined') as string | undefined)?.includes('🦄✨🌈'));
		});

		it('migrations - should save the project version as the initial migrated version', () => {
			const cwd = createTempDirectory();

			// The store does not exist yet, so there is nothing to migrate and it starts at the current project version.
			const conf = new Conf({
				cwd,
				projectVersion: '2.0.0',
				migrations: {
					'2.0.0'(store) {
						store.set('foo', 'bar');
					},
				},
			});

			assert.strictEqual(conf.get('foo'), undefined);
			assert.strictEqual(getMigrationVersion(conf), '2.0.0');
		});

		it('migrations - should not run migrations for a store that does not exist yet', () => {
			const cwd = createTempDirectory();
			const ran: string[] = [];

			const conf = new Conf({
				cwd,
				projectVersion: '2.0.0',
				defaults: {fromDefaults: true},
				migrations: {
					'1.0.0'() {
						ran.push('1.0.0');
					},
					'>=2.0.0'() {
						ran.push('>=2.0.0');
					},
				},
			});

			// There is no old data, so nothing may run against the new defaults.
			assert.deepStrictEqual(ran, []);
			assert.strictEqual(conf.get('fromDefaults'), true);
			assert.strictEqual(getMigrationVersion(conf), '2.0.0');
		});

		it('migrations - should run migrations for a store that exists without a recorded version', () => {
			const cwd = createTempDirectory();

			// An app that shipped before it had migrations leaves a config file without a version.
			createExistingConfig(cwd, {legacy: 'value'});

			const conf = new Conf({
				cwd,
				projectVersion: '2.0.0',
				migrations: {
					'2.0.0'(store) {
						store.set('migrated', true);
					},
				},
			});

			assert.strictEqual(conf.get('migrated'), true);
			assert.strictEqual(conf.get('legacy'), 'value');
			assert.strictEqual(getMigrationVersion(conf), '2.0.0');
		});

		it('initMigration - runs for a store created from scratch and keeps its changes', () => {
			const cwd = createTempDirectory();
			let calls = 0;

			const conf = new Conf({
				cwd,
				projectVersion: '1.0.0',
				initMigration(store) {
					calls++;
					store.set('initialized', true);
				},
			});

			assert.strictEqual(calls, 1);
			assert.strictEqual(conf.get('initialized'), true);
			assert.deepStrictEqual(JSON.parse(fs.readFileSync(conf.path, 'utf8')), {
				initialized: true,
				__internal__: {migrations: {version: '1.0.0'}},
			});
		});

		it('initMigration - does not run for a config file that already exists', () => {
			const cwd = createTempDirectory();
			createExistingConfig(cwd, {foo: 'bar'});
			let calls = 0;

			const conf = new Conf({
				cwd,
				projectVersion: '1.0.0',
				initMigration() {
					calls++;
				},
			});

			assert.strictEqual(calls, 0);
			assert.strictEqual(conf.get('foo'), 'bar');
		});

		it('initMigration - does not run again on the next construction', () => {
			const cwd = createTempDirectory();
			let calls = 0;
			const createConf = () => new Conf({
				cwd,
				projectVersion: '1.0.0',
				initMigration(store) {
					calls++;
					store.set('initialized', true);
				},
			});

			createConf();
			const conf = createConf();

			assert.strictEqual(calls, 1);
			assert.strictEqual(conf.get('initialized'), true);
		});

		it('initMigration - a no-op init without `migrations` or `defaults` still creates the file once', () => {
			const cwd = createTempDirectory();
			let calls = 0;
			const createConf = () => new Conf({
				cwd,
				projectVersion: '1.0.0',
				initMigration() {
					calls++;
				},
			});

			const conf = createConf();
			assert.strictEqual(fs.existsSync(conf.path), true);
			assert.strictEqual(getMigrationVersion(conf), '1.0.0');

			createConf();
			assert.strictEqual(calls, 1);
		});

		it('initMigration - runs instead of `migrations` and `beforeEachMigration` for a new store', () => {
			const cwd = createTempDirectory();
			const ran: string[] = [];

			const conf = new Conf({
				cwd,
				projectVersion: '2.0.0',
				beforeEachMigration() {
					ran.push('beforeEachMigration');
				},
				migrations: {
					'1.0.0'() {
						ran.push('1.0.0');
					},
					'2.0.0'() {
						ran.push('2.0.0');
					},
				},
				initMigration() {
					ran.push('initMigration');
				},
			});

			assert.deepStrictEqual(ran, ['initMigration']);
			assert.strictEqual(getMigrationVersion(conf), '2.0.0');
		});

		it('initMigration - rolls back and rethrows when it throws, and does not run again', () => {
			const cwd = createTempDirectory();
			let calls = 0;
			const createConf = () => new Conf({
				cwd,
				projectVersion: '1.0.0',
				initMigration(store) {
					calls++;
					store.set('partial', true);
					throw new Error('init failed');
				},
			});

			assert.throws(() => {
				createConf();
			}, (error: Error) => error.message.startsWith('Something went wrong during the migration!') && error.message.endsWith('init failed'));

			const data = JSON.parse(fs.readFileSync(path.join(cwd, 'config.json'), 'utf8')) as Record<string, unknown>;
			assert.deepStrictEqual(data, {__internal__: {migrations: {version: '1.0.0'}}});

			const conf = createConf();
			assert.strictEqual(calls, 1);
			assert.strictEqual(conf.get('partial'), undefined);
		});

		it('initMigration - requires `projectVersion`', () => {
			assert.throws(() => {
				new Conf({
					cwd: createTempDirectory(),
					initMigration() {},
				});
			}, {message: 'Please specify the `projectVersion` option.'});
		});

		it('initMigration - sees the defaults and writes them together with its own changes', () => {
			const cwd = createTempDirectory();
			let seen: unknown;

			const conf = new Conf({
				cwd,
				projectVersion: '1.0.0',
				defaults: {fromDefaults: true},
				initMigration(store) {
					seen = store.get('fromDefaults');
					store.set('initialized', true);
				},
			});

			assert.strictEqual(seen, true);
			assert.deepStrictEqual(JSON.parse(fs.readFileSync(conf.path, 'utf8')), {
				fromDefaults: true,
				initialized: true,
				__internal__: {migrations: {version: '1.0.0'}},
			});
		});

		it('initMigration - leaves an existing store with only `initMigration` alone on every later construction', () => {
			const cwd = createTempDirectory();
			let calls = 0;
			const createConf = (projectVersion: string) => new Conf({
				cwd,
				projectVersion,
				initMigration() {
					calls++;
				},
			});

			createConf('1.0.0').set('user', 'kept');
			createConf('1.0.0');
			const third = createConf('2.0.0');

			assert.strictEqual(calls, 1);
			assert.strictEqual(third.get('user'), 'kept');
			assert.strictEqual(third.has('__internal__'), false);
		});

		it('initMigration - the schema is checked after it ran', () => {
			const conf = new Conf({
				cwd: createTempDirectory(),
				projectVersion: '1.0.0',
				schema: {a: {type: 'number', default: 1}},
				initMigration(store) {
					store.set('a', 'not-a-number');
				},
			});

			// The violation is repaired: `a` is reset to its default
			assert.strictEqual(conf.get('a'), 1);
		});

		it('initMigration - a schema-invalid file is repaired when there are no `migrations` to fix it, also with `clearInvalidConfig`', () => {
			const cwd = createTempDirectory();
			createExistingConfig(cwd, {count: 'not-a-number'});
			let calls = 0;

			const conf = new Conf({
				cwd,
				projectVersion: '1.0.0',
				clearInvalidConfig: true,
				schema: {count: {type: 'number', default: 1}},
				initMigration() {
					calls++;
				},
			});

			assert.strictEqual(conf.get('count'), 1);
			assert.strictEqual(calls, 0);
		});

		it('initMigration - a schema-invalid file is repaired without `clearInvalidConfig` when there are no `migrations`', () => {
			const cwd = createTempDirectory();
			createExistingConfig(cwd, {count: 'not-a-number'});
			let calls = 0;

			const conf = new Conf({
				cwd,
				projectVersion: '1.0.0',
				schema: {count: {type: 'number', default: 1}},
				initMigration() {
					calls++;
				},
			});

			assert.strictEqual(conf.get('count'), 1);
			assert.strictEqual(calls, 0);
			// The repaired data replaces the file. Without `migrations` an existing store records no version.
			const configPath = path.join(cwd, 'config.json');
			assert.deepStrictEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')), {count: 1});
		});

		it('initMigration - what it wrote for a new store passes the schema on a later read', () => {
			const cwd = createTempDirectory();
			const schema = {count: {type: 'number', default: 1}} as const;
			const conf = new Conf({
				cwd,
				projectVersion: '1.0.0',
				schema,
				initMigration(store) {
					store.set('count', 7);
				},
			});

			assert.strictEqual(conf.get('count'), 7);

			// Re-reads the file, which now holds the version and the value init wrote
			conf.clearCache();
			assert.strictEqual(conf.get('count'), 7);
			assert.deepStrictEqual([...conf], [['count', 7]]);

			const second = new Conf({
				cwd,
				projectVersion: '1.0.0',
				schema,
				initMigration() {
					// Not called, the file exists
				},
			});
			assert.strictEqual(second.get('count'), 7);
		});

		it('initMigration - with `migrations` a versioned migration still sees the unvalidated file and `clearInvalidConfig` does not clear it', () => {
			const cwd = createTempDirectory();
			createExistingConfig(cwd, {count: 'not-a-number'});
			let seen: unknown;
			let initCalls = 0;

			const conf = new Conf({
				cwd,
				projectVersion: '1.0.0',
				clearInvalidConfig: true,
				schema: {count: {type: 'number', default: 1}},
				initMigration() {
					initCalls++;
				},
				migrations: {
					'1.0.0'(store) {
						seen = store.get('count');
						store.set('count', 5);
					},
				},
			});

			assert.strictEqual(seen, 'not-a-number');
			assert.strictEqual(conf.get('count'), 5);
			assert.strictEqual(initCalls, 0);
		});

		it('migrations - `clearInvalidConfig` still lets a migration repair a schema-invalid file', () => {
			const cwd = createTempDirectory();
			createExistingConfig(cwd, {count: 'not-a-number'});
			let seen: unknown;

			const conf = new Conf({
				cwd,
				projectVersion: '1.0.0',
				clearInvalidConfig: true,
				schema: {count: {type: 'number', default: 1}},
				migrations: {
					'1.0.0'(store) {
						// The file content reaches the migration as it is on disk, not cleared and not validated
						seen = store.get('count');
						store.set('count', 5);
					},
				},
			});

			assert.strictEqual(seen, 'not-a-number');
			assert.strictEqual(conf.get('count'), 5);
		});

		it('initMigration - runs again when the config file was deleted', () => {
			const cwd = createTempDirectory();
			let calls = 0;
			const createConf = () => new Conf({
				cwd,
				projectVersion: '1.0.0',
				initMigration() {
					calls++;
				},
			});

			const conf = createConf();
			fs.rmSync(conf.path);
			createConf();

			// Documented contract: init runs again only when the file is gone
			assert.strictEqual(calls, 2);
		});

		it('a store with `projectVersion` but neither `migrations` nor `initMigration` writes no file without a change', () => {
			const conf = new Conf({
				cwd: createTempDirectory(),
				projectVersion: '1.0.0',
				defaults: {},
			});

			assert.strictEqual(fs.existsSync(conf.path), false);
		});

		it('migrations - the recorded version survives every write path while hidden from readers', () => {
			const cwd = createTempDirectory();
			createExistingConfig(cwd, {legacy: 'value'});
			let calls = 0;
			const createConf = () => new Conf<Record<string, any>>({
				cwd,
				projectVersion: '1.0.0',
				defaults: {nested: {value: 'default'}, list: [1]},
				migrations: {
					'1.0.0'() {
						calls++;
					},
				},
			});

			const conf = createConf();
			assert.strictEqual(calls, 1);

			const writes: Record<string, () => void> = {
				'set(key, value)'() {
					conf.set('a', 1);
				},
				'set(object)'() {
					conf.set({a: 1, b: 2});
				},
				'delete'() {
					conf.delete('a');
				},
				'merge'() {
					conf.merge('nested', {other: true});
				},
				'mutate'() {
					conf.mutate('list', (list: number[]) => [...list, 2]);
				},
				'appendToArray'() {
					conf.appendToArray('list', 3);
				},
				'reset'() {
					conf.reset('nested.value');
				},
				'clear'() {
					conf.clear();
				},
				'store = {}'() {
					conf.store = {};
				},
			};

			const observations = [];
			for (const [name, write] of Object.entries(writes)) {
				write();

				observations.push({
					name,
					version: getMigrationVersion(conf),
					hasInternalKey: conf.has('__internal__'),
					isInternalKeyInStore: Object.keys(conf.store).includes('__internal__'),
				});
			}

			assert.deepStrictEqual(observations, Object.keys(writes).map(name => ({
				name,
				version: '1.0.0',
				hasInternalKey: false,
				isInternalKeyInStore: false,
			})));

			// Reopening re-runs nothing, so the version was never lost on the way
			createConf();
			assert.strictEqual(calls, 1);
		});

		it('migrations - the recorded version survives a failed write and a rejected whole-store assignment', () => {
			const cwd = createTempDirectory();
			createExistingConfig(cwd, {a: 1});
			let calls = 0;
			const createConf = () => new Conf({
				cwd,
				projectVersion: '1.0.0',
				schema: {a: {type: 'number'}},
				migrations: {
					'1.0.0'() {
						calls++;
					},
				},
			});

			const conf = createConf();
			assert.throws(() => {
				conf.set('a', 'nope');
			}, {message: /Config schema violation/v});
			assert.throws(() => {
				conf.store = {a: 'nope'};
			}, {message: /Config schema violation/v});

			assert.strictEqual(getMigrationVersion(conf), '1.0.0');
			createConf();
			assert.strictEqual(calls, 1);
		});

		it('should not move the recorded version backwards when an older project version opens the store', () => {
			const cwd = createTempDirectory();
			createExistingConfig(cwd, {seed: true});

			const ran: string[] = [];

			new Conf({
				cwd,
				projectVersion: '2.0.0',
				migrations: {
					'2.0.0'(store) {
						ran.push('2.0.0');
						store.set('phase', 'two');
					},
				},
			});

			assert.deepStrictEqual(ran, ['2.0.0']);
			new Conf({cwd}).set('user', 'kept');

			// An older app opens the same file. Nothing may run, and it must not claim the store is at its own version.
			new Conf({
				cwd,
				projectVersion: '1.0.0',
				migrations: {
					'1.0.0'() {
						ran.push('1.0.0');
					},
					'2.0.0'() {
						ran.push('2.0.0');
					},
				},
			});

			assert.deepStrictEqual(ran, ['2.0.0']);
			assert.strictEqual(getMigrationVersion(new Conf({cwd, projectVersion: '1.0.0'})), '2.0.0');
			assert.strictEqual(new Conf({cwd, projectVersion: '1.0.0'}).get('phase'), 'two');
			assert.strictEqual(new Conf({cwd, projectVersion: '1.0.0'}).get('user'), 'kept');

			// Opening with the newer version again must not run the migration a second time.
			new Conf({
				cwd,
				projectVersion: '2.0.0',
				migrations: {
					'2.0.0'() {
						ran.push('2.0.0');
					},
				},
			});

			assert.deepStrictEqual(ran, ['2.0.0']);
			assert.strictEqual(new Conf({cwd, projectVersion: '2.0.0'}).get('user'), 'kept');
		});

		it('should not move the recorded version backwards when a downgrade runs a range migration', () => {
			const cwd = createTempDirectory();
			createExistingConfig(cwd, {__internal__: {migrations: {version: '2.0.0'}}});

			const ran: string[] = [];

			new Conf({
				cwd,
				projectVersion: '1.0.0',
				migrations: {
					'>=1.0.0'() {
						ran.push('>=1.0.0');
					},
				},
			});

			assert.deepStrictEqual(ran, []);
			assert.strictEqual(getMigrationVersion(new Conf({cwd, projectVersion: '1.0.0'})), '2.0.0');
		});

		it('should run the steps between two versions exactly once across a downgrade and an upgrade', () => {
			const cwd = createTempDirectory();
			createExistingConfig(cwd, {seed: true});

			const ran: string[] = [];
			const migrations = {
				'1.5.0'() {
					ran.push('1.5.0');
				},
				'2.0.0'() {
					ran.push('2.0.0');
				},
				'3.0.0'() {
					ran.push('3.0.0');
				},
			};

			new Conf({cwd, projectVersion: '3.0.0', migrations});
			assert.deepStrictEqual(ran, ['1.5.0', '2.0.0', '3.0.0']);

			ran.length = 0;
			new Conf({cwd, projectVersion: '2.0.0', migrations});
			assert.deepStrictEqual(ran, []);

			ran.length = 0;
			new Conf({cwd, projectVersion: '3.0.0', migrations});
			assert.deepStrictEqual(ran, []);
		});

		it('should not run a step the recorded version already covers when the project version is older', () => {
			const cwd = createTempDirectory();
			createExistingConfig(cwd, {__internal__: {migrations: {version: '2.0.0'}}});

			const ran: string[] = [];

			const conf = new Conf({
				cwd,
				projectVersion: '1.0.0',
				migrations: {
					'1.0.0'() {
						ran.push('1.0.0');
					},
					'2.0.0'() {
						ran.push('2.0.0');
					},
				},
			});

			assert.deepStrictEqual(ran, []);
			assert.strictEqual(getMigrationVersion(conf), '2.0.0');
		});

		it('migrations - should save the project version when a migration occurs', () => {
			const cwd = createTempDirectory();
			createExistingConfig(cwd);

			let conf = new Conf({
				cwd,
				projectVersion: '1.0.0',
				migrations: {
					'1.0.0'(store) {
						store.set('foo', 'bar');
					},
				},
			});

			assert.strictEqual(conf.get('foo'), 'bar');
			assert.strictEqual(getMigrationVersion(conf), '1.0.0');

			conf = new Conf({
				cwd,
				projectVersion: '2.0.0',
				migrations: {
					'1.0.0'(store) {
						store.set('foo', 'bar');
					},
					'1.0.1'(store) {
						store.set('foo', 'baz');
					},
					'2.0.0'(store) {
						store.set('foo', 'bazel');
					},
				},
			});

			assert.strictEqual(conf.get('foo'), 'bazel');
			assert.strictEqual(getMigrationVersion(conf), '2.0.0');
		});

		it('migrations - should NOT run the migration when the version does not change', () => {
			const cwd = createTempDirectory();
			createExistingConfig(cwd);

			let conf = new Conf({
				cwd,
				projectVersion: '1.0.0',
				migrations: {
					'1.0.0'(store) {
						store.set('foo', 'bar');
					},
				},
			});

			assert.strictEqual(conf.get('foo'), 'bar');

			conf = new Conf({
				cwd,
				projectVersion: '1.0.0',
				migrations: {
					'1.0.0'(store) {
						store.set('foo', 'baz');
					},
				},
			});

			assert.strictEqual(conf.get('foo'), 'bar');
		});

		it('migrations - should cleanup migrations with range conditions', () => {
			const cwd = createTempDirectory();
			createExistingConfig(cwd);

			let conf = new Conf({
				cwd,
				projectVersion: '1.0.0',
				migrations: {
					'>=1.0.0'(store) {
						store.set('foo', 'bar');
					},
				},
			});

			assert.strictEqual(conf.get('foo'), 'bar');
			assert.strictEqual(getMigrationVersion(conf), '1.0.0');

			conf = new Conf({
				cwd,
				projectVersion: '2.0.0',
				migrations: {
					'>=1.0.0 <2.0.0'(store) {
						store.set('foo', 'baz');
					},
					'>=2.0.0'(store) {
						store.set('foo', 'bazel');
					},
				},
			});

			assert.strictEqual(conf.get('foo'), 'bazel');
			assert.strictEqual(getMigrationVersion(conf), '2.0.0');
		});

		it('migrations - should cleanup migrations with non-numeric values', () => {
			const cwd = createTempDirectory();
			createExistingConfig(cwd);

			let conf = new Conf({
				cwd,
				projectVersion: '1.0.0-alpha',
				migrations: {
					'1.0.0-alpha'(store) {
						store.set('foo', 'bar');
					},
				},
			});

			assert.strictEqual(conf.get('foo'), 'bar');
			assert.strictEqual(getMigrationVersion(conf), '1.0.0-alpha');

			conf = new Conf({
				cwd,
				projectVersion: '1.0.0-beta',
				migrations: {
					'1.0.0-alpha'(store) {
						store.set('foo', 'baz');
					},
					'1.0.0-beta'(store) {
						store.set('foo', 'bazel');
					},
				},
			});

			assert.strictEqual(conf.get('foo'), 'bazel');
			assert.strictEqual(getMigrationVersion(conf), '1.0.0-beta');
		});

		it('migrations - should NOT throw when project version is unspecified and there are no migrations', () => {
			const cwd = createTempDirectory();

			const conf = new Conf({cwd});
			conf.set('foo', 'bar');
			assert.strictEqual(conf.get('foo'), 'bar');
		});

		it('migrations - should not create migration metadata when migrations are not needed', () => {
			const cwd = createTempDirectory();
			const conf = new Conf({cwd, projectVersion: '1.0.0'});
			assert.strictEqual(fs.existsSync(conf.path), false);
		});

		it('migrations error handling - should rollback changes if a migration failed', () => {
			const cwd = createTempDirectory();

			const conf1 = new Conf({
				cwd,
				projectVersion: '1.0.0',
			});
			conf1.set('foo', 'bar');

			assert.throws(() => {
				new Conf({
					cwd,
					projectVersion: '2.0.0',
					migrations: {
						'1.5.0'(store) {
							store.set('foo', 'baz');
						},
						'2.0.0'() {
							throw new Error('Oops! This migration failed');
						},
					},
				});
			}, /Oops! This migration failed/v);

			// Verify that successful migration 1.5.0 was preserved
			// but failed migration 2.0.0 was rolled back
			const conf2 = new Conf({
				cwd,
				projectVersion: '1.0.0',
			});

			assert.strictEqual(conf2.get('foo'), 'baz'); // 1.5.0 succeeded, so its changes persist
			assert.strictEqual(getMigrationVersion(conf2), '1.5.0'); // Version should reflect last successful migration
		});

		it('migrations - should not record a range version when a later migration fails', () => {
			const cwd = createTempDirectory();
			createExistingConfig(cwd);

			const migrations = {
				'>=1.0.0'(store: Conf) {
					store.set('rangeMigrationRan', true);
				},
				'1.5.0'() {
					throw new Error('a later migration failed');
				},
			};

			assert.throws(() => {
				new Conf({cwd, projectVersion: '2.0.0', migrations});
			}, /a later migration failed/v);

			// Nothing is recorded for the range
			const configPath = path.join(cwd, 'config.json');
			const data = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {__internal__?: unknown};
			assert.strictEqual(data.__internal__, undefined);

			// Recording `>=1.0.0` would make every later construction throw `Invalid Version`, because a range cannot be compared as a version.
			assert.throws(() => {
				new Conf({cwd, projectVersion: '2.0.0', migrations});
			}, /a later migration failed/v);

			assert.strictEqual(getMigrationVersion(new Conf({cwd, projectVersion: '2.0.0'})), undefined);
		});

		it('migrations - should recover when the file holds a range version from an earlier failure', () => {
			const cwd = createTempDirectory();
			fs.writeFileSync(
				path.join(cwd, 'config.json'),
				JSON.stringify({__internal__: {migrations: {version: '>=1.0.0'}}}),
			);

			// This used to throw `Invalid Version: >=1.0.0`, leaving the store impossible to open.
			const conf = new Conf({
				cwd,
				projectVersion: '2.0.0',
				migrations: {
					'1.5.0'(store) {
						store.set('migrated', true);
					},
				},
			});

			assert.strictEqual(conf.get('migrated'), true);
			assert.strictEqual(getMigrationVersion(conf), '2.0.0');
		});

		it('migrations - should not expose the internal key', () => {
			const cwd = createTempDirectory();
			createExistingConfig(cwd);

			const conf = new Conf({
				cwd,
				projectVersion: '1.0.0',
				migrations: {
					'1.0.0'(store) {
						store.set('foo', 'bar');
					},
				},
			});

			assert.deepStrictEqual(conf.store, createNullProtoObject({foo: 'bar'}));
			assert.strictEqual(conf.get('__internal__'), undefined);
			assert.strictEqual(conf.has('__internal__'), false);
			assert.strictEqual(conf.size, 1);
			assert.deepStrictEqual([...conf], [['foo', 'bar']]);

			// The version is still persisted.
			assert.strictEqual(getMigrationVersion(conf), '1.0.0');
		});

		it('migrations - does not leak the internal key to the object it was given when an assignment fails', () => {
			const conf = new Conf({
				cwd: createTempDirectory(),
				projectVersion: '1.0.0',
				schema: {a: {type: 'number', default: 1}},
				migrations: {
					'1.0.0'() {
						// Only here so the config has an internal key.
					},
				},
			});

			const handedBack = conf.store;
			handedBack.a = 'not-a-number';

			assert.throws(() => {
				conf.store = handedBack;
			}, {message: 'Config schema violation: `a` must be number'});

			assert.ok(!('__internal__' in handedBack));
			assert.strictEqual(conf.get('a'), 1);
			assert.deepStrictEqual([...conf], [['a', 1]]);
			assert.strictEqual(conf.size, 1);
		});

		it('migrations - keeps `__internal__` on disk across a whole-store write while hidden from readers', () => {
			const cwd = createTempDirectory();
			let migrationCalls = 0;
			const createConf = () => new Conf({
				cwd,
				projectVersion: '1.0.0',
				migrations: {
					'1.0.0'() {
						migrationCalls++;
					},
				},
			});

			const conf = createConf();
			conf.store = {foo: 1};

			assert.deepStrictEqual(conf.store, createNullProtoObject({foo: 1}));
			assert.deepStrictEqual([...conf], [['foo', 1]]);
			assert.strictEqual(conf.has('__internal__'), false);
			assert.strictEqual(conf.get('__internal__'), undefined);
			assert.strictEqual(conf.size, 1);
			assert.strictEqual(getMigrationVersion(conf), '1.0.0');

			// The recorded version survived the write, so reopening runs no migration again
			const callsBeforeReopen = migrationCalls;
			createConf();
			assert.strictEqual(migrationCalls, callsBeforeReopen);
		});

		it('migrations - should preserve internal data when store is overwritten', () => {
			const cwd = createTempDirectory();

			// Create initial config with migration
			const conf1 = new Conf({
				cwd,
				projectVersion: '1.0.0',
				migrations: {
					'1.0.0'(store) {
						store.set('test', 'value1');
					},
				},
			});

			assert.strictEqual(getMigrationVersion(conf1), '1.0.0');

			// Overwrite the entire store
			conf1.store = {newData: 'test'};

			// Verify internal data was preserved
			assert.strictEqual(getMigrationVersion(conf1), '1.0.0');
		});

		it('migrations - should preserve internal data when store is set to empty object', () => {
			const cwd = createTempDirectory();

			const conf = new Conf({
				cwd,
				projectVersion: '1.0.0',
				migrations: {
					'1.0.0'(store) {
						store.set('foo', 'bar');
					},
				},
			});

			assert.strictEqual(getMigrationVersion(conf), '1.0.0');

			// Clear the store
			conf.store = {};

			// Verify internal data was preserved
			assert.strictEqual(getMigrationVersion(conf), '1.0.0');
		});

		it('migrations - should preserve internal data without dot notation access', () => {
			const cwd = createTempDirectory();

			const conf = new Conf({
				cwd,
				projectVersion: '1.0.0',
				accessPropertiesByDotNotation: false,
				migrations: {
					'1.0.0'(store) {
						store.set('test', 'value');
					},
				},
			});

			// Set the entire store
			conf.store = {newData: 'test'};

			// Verify internal data was preserved
			assert.strictEqual(getMigrationVersion(conf), '1.0.0');
		});
	});

	// Critical edge cases that could cause real-world failures
	describe('Critical Edge Cases', () => {
		it('migrations - atomic rollback on mid-migration failure', () => {
			const {createMigration} = createMigrationOrderTracker();
			const {conf: conf1, cwd} = createMigrationTest({
				projectVersion: '1.0.0',
				migrations: {'1.0.0': createMigration('initial')},
			});

			assert.strictEqual(conf1.get('initial'), true);

			// Test rollback on failure during multi-step migration
			assert.throws(() => {
				new Conf({
					cwd,
					projectVersion: '3.0.0',
					migrations: {
						'1.5.0': createMigration('v1.5'),
						'2.0.0'(store) {
							store.set('beforeError', 'value');
							throw new Error('Critical failure at v2.0.0');
						},
						'3.0.0': createMigration('v3'),
					},
				});
			}, /Critical failure at v2\.0\.0/v);

			// Verify partial rollback - successful migrations are kept
			const conf2 = new Conf({cwd, projectVersion: '1.0.0'});
			assert.ok(conf2.has('v1.5')); // 1.5.0 succeeded, should be kept
			assert.ok(!conf2.has('beforeError')); // 2.0.0 failed, should be rolled back
			assert.ok(!conf2.has('v3')); // 3.0.0 never ran
			assert.strictEqual(getMigrationVersion(conf2), '1.5.0'); // Last successful migration
		});

		it('migrations - complex version predicates with pre-release', () => {
			const {tracker, createMigration} = createMigrationOrderTracker();

			const {conf} = createMigrationTest({
				projectVersion: '2.0.0-beta.3',
				migrations: {
					'1.0.0': createMigration('stable1'),
					'2.0.0-alpha': createMigration('alpha'),
					'2.0.0-beta.1': createMigration('beta1'),
					'2.0.0-beta.2': createMigration('beta2'),
					'2.0.0-beta.3': createMigration('beta3'),
					'2.0.0-rc': createMigration('rc'), // Should not run
					'2.0.0': createMigration('stable2'), // Should not run
				},
			});

			assert.deepStrictEqual(tracker, ['stable1', 'alpha', 'beta1', 'beta2', 'beta3']);
			assert.strictEqual(conf.get('rc'), undefined);
			assert.strictEqual(conf.get('stable2'), undefined);
		});

		it('migrations - data corruption recovery', () => {
			// Test recovery from malformed JSON
			const cwd = createTempDirectory();
			const configPath = path.join(cwd, 'config.json');

			// Write corrupted JSON directly
			fs.writeFileSync(configPath, '{"test": "value", invalid json}');

			// Should handle corrupted data gracefully with clearInvalidConfig
			const conf = new Conf({
				cwd,
				projectVersion: '1.0.0',
				clearInvalidConfig: true,
				migrations: {
					'1.0.0'(store) {
						store.set('recovered', true);
					},
				},
			});

			assert.strictEqual(conf.get('recovered'), true, 'Should recover from corrupted JSON');
		});

		it('migrations - concurrent modification detection', () => {
			const {conf: conf1, cwd} = createMigrationTest({
				projectVersion: '1.0.0',
				migrations: {
					'1.0.0'(store) {
						store.set('counter', 0);
					},
				},
			});

			// Simulate concurrent modifications during migration
			const results: number[] = [];
			const instances = Array.from({length: 3}, (_, index) => {
				try {
					const conf = new Conf({
						cwd,
						projectVersion: '2.0.0',
						migrations: {
							'2.0.0'(store) {
								const current = store.get('counter') as number;
								// Simulate processing delay
								const start = Date.now();
								while (Date.now() - start < 10) {/* Delay */}
								store.set('counter', current + 1);
								store.set(`instance${index}`, true);
							},
						},
					});
					results.push(conf.get('counter') as number);
					return conf;
				} catch {
					results.push(-1);
					return null;
				}
			}).filter(Boolean);

			// At least one instance should have succeeded
			assert.ok(instances.length > 0, 'At least one instance should succeed');

			// The successful instance should have consistent state
			const successfulConf = instances[0]!;
			assert.ok(successfulConf.has('counter'));
			assert.strictEqual(getMigrationVersion(successfulConf), '2.0.0');
		});

		it('migrations - memory pressure with large datasets', () => {
			if (process.env.CI !== undefined && process.env.CI !== '') {
				// Skip memory-intensive test in CI
				return;
			}

			const largeData = generateLargeDataset(10_000); // 10k entries

			const {conf: conf1, cwd} = createMigrationTest({
				projectVersion: '1.0.0',
				migrations: {
					'1.0.0'(store) {
						store.set('largeData', largeData);
					},
				},
			});

			const memBefore = process.memoryUsage().heapUsed;

			// Migration that processes large dataset
			const conf2 = new Conf({
				cwd,
				projectVersion: '2.0.0',
				migrations: {
					'2.0.0'(store) {
						const data = store.get('largeData') as typeof largeData;
						const transformed = Object.fromEntries(Object.entries(data).map(([key, value]) => [
							`new_${key}`,
							{...value, processed: true},
						]));
						store.set('transformedData', transformed);
						store.delete('largeData');
					},
				},
			});

			const memAfter = process.memoryUsage().heapUsed;
			const memIncrease = (memAfter - memBefore) / 1024 / 1024; // MB

			// Memory increase should be reasonable (< 200MB for 10k items)
			// Note: Node.js memory management can vary, especially with large object transformations

			// Disabled since cache layer defeats purpose of test
			// TODO: Add dynamic option to disable cache for datasets that are too large

			// assert.ok(memIncrease < 200, `Memory increase too high: ${memIncrease.toFixed(2)}MB`);

			// Verify transformation completed
			assert.ok(!conf2.has('largeData'));
			assert.ok(conf2.has('transformedData'));
			const transformed = conf2.get('transformedData') as any;
			assert.ok(Object.keys(transformed).every(key => key.startsWith('new_')));
		});

		it('migrations - schema evolution with breaking changes', () => {
			const {conf: conf1, cwd} = createMigrationTest({
				projectVersion: '1.0.0',
				migrations: {
					'1.0.0'(store) {
						store.set('user', {
							name: 'John Doe',
							email: 'john@example.com',
							age: 30,
						});
					},
				},
			});

			// Migration with breaking schema changes
			const conf2 = new Conf({
				cwd,
				projectVersion: '2.0.0',
				migrations: {
					'2.0.0'(store) {
						const user = store.get('user') as {name: string; email: string; age: number};
						// Breaking change: split name, change age to birthYear
						const [firstName = '', lastName = ''] = user.name.split(' ', 2);
						store.set('user', {
							firstName,
							lastName,
							email: user.email,
							birthYear: new Date().getFullYear() - user.age,
						});
					},
				},
				schema: {
					user: {
						type: 'object',
						properties: {
							firstName: {type: 'string'},
							lastName: {type: 'string'},
							email: {type: 'string', format: 'email'},
							birthYear: {type: 'integer'},
						},
						required: ['firstName', 'lastName', 'email', 'birthYear'],
					},
				},
			});

			const user = conf2.get('user') as {firstName: string; lastName: string; email: string; birthYear: number};
			assert.strictEqual(user.firstName, 'John');
			assert.strictEqual(user.lastName, 'Doe');
			assert.strictEqual(user.email, 'john@example.com');
			assert.strictEqual(user.birthYear, new Date().getFullYear() - 30);
		});

		it('migrations - encoding stability across platforms', () => {
			const binaryData = Buffer.from([0xFF, 0xFE, 0x00, 0x01, 0xDE, 0xAD, 0xBE, 0xEF]);
			const base64Data = binaryData.toString('base64');

			const {conf: conf1, cwd} = createMigrationTest({
				projectVersion: '1.0.0',
				migrations: {
					'1.0.0'(store) {
						store.set('binary', base64Data);
						store.set('newlines', 'line1\r\nline2\nline3\r');
						store.set('unicode', '\u{0}\u{FFFF}\u{10000}'); // Null, max BMP, surrogate pair
					},
				},
			});

			// Verify data integrity after migration
			const conf2 = new Conf({
				cwd,
				projectVersion: '2.0.0',
				migrations: {
					'2.0.0'(store) {
						const binary = store.get('binary') as string;
						const decoded = Buffer.from(binary, 'base64');
						assert.deepStrictEqual(decoded, binaryData, 'Binary data corrupted');

						const newlines = store.get('newlines');
						assert.ok((newlines as string).includes('\r\n'), 'CRLF lost');
						assert.ok((newlines as string).includes('\n'), 'LF lost');

						store.set('migrated', true);
					},
				},
			});

			assert.strictEqual(conf2.get('migrated'), true);
		});

		it('migrations - file system edge cases', () => {
			const {conf: conf1, cwd} = createMigrationTest({
				projectVersion: '1.0.0',
				migrations: {
					'1.0.0'(store) {
						store.set('test', 'initial');
					},
				},
			});

			const configPath = path.join(cwd, 'config.json');

			// Note: Atomic writes can succeed even on read-only files by writing to temp and renaming
			// So we test that migrations work even with read-only files (which is actually good behavior)
			// Windows and root ignore the read-only mode, so there the file stays writable
			if (process.platform !== 'win32' && process.getuid?.() !== 0) {
				fs.chmodSync(configPath, 0o444); // Read-only
			}

			// Should NOT throw - atomic writes work around read-only files
			const conf2 = new Conf({
				cwd,
				projectVersion: '2.0.0',
				migrations: {
					'2.0.0'(store) {
						store.set('test', 'modified');
					},
				},
			});

			assert.strictEqual(conf2.get('test'), 'modified', 'Migration should succeed despite read-only file');

			fs.chmodSync(configPath, 0o644); // Restore write permission

			// Test missing directory recovery. The store does not exist, so no migration runs, but it still has to be created and be usable.
			fs.rmSync(cwd, {recursive: true, force: true});

			const conf3 = new Conf({
				cwd,
				projectVersion: '2.0.0',
				migrations: {
					'2.0.0'(store) {
						store.set('recovered', true);
					},
				},
			});

			assert.strictEqual(getMigrationVersion(conf3), '2.0.0', 'Should recover from missing directory');

			conf3.set('recovered', true);
			assert.strictEqual(conf3.get('recovered'), true, 'Should be usable after recovering from a missing directory');
		});

		it('migrations - version normalization edge cases', () => {
			const versions = [
				'1.0.0',
				'1.0.0-alpha',
				'1.0.0-alpha.1',
				'1.0.0-0.3.7',
				'1.0.0-x.7.z.92',
				'1.0.0+20130313144700',
				'1.0.0-beta+exp.sha.5114f85',
			];

			const results = [];
			for (const version of versions) {
				const {conf} = createMigrationTest({
					projectVersion: version,
					migrations: {
						[version](store) {
							store.set('version', version);
						},
					},
				});

				results.push({version, stored: conf.get('version'), migrated: getMigrationVersion(conf)});
			}

			assert.deepStrictEqual(results, versions.map(version => ({version, stored: version, migrated: version})));
		});

		it('migrations - recovery from partial migration state', () => {
			const {conf: conf1, cwd} = createMigrationTest({
				projectVersion: '1.0.0',
				migrations: {
					'1.0.0'(store) {
						store.set('step1', true);
					},
				},
			});

			// Simulate partial migration by manually setting version
			const configPath = path.join(cwd, 'config.json');
			const data = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
			data.__internal__ = {migrations: {version: '1.5.0'}}; // Manually set to intermediate version
			fs.writeFileSync(configPath, JSON.stringify(data, null, '\t'));

			// Should recover and continue from partial state
			const conf2 = new Conf({
				cwd,
				projectVersion: '2.0.0',
				migrations: {
					'1.0.0'(store) {
						store.set('step1_retry', true); // Should not run
					},
					'1.5.0'(store) {
						store.set('step2', true); // Should not run again
					},
					'2.0.0'(store) {
						store.set('step3', true); // Should run
					},
				},
			});

			assert.strictEqual(conf2.get('step1'), true);
			assert.strictEqual(conf2.get('step1_retry'), undefined);
			assert.strictEqual(conf2.get('step2'), undefined); // Wasn't run initially
			assert.strictEqual(conf2.get('step3'), true);
			assertions.migrationStatePreserved(conf2, '2.0.0');
		});
	});

	// The timeout turns a promise that never settles into a failure
	describe('Async mode', {timeout: 30_000}, () => {
		const createStoreFile = (data: Record<string, unknown>): {cwd: string; configPath: string} => {
			const cwd = createTempDirectory();
			const configPath = path.join(cwd, 'config.json');
			fs.writeFileSync(configPath, JSON.stringify(data, null, '\t'));
			return {cwd, configPath};
		};

		const readStoreFile = (configPath: string): unknown => JSON.parse(fs.readFileSync(configPath, 'utf8'));

		it('async migrations - keeps `__internal__` on disk across a whole-store write while hidden from readers', async () => {
			const cwd = createTempDirectory();
			let migrationCalls = 0;
			const createConf = () => new Conf({
				cwd,
				mode: 'async',
				projectVersion: '1.0.0',
				migrations: {
					'1.0.0'() {
						migrationCalls++;
					},
				},
			});

			const conf = createConf();
			await conf.load();
			conf.store = {foo: 1};

			assert.deepStrictEqual(conf.store, createNullProtoObject({foo: 1}));
			assert.deepStrictEqual([...conf], [['foo', 1]]);
			assert.strictEqual(conf.has('__internal__'), false);
			assert.strictEqual(conf.get('__internal__'), undefined);
			assert.strictEqual(conf.size, 1);

			await conf.flush();
			assert.strictEqual(getMigrationVersion(conf), '1.0.0');

			// The recorded version survived the write, so reopening runs no migration again
			const callsBeforeReopen = migrationCalls;
			await createConf().load();
			assert.strictEqual(migrationCalls, callsBeforeReopen);
		});

		it('async migrations - does not run migrations for a store that does not exist yet', async () => {
			const cwd = createTempDirectory();
			const ran: string[] = [];

			const conf = new Conf({
				cwd,
				mode: 'async',
				projectVersion: '2.0.0',
				defaults: {fromDefaults: true},
				async beforeEachMigration() {
					ran.push('beforeEachMigration');
				},
				migrations: {
					async '1.0.0'() {
						ran.push('1.0.0');
					},
					'>=2.0.0'() {
						ran.push('>=2.0.0');
					},
				},
			});

			await conf.load();
			await conf.flush();

			// There is no old data, so nothing may run against the new defaults.
			assert.deepStrictEqual(ran, []);
			assert.strictEqual(conf.get('fromDefaults'), true);
			assert.strictEqual(getMigrationVersion(conf), '2.0.0');
		});

		it('async migrations - awaits every hook and migration in version order', async () => {
			const log: string[] = [];
			const {cwd} = createStoreFile({});
			const createConf = () => new Conf({
				cwd,
				mode: 'async',
				projectVersion: '2.0.0',
				async beforeEachMigration(_store, context) {
					log.push(`hook ${context.toVersion} start`);
					await delay(5);
					log.push(`hook ${context.toVersion} end`);
				},
				migrations: {
					async '1.0.0'(store) {
						log.push('1.0.0 start');
						await delay(10);
						store.set('first', true);
						log.push('1.0.0 end');
					},
					'2.0.0'(store) {
						// Sees what the awaited migration before it has staged
						log.push(`2.0.0 first=${String(store.get('first'))}`);
						store.set('second', true);
					},
				},
			});

			const conf = createConf();
			await conf.load();
			assert.deepStrictEqual(log, [
				'hook 1.0.0 start',
				'hook 1.0.0 end',
				'1.0.0 start',
				'1.0.0 end',
				'hook 2.0.0 start',
				'hook 2.0.0 end',
				'2.0.0 first=true',
			]);
			assert.strictEqual(conf.get('first'), true);
			assert.strictEqual(conf.get('second'), true);

			await conf.flush();
			assert.strictEqual(getMigrationVersion(conf), '2.0.0');
			assert.deepStrictEqual(readStoreFile(conf.path), {
				first: true,
				second: true,
				__internal__: {migrations: {version: '2.0.0'}},
			});

			// Nothing runs again for the same version
			log.length = 0;
			const reopened = createConf();
			await reopened.load();
			await reopened.flush();
			assert.deepStrictEqual(log, []);
			assert.strictEqual(reopened.get('second'), true);
		});

		it('async migrations - other callers can neither read nor change an open migration, and nothing is written or reported before the load finishes', async () => {
			const original = {legacy: 'value'};
			const {cwd, configPath} = createStoreFile(original);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();

			// A subclass that forces a write on `clear()`
			class ForcedWriteStore extends Conf {
				override clear(): void {
					super.clear();
					this.writeToDisk();
				}
			}

			const conf = new ForcedWriteStore({
				cwd,
				mode: 'async',
				writeTimeout: 10,
				projectVersion: '1.0.0',
				migrations: {
					async '1.0.0'(store) {
						store.clear();
						store.set('draft', true);
						store.writeToDisk();
						entered.resolve();
						await release.promise;
						// The migration still has its staged data after the `await`
						assert.strictEqual(store.get('draft'), true);
						assert.strictEqual(store.has('legacy'), false);
						store.set('migrated', true);
					},
				},
			});

			let changeEvents = 0;
			conf.events.addEventListener('change', () => {
				changeEvents++;
			});

			const loading = conf.load();
			await entered.promise;

			// Another caller that holds the same instance can neither read the data, unfinished as it is, nor change it. The migration's own reads, after its `await` above, still work.
			assert.strictEqual(conf.isLoaded, false);
			assert.throws(() => {
				conf.get('draft');
			}, {message: /not loaded/v});
			assert.throws(() => {
				conf.has('legacy');
			}, {message: /not loaded/v});
			assert.throws(() => conf.store, {message: /not loaded/v});
			assert.throws(() => {
				conf.set('other', true);
			}, {message: /not loaded/v});
			assert.throws(() => {
				conf.clear();
			}, {message: /not loaded/v});

			// Watching the data reads it, so it is refused too. What the migration changes is reported once, to the `change` listener above, when the load has finished.
			assert.throws(() => {
				conf.onDidChange('migrated', () => {});
			}, {message: /not loaded/v});
			assert.throws(() => {
				conf.onDidAnyChange(() => {});
			}, {message: /not loaded/v});

			// A forced write and a flush from outside, as on shutdown
			conf.writeToDisk();
			let isFlushed = false;
			const flushing = (async () => {
				await conf.flush();
				isFlushed = true;
			})();

			// Longer than `writeTimeout`: no timer writes the draft either
			await delay(50);
			assert.strictEqual(isFlushed, false);
			assert.strictEqual(changeEvents, 0);
			assert.deepStrictEqual(readStoreFile(configPath), original);

			release.resolve();
			await loading;
			assert.strictEqual(conf.get('draft'), true);
			assert.strictEqual(conf.get('migrated'), true);
			assert.strictEqual(conf.has('legacy'), false);
			assert.strictEqual(conf.has('other'), false);
			assert.strictEqual(changeEvents, 1);

			await flushing;
			assert.strictEqual(conf.hasUnwrittenChanges, false);
			assert.deepStrictEqual(readStoreFile(configPath), {
				draft: true,
				migrated: true,
				__internal__: {migrations: {version: '1.0.0'}},
			});
		});

		it('async migrations - the staged changes are written as soon as the load finishes', async () => {
			const {cwd, configPath} = createStoreFile({legacy: true});
			const conf = new Conf({
				cwd,
				mode: 'async',
				writeTimeout: 60_000,
				projectVersion: '1.0.0',
				migrations: {
					'1.0.0'(store) {
						store.set('first', true);
						store.set('second', true);
					},
				},
			});

			await conf.load();
			assert.strictEqual(conf.hasUnwrittenChanges, true);

			// Without a flush: the write starts on its own and does not wait for `writeTimeout`
			await until(() => !conf.hasUnwrittenChanges);
			assert.deepStrictEqual(readStoreFile(configPath), {
				legacy: true,
				first: true,
				second: true,
				__internal__: {migrations: {version: '1.0.0'}},
			});

			// Stops the `writeTimeout` timer
			conf.writeToDisk();
		});

		it('async migrations - another loaded store works normally inside a migration', async () => {
			const original = {history: ['a', 'b']};
			const {cwd, configPath} = createStoreFile(original);
			const destination = new Conf({cwd: createTempDirectory(), mode: 'async'});
			await destination.load();

			let diskInsideMigration: unknown;
			const source = new Conf({
				cwd,
				mode: 'async',
				projectVersion: '1.0.0',
				migrations: {
					async '1.0.0'(store) {
						destination.set('history', store.get('history'));
						await destination.flush();
						assert.strictEqual(destination.hasUnwrittenChanges, false);
						store.delete('history');

						diskInsideMigration = {
							destination: readStoreFile(destination.path),
							source: readStoreFile(configPath),
						};
					},
				},
			});

			await source.load();
			// The destination was on disk while the source file was still untouched
			assert.deepStrictEqual(diskInsideMigration, {
				destination: {history: ['a', 'b']},
				source: original,
			});

			await source.flush();
			assert.deepStrictEqual(readStoreFile(configPath), {
				__internal__: {migrations: {version: '1.0.0'}},
			});
		});

		it('async migrations - a failed migration keeps only the migrations before it', async () => {
			const {cwd, configPath} = createStoreFile({count: 0});
			const ran: string[] = [];
			const createConf = (shouldFail: boolean) => new Conf({
				cwd,
				mode: 'async',
				projectVersion: '2.0.0',
				migrations: {
					'1.0.0'(store) {
						ran.push('1.0.0');
						store.set('count', 1);
					},
					async '2.0.0'(store) {
						ran.push('2.0.0');
						store.set('count', 2);
						store.set('partial', true);
						await delay(5);

						if (shouldFail) {
							throw new Error('second migration failed');
						}
					},
				},
			});

			const conf = createConf(true);
			await assert.rejects(conf.load(), {
				message: /Something went wrong during the migration!.*second migration failed/v,
			});
			assert.throws(() => conf.get('count'), {message: /not loaded/v});
			assert.strictEqual(conf.hasUnwrittenChanges, false);

			// The disk has the first migration and its version, and nothing of the failed one
			assert.deepStrictEqual(readStoreFile(configPath), {
				count: 1,
				__internal__: {migrations: {version: '1.0.0'}},
			});

			// Reopen: only the failed migration runs again
			ran.length = 0;
			const reopened = createConf(false);
			await reopened.load();
			await reopened.flush();
			assert.deepStrictEqual(ran, ['2.0.0']);
			assert.deepStrictEqual(readStoreFile(configPath), {
				count: 2,
				partial: true,
				__internal__: {migrations: {version: '2.0.0'}},
			});
		});

		it('async migrations - a failed first migration leaves the data on disk as it was', async () => {
			const original = {stable: 'data'};
			const failures: Record<string, (store: Conf) => void | Promise<void>> = {
				'throws'(store) {
					store.set('partial', true);
					throw new Error('migration failed');
				},
				async 'rejects'(store) {
					store.set('partial', true);
					await delay(5);
					throw new Error('migration failed');
				},
				async 'failing hook'() {
					// The hook below fails before this runs
				},
			};

			const outcomes = [];
			for (const [name, migration] of Object.entries(failures)) {
				const {cwd, configPath} = createStoreFile(original);
				const conf = new Conf({
					cwd,
					mode: 'async',
					projectVersion: '1.0.0',
					async beforeEachMigration() {
						if (name === 'failing hook') {
							throw new Error('migration failed');
						}
					},
					migrations: {'1.0.0': migration},
				});

				let message: string | undefined;
				try {
					// eslint-disable-next-line no-await-in-loop
					await conf.load();
				} catch (error) {
					message = (error as Error).message;
				}

				outcomes.push({name, message, file: readStoreFile(configPath)});
			}

			assert.deepStrictEqual(outcomes, Object.keys(failures).map(name => ({
				name,
				message: 'Something went wrong during the migration! Changes applied to the store until this failed migration will be restored. migration failed',
				file: original,
			})));
		});

		it('async migrations - `flush()` of the migrating store fails the migration instead of waiting forever', async () => {
			const original = {stable: 'data'};
			const {cwd, configPath} = createStoreFile(original);
			const conf = new Conf({
				cwd,
				mode: 'async',
				projectVersion: '1.0.0',
				migrations: {
					async '1.0.0'(store) {
						store.set('partial', true);
						await store.flush();
					},
				},
			});

			await assert.rejects(conf.load(), {message: /`flush\(\)` cannot be used inside the store's own `load\(\)`/v});
			assert.deepStrictEqual(readStoreFile(configPath), original);
		});

		it('async migrations - `load()` of the migrating store inside a migration or hook does not wait forever', async () => {
			const {cwd, configPath} = createStoreFile({stable: 'data'});
			let valueSeenByHook: unknown;
			const conf = new Conf({
				cwd,
				mode: 'async',
				projectVersion: '1.0.0',
				async beforeEachMigration(store) {
					await store.load();
					valueSeenByHook = store.get('stable');
				},
				migrations: {
					async '1.0.0'(store) {
						await store.load();
						store.set('migrated', true);
					},
				},
			});

			// An unreferenced timer ends the wait early without keeping the process alive, so a load that never settles fails fast
			const outcome = await Promise.race([
				(async () => {
					await conf.load();
					return 'settled';
				})(),
				delay(2000, 'never settled', {ref: false}),
			]);
			assert.strictEqual(outcome, 'settled');
			assert.strictEqual(valueSeenByHook, 'data');
			assert.strictEqual(conf.get('migrated'), true);

			await conf.flush();
			assert.deepStrictEqual(readStoreFile(configPath), {
				stable: 'data',
				migrated: true,
				__internal__: {migrations: {version: '1.0.0'}},
			});
		});

		it('async migrations - `load()` from outside still waits for the whole load while the migration calls its own `load()`', async () => {
			const {cwd} = createStoreFile({stable: 'data'});
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const conf = new Conf({
				cwd,
				mode: 'async',
				projectVersion: '1.0.0',
				migrations: {
					async '1.0.0'(store) {
						await store.load();
						entered.resolve();
						await release.promise;
						store.set('migrated', true);
					},
				},
			});

			const loading = conf.load();
			await entered.promise;

			let isOutsideLoadSettled = false;
			const outsideLoad = (async () => {
				await conf.load();
				isOutsideLoadSettled = true;
			})();

			// The migration is still open: the outside caller must not be let through
			await delay(50);
			assert.strictEqual(isOutsideLoadSettled, false);
			assert.throws(() => {
				conf.set('stable', 'changed');
			}, {message: /not loaded/v});

			release.resolve();
			await loading;
			await outsideLoad;
			assert.strictEqual(isOutsideLoadSettled, true);
			assert.strictEqual(conf.get('migrated'), true);
		});

		it('async migrations - a migration that calls its own `load()` and then fails still rejects the load and leaves the store unusable', async () => {
			const {cwd, configPath} = createStoreFile({stable: 'data'});
			const conf = new Conf({
				cwd,
				mode: 'async',
				projectVersion: '1.0.0',
				migrations: {
					async '1.0.0'(store) {
						await store.load();
						store.set('partial', true);
						throw new Error('migration failed after load');
					},
				},
			});

			await assert.rejects(conf.load(), {
				message: /Something went wrong during the migration!.*migration failed after load/v,
			});
			assert.throws(() => conf.get('stable'), {message: /not loaded/v});
			assert.strictEqual(conf.hasUnwrittenChanges, false);
			assert.deepStrictEqual(readStoreFile(configPath), {stable: 'data'});
		});

		// A callback registered inside a migration keeps running in the store's own load context after that load has failed.
		// The probe is defined here, not in the callback: the context comes from where `.then` is registered.
		const notLoadedMessage = 'The store is not loaded yet. Await `load()` before you use it.';
		const messageOf = (action: () => unknown): string => {
			try {
				action();
				return 'returned';
			} catch (error) {
				return (error as Error).message;
			}
		};

		const settleOf = async (promise: Promise<unknown>): Promise<unknown> => promise.then(() => 'resolved').catch((error: unknown) => error);

		const probeAccess = (store: Conf) => ({
			get: messageOf(() => store.get('stable')),
			set: messageOf(() => {
				store.set('leaked', true);
			}),
		});

		const probeStore = async (store: Conf) => ({
			...probeAccess(store),
			load: await settleOf(store.load()),
			whenLoaded: await settleOf(store.whenLoaded),
			flush: await settleOf(store.flush()),
			isLoaded: store.isLoaded,
		});

		it('async migrations - a callback that outlives a failed load is refused like any other caller', async () => {
			const original = {stable: 'data'};
			const {cwd, configPath} = createStoreFile(original);
			const gate = Promise.withResolvers<void>();
			const probed = Promise.withResolvers<Awaited<ReturnType<typeof probeStore>>>();
			const conf = new Conf({
				cwd,
				mode: 'async',
				projectVersion: '1.0.0',
				migrations: {
					'1.0.0'(store) {
						gate.promise.then(async () => probeStore(store)).then(probed.resolve).catch(probed.reject);
						throw new Error('migration failed');
					},
				},
			});

			const loadError = await settleOf(conf.load());
			assert.ok(loadError instanceof Error);
			assert.match(loadError.message, /migration failed/v);

			gate.resolve();
			const outcome = await probed.promise;
			assert.strictEqual(outcome.get, notLoadedMessage);
			assert.strictEqual(outcome.set, notLoadedMessage);
			assert.strictEqual(outcome.load, loadError);
			assert.strictEqual(outcome.whenLoaded, loadError);
			assert.strictEqual(outcome.flush, 'resolved');
			assert.strictEqual(outcome.isLoaded, false);

			await conf.flush();
			assert.strictEqual(conf.hasUnwrittenChanges, false);
			assert.deepStrictEqual(readStoreFile(configPath), original);
		});

		it('async migrations - a callback that runs while the failed load still writes is refused too', async () => {
			const original = {stable: 'data'};
			const {cwd, configPath} = createStoreFile(original);
			const callbackGate = Promise.withResolvers<void>();
			const writeEntered = Promise.withResolvers<void>();
			const writeGate = Promise.withResolvers<void>();
			const probed = Promise.withResolvers<{get: string; set: string}>();
			const conf = new Conf({
				cwd,
				mode: 'async',
				projectVersion: '1.0.0',
				encryption: {
					async encrypt(data) {
						writeEntered.resolve();
						await writeGate.promise;
						return Buffer.from(data);
					},
					decrypt: async data => data.toString(),
				},
				migrations: {
					'1.0.0'(store) {
						callbackGate.promise.then(() => probeAccess(store)).then(probed.resolve).catch(probed.reject);
						throw new Error('migration failed');
					},
				},
			});

			const loading = settleOf(conf.load());
			await writeEntered.promise;

			// The migration has failed and the failure write is in flight: the load is over, only its write is open
			callbackGate.resolve();
			const outcome = await probed.promise;
			assert.strictEqual(outcome.get, notLoadedMessage);
			assert.strictEqual(outcome.set, notLoadedMessage);

			writeGate.resolve();
			const loadError = await loading;
			assert.ok(loadError instanceof Error);
			assert.match(loadError.message, /migration failed/v);

			await conf.flush();
			assert.strictEqual(conf.hasUnwrittenChanges, false);
			assert.deepStrictEqual(readStoreFile(configPath), original);
		});

		it('async migrations - the error of a failed migration keeps the original error as `cause`', async () => {
			const failure = new Error('migration failed');
			const {cwd} = createStoreFile({stable: 'data'});
			const conf = new Conf({
				cwd,
				mode: 'async',
				projectVersion: '1.0.0',
				migrations: {
					async '1.0.0'() {
						throw failure;
					},
				},
			});

			await assert.rejects(conf.load(), {cause: failure});
		});

		it('async migrations - the schema is checked after the migrations', async () => {
			const schema = {port: {type: 'number'}};
			const fixed = createStoreFile({port: '8080'});
			const conf = new Conf({
				cwd: fixed.cwd,
				mode: 'async',
				projectVersion: '1.0.0',
				schema,
				migrations: {
					async '1.0.0'(store) {
						await delay(1);
						store.set('port', Number(store.get('port')));
					},
				},
			});
			await conf.load();
			assert.strictEqual(conf.get('port'), 8080);
			await conf.flush();

			const unfixed = createStoreFile({port: '8080'});
			const invalid = new Conf({
				cwd: unfixed.cwd,
				mode: 'async',
				projectVersion: '1.0.0',
				schema,
				migrations: {
					async '1.0.0'(store) {
						store.set('migrated', true);
					},
				},
			});
			// The violation is repaired: `port` has no default, so it is deleted
			await invalid.load();
			assert.strictEqual(invalid.has('port'), false);
			assert.strictEqual(invalid.get('migrated'), true);
		});

		it('async initMigration - `load()` awaits it', async () => {
			let isFinished = false;
			const conf = new Conf({
				cwd: createTempDirectory(),
				mode: 'async',
				projectVersion: '1.0.0',
				async initMigration() {
					await delay(20);
					isFinished = true;
				},
			});

			await conf.load();
			assert.strictEqual(isFinished, true);
		});

		it('async initMigration - its changes are kept and written', async () => {
			const conf = new Conf({
				cwd: createTempDirectory(),
				mode: 'async',
				projectVersion: '1.0.0',
				async initMigration(store) {
					await delay(5);
					store.set('initialized', true);
				},
			});

			await conf.load();
			assert.strictEqual(conf.get('initialized'), true);

			await conf.flush();
			assert.deepStrictEqual(readStoreFile(conf.path), {
				initialized: true,
				__internal__: {migrations: {version: '1.0.0'}},
			});
		});

		it('async initMigration - a no-op init without `migrations` still creates the file once', async () => {
			const cwd = createTempDirectory();
			let calls = 0;
			const createConf = () => new Conf({
				cwd,
				mode: 'async',
				projectVersion: '1.0.0',
				async initMigration() {
					calls++;
				},
			});

			const conf = createConf();
			await conf.load();
			await conf.flush();
			assert.strictEqual(getMigrationVersion(conf), '1.0.0');

			await createConf().load();
			assert.strictEqual(calls, 1);
		});

		it('async initMigration - removes sibling files once for an encrypted store', async () => {
			const cwd = createTempDirectory();
			const siblings = [path.join(cwd, 'pushStore.json'), path.join(cwd, 'remoteConfigStore.json')];
			for (const sibling of siblings) {
				fs.writeFileSync(sibling, '{}');
			}

			let calls = 0;
			const createConf = () => new Conf({
				cwd,
				projectVersion: '1.0.0',
				encryption: {
					encrypt: async data => Buffer.from(data),
					decrypt: async data => data.toString(),
				},
				async initMigration(store) {
					calls++;
					const directory = path.dirname(store.path);
					await Promise.all(['pushStore.json', 'remoteConfigStore.json'].map(async name => fs.promises.rm(path.join(directory, name), {force: true})));
				},
			});

			const conf = createConf();
			await conf.load();
			assert.deepStrictEqual(siblings.map(sibling => fs.existsSync(sibling)), [false, false]);

			await conf.flush();
			await createConf().load();
			assert.strictEqual(calls, 1);
		});

		it('async initMigration - requires `projectVersion`', async () => {
			const conf = new Conf({
				cwd: createTempDirectory(),
				mode: 'async',
				async initMigration() {},
			});

			await assert.rejects(conf.load(), {message: 'Please specify the `projectVersion` option.'});
		});

		it('async initMigration - sees the defaults and writes them together with its own changes', async () => {
			let seen: unknown;
			const conf = new Conf({
				cwd: createTempDirectory(),
				mode: 'async',
				projectVersion: '1.0.0',
				defaults: {fromDefaults: true},
				async initMigration(store) {
					seen = store.get('fromDefaults');
					store.set('initialized', true);
				},
			});

			await conf.load();
			await conf.flush();

			assert.strictEqual(seen, true);
			assert.deepStrictEqual(readStoreFile(conf.path), {
				fromDefaults: true,
				initialized: true,
				__internal__: {migrations: {version: '1.0.0'}},
			});
		});

		it('async initMigration - rolls back, rejects `load()` and does not run again when it throws', async () => {
			const cwd = createTempDirectory();
			let calls = 0;
			const createConf = () => new Conf({
				cwd,
				mode: 'async',
				projectVersion: '1.0.0',
				async initMigration(store) {
					calls++;
					store.set('partial', true);
					await delay(5);
					throw new Error('init failed');
				},
			});

			const conf = createConf();
			await assert.rejects(conf.load(), {
				message: /^Something went wrong during the migration!.*init failed$/v,
			});
			assert.throws(() => conf.get('partial'), {message: /not loaded/v});
			assert.strictEqual(conf.hasUnwrittenChanges, false);

			// Nothing of the failed init is on disk, and the recorded version keeps it from running again
			assert.deepStrictEqual(readStoreFile(conf.path), {
				__internal__: {migrations: {version: '1.0.0'}},
			});

			const reopened = createConf();
			await reopened.load();
			assert.strictEqual(calls, 1);
			assert.strictEqual(reopened.get('partial'), undefined);
		});

		it('async initMigration - leaves an existing store with only `initMigration` alone on every later load', async () => {
			const cwd = createTempDirectory();
			let calls = 0;
			const createConf = (projectVersion: string) => new Conf({
				cwd,
				mode: 'async',
				projectVersion,
				async initMigration() {
					calls++;
				},
			});

			const first = createConf('1.0.0');
			await first.load();
			first.set('user', 'kept');
			await first.flush();

			await createConf('1.0.0').load();
			const third = createConf('2.0.0');
			await third.load();

			assert.strictEqual(calls, 1);
			assert.strictEqual(third.get('user'), 'kept');
			assert.strictEqual(third.has('__internal__'), false);
		});

		it('async initMigration - the schema is checked after it ran', async () => {
			const conf = new Conf({
				cwd: createTempDirectory(),
				mode: 'async',
				projectVersion: '1.0.0',
				schema: {a: {type: 'number', default: 1}},
				async initMigration(store) {
					store.set('a', 'not-a-number');
				},
			});

			// The violation is repaired: `a` is reset to its default
			await conf.load();
			assert.strictEqual(conf.get('a'), 1);
		});

		it('async initMigration - a schema-invalid file is repaired when there are no `migrations` to fix it, also with `clearInvalidConfig`', async () => {
			const {cwd} = createStoreFile({count: 'not-a-number'});
			let calls = 0;

			const conf = new Conf({
				cwd,
				mode: 'async',
				projectVersion: '1.0.0',
				clearInvalidConfig: true,
				schema: {count: {type: 'number', default: 1}},
				async initMigration() {
					calls++;
				},
			});

			await conf.load();
			assert.strictEqual(conf.get('count'), 1);
			assert.strictEqual(calls, 0);
		});

		it('async initMigration - a schema-invalid file is repaired without `clearInvalidConfig` when there are no `migrations`', async () => {
			const {cwd, configPath} = createStoreFile({count: 'not-a-number'});
			let calls = 0;

			const conf = new Conf({
				cwd,
				mode: 'async',
				projectVersion: '1.0.0',
				schema: {count: {type: 'number', default: 1}},
				async initMigration() {
					calls++;
				},
			});

			await conf.load();
			assert.strictEqual(conf.get('count'), 1);
			assert.strictEqual(calls, 0);
			await conf.flush();
			assert.deepStrictEqual(readStoreFile(configPath), {count: 1});
		});

		it('async initMigration - does not run for a config file that already exists', async () => {
			const {cwd} = createStoreFile({foo: 'bar'});
			let calls = 0;

			const conf = new Conf({
				cwd,
				mode: 'async',
				projectVersion: '1.0.0',
				async initMigration() {
					calls++;
				},
			});

			await conf.load();
			assert.strictEqual(calls, 0);
			assert.strictEqual(conf.get('foo'), 'bar');
		});

		it('async migrations - the recorded version survives every write path once loaded', async () => {
			const {cwd} = createStoreFile({legacy: 'value'});
			let calls = 0;
			const createConf = () => new Conf<Record<string, any>>({
				cwd,
				mode: 'async',
				projectVersion: '1.0.0',
				defaults: {nested: {value: 'default'}, list: [1]},
				migrations: {
					'1.0.0'() {
						calls++;
					},
				},
			});

			const conf = createConf();

			// Before `load()` a write is refused and the file stays as it was
			assert.throws(() => {
				conf.store = {};
			}, {message: /not loaded/v});
			assert.deepStrictEqual(readStoreFile(conf.path), {legacy: 'value'});

			await conf.load();
			assert.strictEqual(calls, 1);

			const writes: Record<string, () => void> = {
				'set(key, value)'() {
					conf.set('a', 1);
				},
				'set(object)'() {
					conf.set({a: 1, b: 2});
				},
				'delete'() {
					conf.delete('a');
				},
				'merge'() {
					conf.merge('nested', {other: true});
				},
				'mutate'() {
					conf.mutate('list', (list: number[]) => [...list, 2]);
				},
				'appendToArray'() {
					conf.appendToArray('list', 3);
				},
				'reset'() {
					conf.reset('nested.value');
				},
				'clear'() {
					conf.clear();
				},
				'store = {}'() {
					conf.store = {};
				},
			};

			const observations = [];
			for (const [name, write] of Object.entries(writes)) {
				write();

				// eslint-disable-next-line no-await-in-loop
				await conf.flush();
				observations.push({
					name,
					version: getMigrationVersion(conf),
					hasInternalKey: conf.has('__internal__'),
					isInternalKeyInStore: Object.keys(conf.store).includes('__internal__'),
				});
			}

			assert.deepStrictEqual(observations, Object.keys(writes).map(name => ({
				name,
				version: '1.0.0',
				hasInternalKey: false,
				isInternalKeyInStore: false,
			})));

			// Reopening re-runs nothing, so the version was never lost on the way
			await createConf().load();
			assert.strictEqual(calls, 1);
		});

		it('async migrations - should run the steps between two versions exactly once across a downgrade and an upgrade', async () => {
			const {cwd} = createStoreFile({seed: true});
			const ran: string[] = [];
			const createConf = (projectVersion: string) => new Conf({
				cwd,
				mode: 'async',
				projectVersion,
				migrations: {
					'1.5.0'() {
						ran.push('1.5.0');
					},
					async '2.0.0'() {
						ran.push('2.0.0');
					},
					'3.0.0'() {
						ran.push('3.0.0');
					},
				},
			});

			const upgraded = createConf('3.0.0');
			await upgraded.load();
			await upgraded.flush();
			assert.deepStrictEqual(ran, ['1.5.0', '2.0.0', '3.0.0']);

			ran.length = 0;
			const downgraded = createConf('2.0.0');
			await downgraded.load();
			await downgraded.flush();
			assert.deepStrictEqual(ran, []);
			assert.strictEqual(getMigrationVersion(downgraded), '3.0.0');

			const upgradedAgain = createConf('3.0.0');
			await upgradedAgain.load();
			assert.deepStrictEqual(ran, []);
			assert.strictEqual(getMigrationVersion(upgradedAgain), '3.0.0');
		});

		it('async migrations - `projectVersion` is required', async () => {
			const conf = new Conf({
				cwd: createTempDirectory(),
				mode: 'async',
				migrations: {
					'1.0.0'() {},
				},
			});

			await assert.rejects(conf.load(), {message: 'Please specify the `projectVersion` option.'});
		});
	});
});

// A `projectVersion` that is not valid semver cannot be compared with a recorded version. The reset of `onLoadFailure` meets the same error, so the store is kept.
describe('Migrations with a `projectVersion` that is not valid semver', () => {
	const modes = ['sync', 'async'] as const;

	for (const mode of modes) {
		it(`${mode} mode - the load fails with \`onLoadFailure\`, the callback is not called, and the file stays as it was`, async () => {
			const cwd = createTempDirectory();
			const configPath = path.join(cwd, 'config.json');
			const original = JSON.stringify({user: 'data', __internal__: {migrations: {version: '1.0.0'}}});
			fs.writeFileSync(configPath, original);
			const failures: unknown[] = [];

			// Sync mode throws in the constructor, async mode rejects in `load()`
			await assert.rejects(async () => new Conf({
				cwd,
				mode,
				projectVersion: 'dev',
				migrations: {
					'1.1.0'() {},
				},
				onLoadFailure(error) {
					failures.push(error);
				},
			}).load(), {message: /`projectVersion` option must be a valid semver version/v});

			assert.deepStrictEqual(failures, []);
			assert.strictEqual(fs.readFileSync(configPath, 'utf8'), original);
		});
	}
});
