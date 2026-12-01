import fs from 'node:fs';
import assert from 'node:assert/strict';
import {app, safeStorage} from 'electron';
import Conf from '../source/index.js';
import {
	createTempDirectory,
	trackConf,
	runRegisteredCleanups,
	resetTrackedConfs,
} from '../test-support/utilities.js';

const fixture = '🦄';

// Helper to create encryption config for safeStorage
const createSafeStorageEncryption = () => ({
	encrypt: async (data: string) => safeStorage.encryptStringAsync(data),
	async decrypt(data: Buffer) {
		const {result} = await safeStorage.decryptStringAsync(data);
		return result;
	},
});

// Exported test functions for isolated runs
export async function test1AppReady() {
	await app.whenReady();

	const isEncryptionAvailable = await safeStorage.isAsyncEncryptionAvailable();
	if (!isEncryptionAvailable) {
		throw new Error('safeStorage encryption is not available on this platform');
	}

	assert.strictEqual(app.isReady(), true, 'Electron app should be ready');
	assert.strictEqual(await safeStorage.isAsyncEncryptionAvailable(), true, 'safeStorage should be available');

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
	const {result: decryptedText} = await safeStorage.decryptStringAsync(fs.readFileSync(conf1.path));
	const decrypted = JSON.parse(decryptedText) as {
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
