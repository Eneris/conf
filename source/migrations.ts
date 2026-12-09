import semver from 'semver';

/**
What a store has to do to reach the project version. A runner applies it in this order:

1. Run each of `steps` in order: the `beforeEachMigration` hook with `fromVersion` and `version`, then the migration under `version`, then record `version` when `recordsVersion` is true.
2. Record `versionToRecord` when it is defined.
3. Run `initMigration` when `runsInitMigration` is true.
*/
export type MigrationPlan = {
	steps: Array<{version: string; fromVersion: string; recordsVersion: boolean}>;
	versionToRecord: string | undefined;
	runsInitMigration: boolean;
};

// Decides which migrations a store runs and which version it records afterwards
export function planMigrations(input: {
	// The raw value recorded in the store, `undefined` when none is recorded
	storedVersion: string | undefined;
	projectVersion: string;
	// The keys of the `migrations` option in definition order, `undefined` without the option
	migrationVersions: readonly string[] | undefined;
	isNewStore: boolean;
	hasInitMigration: boolean;
}): MigrationPlan {
	const {
		storedVersion,
		projectVersion,
		migrationVersions,
		isNewStore,
		hasInitMigration,
	} = input;

	// Checked for a new store too, so that a version the migrations cannot compare against fails at once and not only once a store exists
	if (migrationVersions !== undefined && semver.valid(projectVersion) === null) {
		throw new Error('The `projectVersion` option must be a valid semver version when `migrations` are set.');
	}

	// A store that does not exist yet has nothing to migrate, so it starts at the current project version
	if (isNewStore) {
		return {steps: [], versionToRecord: projectVersion, runsInitMigration: hasInitMigration};
	}

	if (migrationVersions === undefined) {
		return {steps: [], versionToRecord: undefined, runsInitMigration: false};
	}

	// An earlier version could leave a range in the file when a migration failed partway through. A range cannot be compared as a version, so treat it as unknown and let the migrations run again.
	const previousMigratedVersion = storedVersion === undefined || isVersionInRangeFormat(storedVersion) ? '0.0.0' : storedVersion;

	const steps: MigrationPlan['steps'] = [];
	let fromVersion = previousMigratedVersion;
	let recordedVersion = storedVersion;
	for (const version of migrationVersions) {
		if (!shouldPerformMigration(version, previousMigratedVersion, projectVersion)) {
			continue;
		}

		// A range is not a concrete version, so recording it would leave a value behind that nothing can compare against
		const isConcreteVersion = !isVersionInRangeFormat(version);
		steps.push({version, fromVersion, recordsVersion: isConcreteVersion});
		fromVersion = version;

		if (isConcreteVersion) {
			recordedVersion = version;
		}
	}

	// Record the version a store with no version has reached, and only ever move the recorded one forward. An app that runs an older `projectVersion` than the store was migrated with must not rewrite the recorded version, since the migrations would then run again on the next upgrade.
	const versionToRecord = recordedVersion === undefined || isVersionInRangeFormat(recordedVersion) || semver.gt(projectVersion, recordedVersion) ? projectVersion : undefined;

	return {steps, versionToRecord, runsInitMigration: false};
}

function isVersionInRangeFormat(version: string): boolean {
	return semver.clean(version) === null;
}

function shouldPerformMigration(candidateVersion: string, previousMigratedVersion: string, versionToMigrate: string): boolean {
	if (isVersionInRangeFormat(candidateVersion)) {
		return previousMigratedVersion !== '0.0.0' && semver.satisfies(previousMigratedVersion, candidateVersion) ? false : semver.satisfies(versionToMigrate, candidateVersion);
	}

	return !(semver.lte(candidateVersion, previousMigratedVersion) || semver.gt(candidateVersion, versionToMigrate));
}
