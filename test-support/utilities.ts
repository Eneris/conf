import process from 'node:process';
import fs from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {temporaryDirectory} from 'tempy';
import {deleteSync} from 'del';
import Conf from '../source/index.js';
import type {BeforeEachMigrationContext} from '../source/types.js';

const scheduledCleanups = new Set<string>();
const pendingCleanups = new Set<() => void>();
const trackedConfs = new Set<Conf>();
let projectNameSequence = 0;
let isExitCleanupRegistered = false;

const scheduleCleanup = (directory: string): void => {
	scheduledCleanups.add(directory);

	if (isExitCleanupRegistered) {
		return;
	}

	isExitCleanupRegistered = true;
	process.on('exit', () => {
		for (const scheduledDirectory of scheduledCleanups) {
			deleteSync(scheduledDirectory, {force: true});
		}

		scheduledCleanups.clear();
	});
};

/**
Test utilities for reducing duplication in migration tests.
*/

export type MigrationTestOptions = {
	projectVersion: string;
	migrations?: Record<string, (store: Conf) => void>;
	schema?: Record<string, unknown>;
	defaults?: Record<string, unknown>;
	beforeEachMigration?: (store: Conf, context: BeforeEachMigrationContext) => void;
	initialData?: Record<string, unknown>;
	clearInvalidConfig?: boolean;
	accessPropertiesByDotNotation?: boolean;
	cwd?: string;
	configName?: string;
	fileExtension?: string;
};

/**
Creates the config file, so the store is treated as one that already exists. A store that does not exist yet skips its migrations.
*/
export const createExistingConfig = (cwd: string, data: Record<string, unknown> = {}, fileName = 'config.json'): void => {
	fs.writeFileSync(path.join(cwd, fileName), JSON.stringify(data, null, '\t'));
};

/**
Creates a temporary Conf instance with migrations for testing.
*/
export function createMigrationTest(options: MigrationTestOptions): {
	conf: Conf;
	cwd: string;
	configPath: string;
} {
	const cwd = options.cwd ?? temporaryDirectory();

	if (options.cwd === undefined || options.cwd === '') {
		scheduleCleanup(cwd);
	}

	const sanitizedExtension = (options.fileExtension ?? 'json').replace(/^\.+/v, '');
	const extensionSuffix = sanitizedExtension === '' ? '' : `.${sanitizedExtension}`;
	const fileName = `${options.configName ?? 'config'}${extensionSuffix}`;
	const configPath = path.join(cwd, fileName);

	if (options.initialData) {
		createExistingConfig(cwd, options.initialData, fileName);
	} else if (!fs.existsSync(configPath)) {
		// A migration test is always about a store that already exists, and a store that does not exist yet skips its migrations. A file the test already wrote is left alone.
		createExistingConfig(cwd, {}, fileName);
	}

	fs.statSync(configPath);

	const confOptions: Record<string, unknown> = {
		cwd,
		projectVersion: options.projectVersion,
		migrations: options.migrations,
		// Only add optional properties if they are defined
		...(options.schema !== undefined && {schema: options.schema}),
		...(options.defaults !== undefined && {defaults: options.defaults}),
		...(options.beforeEachMigration !== undefined && {beforeEachMigration: options.beforeEachMigration}),
		...(options.clearInvalidConfig !== undefined && {clearInvalidConfig: options.clearInvalidConfig}),
		...(options.accessPropertiesByDotNotation !== undefined && {accessPropertiesByDotNotation: options.accessPropertiesByDotNotation}),
		...(options.configName !== undefined && {configName: options.configName}),
		...(options.fileExtension !== undefined && {fileExtension: options.fileExtension}),
	};

	const conf = new Conf(confOptions);

	return {conf, cwd, configPath};
}

export const nextProjectName = (): string => {
	projectNameSequence++;
	return `conf-project-${projectNameSequence}`;
};

export const registerCleanup = (cleanup: () => void): void => {
	pendingCleanups.add(cleanup);
};

export const runRegisteredCleanups = (): void => {
	for (const cleanup of pendingCleanups) {
		cleanup();
	}

	pendingCleanups.clear();
};

export const createTempDirectory = (): string => {
	const directory = temporaryDirectory();
	registerCleanup(() => {
		deleteSync(directory, {force: true});
	});
	scheduleCleanup(directory);
	return directory;
};

export const trackConf = <T extends Conf>(instance: T): T => {
	trackedConfs.add(instance);
	return instance;
};

export const resetTrackedConfs = (): void => {
	trackedConfs.clear();
};

export const createNullProtoObject = <T extends Record<string, unknown>>(obj: T): T =>
	Object.assign(Object.create(null), obj) as T;

/**
Waits until the condition holds, for a background write for example.
*/
export const until = async (isSatisfied: () => boolean): Promise<void> => {
	const deadline = Date.now() + 5000;

	while (!isSatisfied()) {
		if (Date.now() > deadline) {
			throw new Error('Timed out waiting for a condition');
		}

		// eslint-disable-next-line no-await-in-loop
		await delay(1);
	}
};

