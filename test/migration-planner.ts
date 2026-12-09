/* eslint-disable @typescript-eslint/no-empty-function -- The migrations of the `Conf` tests do nothing: only the hooks around them are looked at */
import {describe, it} from 'node:test';
import assert from 'node:assert/strict';
import Conf from '../source/index.js';
import {planMigrations, type MigrationPlan} from '../source/migrations.js';
import type {BeforeEachMigrationContext} from '../source/types.js';
import {createTempDirectory} from '../test-support/utilities.js';

type PlanInput = Parameters<typeof planMigrations>[0];

const existingStore = {isNewStore: false, hasInitMigration: false};

const cases: Array<{name: string; input: PlanInput; expected: MigrationPlan}> = [
	{
		name: 'store with no version runs every migration up to the project version, in a chain',
		input: {
			...existingStore, storedVersion: undefined, projectVersion: '3.0.0', migrationVersions: ['1.0.0', '1.5.0', '2.0.0', '3.0.0'],
		},
		expected: {
			steps: [
				{version: '1.0.0', fromVersion: '0.0.0', recordsVersion: true},
				{version: '1.5.0', fromVersion: '1.0.0', recordsVersion: true},
				{version: '2.0.0', fromVersion: '1.5.0', recordsVersion: true},
				{version: '3.0.0', fromVersion: '2.0.0', recordsVersion: true},
			],
			versionToRecord: undefined,
			runsInitMigration: false,
		},
	},
	{
		name: 'runs only migrations above the stored version and up to the project version',
		input: {
			...existingStore, storedVersion: '1.0.0', projectVersion: '2.0.0', migrationVersions: ['1.0.0', '1.0.1', '2.0.0', '2.1.0'],
		},
		expected: {
			steps: [
				{version: '1.0.1', fromVersion: '1.0.0', recordsVersion: true},
				{version: '2.0.0', fromVersion: '1.0.1', recordsVersion: true},
			],
			versionToRecord: undefined,
			runsInitMigration: false,
		},
	},
	{
		name: 'store already at the project version runs nothing',
		input: {
			...existingStore, storedVersion: '1.0.0', projectVersion: '1.0.0', migrationVersions: ['1.0.0'],
		},
		expected: {steps: [], versionToRecord: undefined, runsInitMigration: false},
	},
	{
		name: 'older project version never moves the recorded version backwards',
		input: {
			...existingStore, storedVersion: '2.0.0', projectVersion: '1.0.0', migrationVersions: ['1.0.0', '2.0.0'],
		},
		expected: {steps: [], versionToRecord: undefined, runsInitMigration: false},
	},
	{
		name: 'older project version skips a range the stored version satisfies',
		input: {
			...existingStore, storedVersion: '2.0.0', projectVersion: '1.0.0', migrationVersions: ['>=1.0.0'],
		},
		expected: {steps: [], versionToRecord: undefined, runsInitMigration: false},
	},
	{
		name: 'ranges run when the project version satisfies them, and only concrete versions are recorded',
		input: {
			...existingStore, storedVersion: undefined, projectVersion: '1.8.0', migrationVersions: ['>=1.0.0 <2.0.0', '>=1.5.0', '1.8.0', '>2.0.0'],
		},
		expected: {
			steps: [
				{version: '>=1.0.0 <2.0.0', fromVersion: '0.0.0', recordsVersion: false},
				{version: '>=1.5.0', fromVersion: '>=1.0.0 <2.0.0', recordsVersion: false},
				{version: '1.8.0', fromVersion: '>=1.5.0', recordsVersion: true},
			],
			versionToRecord: undefined,
			runsInitMigration: false,
		},
	},
	{
		name: 'store with no version that runs only a range records the project version',
		input: {
			...existingStore, storedVersion: undefined, projectVersion: '1.0.0', migrationVersions: ['>=1.0.0'],
		},
		expected: {
			steps: [{version: '>=1.0.0', fromVersion: '0.0.0', recordsVersion: false}],
			versionToRecord: '1.0.0',
			runsInitMigration: false,
		},
	},
	{
		name: 'range the stored version satisfies is skipped, the next range runs and the project version is recorded',
		input: {
			...existingStore, storedVersion: '1.0.0', projectVersion: '2.0.0', migrationVersions: ['>=1.0.0 <2.0.0', '>=2.0.0'],
		},
		expected: {
			steps: [{version: '>=2.0.0', fromVersion: '1.0.0', recordsVersion: false}],
			versionToRecord: '2.0.0',
			runsInitMigration: false,
		},
	},
	{
		name: 'range left in the file counts as no version',
		input: {
			...existingStore, storedVersion: '>=1.0.0', projectVersion: '2.0.0', migrationVersions: ['1.5.0'],
		},
		expected: {
			steps: [{version: '1.5.0', fromVersion: '0.0.0', recordsVersion: true}],
			versionToRecord: '2.0.0',
			runsInitMigration: false,
		},
	},
	{
		name: 'empty stored version counts as no version',
		input: {
			...existingStore, storedVersion: '', projectVersion: '1.0.0', migrationVersions: ['1.0.0'],
		},
		expected: {
			steps: [{version: '1.0.0', fromVersion: '0.0.0', recordsVersion: true}],
			versionToRecord: undefined,
			runsInitMigration: false,
		},
	},
	{
		name: 'empty migrations on a store with no version record the project version',
		input: {
			...existingStore, storedVersion: undefined, projectVersion: '1.0.0', migrationVersions: [],
		},
		expected: {steps: [], versionToRecord: '1.0.0', runsInitMigration: false},
	},
	{
		name: 'unsorted migrations run in the given order',
		input: {
			...existingStore, storedVersion: undefined, projectVersion: '2.0.0', migrationVersions: ['2.0.0', '1.0.0'],
		},
		expected: {
			steps: [
				{version: '2.0.0', fromVersion: '0.0.0', recordsVersion: true},
				{version: '1.0.0', fromVersion: '2.0.0', recordsVersion: true},
			],
			versionToRecord: '2.0.0',
			runsInitMigration: false,
		},
	},
	{
		name: 'prerelease project version runs the prereleases up to it',
		input: {
			...existingStore,
			storedVersion: undefined,
			projectVersion: '2.0.0-beta.3',
			migrationVersions: ['1.0.0', '2.0.0-alpha', '2.0.0-beta.1', '2.0.0-beta.2', '2.0.0-beta.3', '2.0.0-rc', '2.0.0'],
		},
		expected: {
			steps: [
				{version: '1.0.0', fromVersion: '0.0.0', recordsVersion: true},
				{version: '2.0.0-alpha', fromVersion: '1.0.0', recordsVersion: true},
				{version: '2.0.0-beta.1', fromVersion: '2.0.0-alpha', recordsVersion: true},
				{version: '2.0.0-beta.2', fromVersion: '2.0.0-beta.1', recordsVersion: true},
				{version: '2.0.0-beta.3', fromVersion: '2.0.0-beta.2', recordsVersion: true},
			],
			versionToRecord: undefined,
			runsInitMigration: false,
		},
	},
	{
		name: 'existing store without the migrations option does nothing, not even the init migration',
		input: {
			storedVersion: undefined, projectVersion: '1.0.0', migrationVersions: undefined, isNewStore: false, hasInitMigration: true,
		},
		expected: {steps: [], versionToRecord: undefined, runsInitMigration: false},
	},
	{
		name: 'new store records the project version and runs the init migration',
		input: {
			storedVersion: undefined, projectVersion: '2.0.0', migrationVersions: ['1.0.0'], isNewStore: true, hasInitMigration: true,
		},
		expected: {steps: [], versionToRecord: '2.0.0', runsInitMigration: true},
	},
	{
		name: 'new store without an init migration records the project version only',
		input: {
			storedVersion: undefined, projectVersion: '2.0.0', migrationVersions: ['1.0.0'], isNewStore: true, hasInitMigration: false,
		},
		expected: {steps: [], versionToRecord: '2.0.0', runsInitMigration: false},
	},
];

