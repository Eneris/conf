import fs from 'node:fs';
import assert from 'node:assert/strict';
import {app, safeStorage} from 'electron';
import Conf from '../source/index.js';
import {
	createTempDirectory,
	trackConf,
	runRegisteredCleanups,
	resetTrackedConfs,
} from './_utilities.js';

const fixture = '🦄';

// Helper to create encryption config for safeStorage
// The encryption hooks are async only, so the sync safeStorage calls are wrapped in promises
const createSafeStorageEncryption = () => ({
	encrypt: async (data: string) => safeStorage.encryptString(data),
	decrypt: async (data: Buffer) => safeStorage.decryptString(data),
});

// Exported test functions for isolated runs
export async function test1AppReady() {
	await app.whenReady();

	if (!safeStorage.isEncryptionAvailable()) {
		throw new Error('safeStorage encryption is not available on this platform');
	}

	assert.strictEqual(app.isReady(), true, 'Electron app should be ready');
	assert.strictEqual(safeStorage.isEncryptionAvailable(), true, 'safeStorage should be available');

	runRegisteredCleanups();
}

export async function test2EncryptDecrypt() {
	await app.whenReady();

	const cwd = createTempDirectory();

	const conf = trackConf(new Conf({
		cwd,
		encryption: createSafeStorageEncryption(),
	}));

	await conf.load();
	assert.strictEqual(conf.get('foo'), undefined);
	conf.set('foo', fixture);
	assert.strictEqual(conf.get('foo'), fixture);

	await conf.flush();
	resetTrackedConfs();
	runRegisteredCleanups();
}

export async function test3Persistence() {
	await app.whenReady();

	const cwd = createTempDirectory();
	const encryption = createSafeStorageEncryption();

	const conf1 = trackConf(new Conf({
		cwd,
		encryption,
	}));

	await conf1.load();
	conf1.set('persistent', 'value123');
	conf1.set('number', 42);
	await conf1.flush();

	const conf2 = trackConf(new Conf({
		cwd,
		encryption,
	}));

	await conf2.load();
	assert.strictEqual(conf2.get('persistent'), 'value123');
	assert.strictEqual(conf2.get('number'), 42);

	resetTrackedConfs();
	runRegisteredCleanups();
}

export async function test4SchemaValidation() {
	await app.whenReady();

	const cwd = createTempDirectory();

	const conf = new Conf<{enabled: boolean; name: string}>({
		cwd,
		schema: {
			enabled: {
				type: 'boolean',
				default: false,
			},
			name: {
				type: 'string',
			},
		},
		encryption: createSafeStorageEncryption(),
	});

	await conf.load();
	assert.strictEqual(conf.get('enabled'), false);

	conf.set('enabled', true);
	conf.set('name', 'test-app');

	assert.strictEqual(conf.get('enabled'), true);
	assert.strictEqual(conf.get('name'), 'test-app');

	await conf.flush();
	runRegisteredCleanups();
}

export async function test5InitMigration() {
	await app.whenReady();

	const cwd = createTempDirectory();
	const encryption = createSafeStorageEncryption();
	let calls = 0;
	const createConf = () => trackConf(new Conf({
		cwd,
		projectVersion: '1.0.0',
		encryption,
		async initMigration(store) {
			calls++;
			store.set('initialized', true);
		},
	}));

	const conf1 = createConf();
	await conf1.load();
	assert.strictEqual(calls, 1, 'initMigration should run once for a store created from scratch');
	assert.strictEqual(conf1.get('initialized'), true);
	await conf1.flush();

	// The file is encrypted, and the recorded version is inside it
	const decrypted = JSON.parse(safeStorage.decryptString(fs.readFileSync(conf1.path))) as {
		initialized?: boolean;
		__internal__?: {migrations?: {version?: string}};
	};
	assert.strictEqual(decrypted.initialized, true);
	assert.strictEqual(decrypted.__internal__?.migrations?.version, '1.0.0');

	const conf2 = createConf();
	await conf2.load();
	assert.strictEqual(calls, 1, 'initMigration should not run again for an existing encrypted store');
	assert.strictEqual(conf2.get('initialized'), true);
	assert.strictEqual(conf2.has('__internal__'), false);

	resetTrackedConfs();
	runRegisteredCleanups();
}