/**
Creates a test that tracks migration execution order.
*/
export function createMigrationOrderTracker(): {
	tracker: string[];
	createMigration: (name: string) => (store: Conf) => void;
} {
	const tracker: string[] = [];

	const createMigration = (name: string) => (store: Conf) => {
		tracker.push(name);
		store.set(name, true);
	};

	return {tracker, createMigration};
}

/**
Utility for testing version range satisfaction.
*/
export function createVersionTest(versions: string[]): Record<string, (store: Conf) => void> {
	const migrations: Record<string, (store: Conf) => void> = {};

	for (const version of versions) {
		migrations[version] = (store: Conf) => {
			store.set(`migrated_${version.replaceAll(/\W/gv, '_')}`, true);
		};
	}

	return migrations;
}

/**
Reads the migration version from the config file. The version is kept under the key this module reserves for itself, which is deliberately not exposed through the public API.
*/
export const getMigrationVersion = <T extends Record<string, any>>(conf: Conf<T>): string | undefined => {
	const data = JSON.parse(fs.readFileSync(conf.path, 'utf8')) as {
		__internal__?: {migrations?: {version?: unknown}};
	};
	const version = data.__internal__?.migrations?.version;
	return typeof version === 'string' ? version : undefined;
};

/**
Creates invalid data scenarios for schema testing.
*/
export const invalidDataScenarios = {
	typeCoercion: {
		data: {port: '8080', enabled: 'true', count: '42'},
		schema: {
			port: {type: 'number'},
			enabled: {type: 'boolean'},
			count: {type: 'number'},
		},
		migration(store: Conf) {
			const port = store.get('port');
			const enabled = store.get('enabled');
			const count = store.get('count');

			if (typeof port === 'string') {
				store.set('port', Number(port));
			}

			if (typeof enabled === 'string') {
				store.set('enabled', enabled === 'true');
			}

			if (typeof count === 'string') {
				store.set('count', Number(count));
			}
		},
	},
	dataTransformation: {
		data: {settings: 'key1=value1,key2=value2'},
		schema: {
			settings: {
				type: 'object',
				properties: {
					key1: {type: 'string'},
					key2: {type: 'string'},
				},
			},
		},
		migration(store: Conf) {
			const settings = store.get('settings');

			if (typeof settings !== 'string') {
				return;
			}

			const parsed: Record<string, string> = {};
			for (const pair of settings.split(',')) {
				const [key, value] = pair.split('=', 2);
				if (key !== undefined && key !== '' && value !== undefined && value !== '') {
					parsed[key] = value;
				}
			}

			store.set('settings', parsed);
		},
	},
} as const;

/**
Test data with special characters for encoding tests.
*/
export const specialCharacterData = {
	unicode: '🦄✨🌈 Unicode test',
	emojiKey: '🔑',
	mixedScripts: 'Hello 世界 🌍 مرحبا',
	controlChars: 'before\u{0}\u{1}\u{2}after',
	rtlText: 'العربية עברית',
	mathematical: '∑∞≠≤≥∆π√',
	quotesAndEscapes: '"\'`\\n\\t\\r\\\\',
	zeroWidth: 'invisible\u{200B}\u{200C}\u{200D}chars',
} as const;

/**
Performance test helper for large data.
*/
export function generateLargeDataset(itemCount: number, fieldsPerItem = 10): Record<string, any> {
	const data: Record<string, any> = {};

	for (let index = 0; index < itemCount; index++) {
		data[`item${index}`] = {
			id: index,
			name: `Item ${index}`,
			metadata: Array.from({length: fieldsPerItem}, (_, j) => ({
				key: `field${j}`,
				value: `data-${index}-${j}`,
				timestamp: Date.now() + (index * j),
			})),
		};
	}

	return data;
}

/**
Assertion helpers for common test patterns.
*/
export const assertions = {
	/**
	 Assert that migration internal state is preserved.
	*/
	migrationStatePreserved(conf: Conf, expectedVersion: string) {
		const migrationVersion = getMigrationVersion(conf);
		if (migrationVersion !== expectedVersion) {
			throw new Error(`Expected migration version ${expectedVersion}, got ${String(migrationVersion)}`);
		}
	},

	/**
	Assert that all expected migrations ran.
	*/
	migrationsCompleted(conf: Conf, expectedMigrations: string[]) {
		for (const migration of expectedMigrations) {
			const key = migration.replaceAll(/\W/gv, '_');
			const hasRun = conf.has(`migrated_${key}`) || Boolean(conf.get(migration));
			if (!hasRun) {
				throw new Error(`Migration ${migration} did not run`);
			}
		}
	},

	/**
	Assert performance characteristics.
	*/
	performanceWithinBounds(startTime: number, maxDurationMs: number) {
		const duration = Date.now() - startTime;
		if (duration > maxDurationMs) {
			throw new Error(`Operation took ${duration}ms, expected under ${maxDurationMs}ms`);
		}
	},
};