// The spec gives the wording as an example, so only the part that names the option and the rule is pinned
const invalidProjectVersionMessage = /`projectVersion` option must be a valid semver version/v;

describe('planMigrations', () => {
	for (const {name, input, expected} of cases) {
		it(name, () => {
			assert.deepStrictEqual(planMigrations(input), expected);
		});
	}

	it('invalid project version throws', () => {
		assert.throws(() => planMigrations({
			...existingStore, storedVersion: '1.0.0', projectVersion: '1.0', migrationVersions: ['2.0.0'],
		}), {message: invalidProjectVersionMessage});
	});

	// A new store used to skip the check, so it started at a version that no later start could compare with
	it('a project version that is not valid semver throws for a new store when migrations are set', () => {
		assert.throws(() => planMigrations({
			isNewStore: true, hasInitMigration: false, storedVersion: undefined, projectVersion: 'dev', migrationVersions: ['1.0.0'],
		}), {message: invalidProjectVersionMessage});
	});

	it('a project version that is not valid semver throws for an existing store when migrations are set', () => {
		assert.throws(() => planMigrations({
			...existingStore, storedVersion: '1.0.0', projectVersion: 'dev', migrationVersions: ['1.1.0'],
		}), {message: invalidProjectVersionMessage});
	});

	// `initMigration` alone does not compare versions
	it('a project version that is not valid semver does not throw without migrations', () => {
		assert.deepStrictEqual(planMigrations({
			isNewStore: true, hasInitMigration: true, storedVersion: undefined, projectVersion: 'dev', migrationVersions: undefined,
		}), {steps: [], versionToRecord: 'dev', runsInitMigration: true});
		assert.deepStrictEqual(planMigrations({
			...existingStore, storedVersion: '1.0.0', projectVersion: 'dev', migrationVersions: undefined,
		}), {steps: [], versionToRecord: undefined, runsInitMigration: false});
	});
});

// What `Conf` hands to `beforeEachMigration` from the plan
describe('Conf runs the plan - `beforeEachMigration` context', () => {
	const migrations = {
		'1.0.0'() {},
		'1.5.0'() {},
		'2.0.0'() {},
		'3.5.0'() {},
	};

	// Stored at 1.0.0, project 3.0.0: runs 1.5.0 and 2.0.0 only
	const expectedContexts: BeforeEachMigrationContext[] = [
		{
			fromVersion: '1.0.0', toVersion: '1.5.0', finalVersion: '3.0.0', versions: ['1.5.0', '2.0.0'],
		},
		{
			fromVersion: '1.5.0', toVersion: '2.0.0', finalVersion: '3.0.0', versions: ['1.5.0', '2.0.0'],
		},
	];

	for (const mode of ['sync', 'async'] as const) {
		it(`${mode} mode - each hook gets the version it comes from, goes to, the final version and all the versions that run`, async () => {
			const cwd = createTempDirectory();
			const contexts: BeforeEachMigrationContext[] = [];
			const createConf = (projectVersion: string) => new Conf({
				cwd,
				mode,
				projectVersion,
				migrations,
				beforeEachMigration(_store, context) {
					// Copied: a later change to a shared `versions` array must not rewrite what an earlier hook saw
					contexts.push({...context, versions: [...context.versions]});
				},
			});

			// A new store: records 1.0.0 without running a migration
			const first = createConf('1.0.0');
			await first.load();
			await first.flush();
			assert.deepStrictEqual(contexts, []);

			await createConf('3.0.0').load();
			assert.deepStrictEqual(contexts, expectedContexts);
		});
	}
});
