/* eslint-disable no-new -- Type tests construct stores only to check their types */
import {expectTypeOf} from 'expect-type';
import {temporaryDirectory} from 'tempy';
import Conf from '../source/index.js';

type UnicornFoo = {
	foo: string;
	unicorn: boolean;
	nested?: {
		prop: number;
	};
	hello?: number;
	items?: string[];
};

const typeTestProjectName = 'conf-type-tests';
const typeTestDirectory = temporaryDirectory();

const conf = new Conf<UnicornFoo>({
	projectName: typeTestProjectName,
	cwd: typeTestDirectory,
	accessPropertiesByDotNotation: true,
});
new Conf<UnicornFoo>({
	projectName: typeTestProjectName,
	cwd: temporaryDirectory(),
	defaults: {
		foo: 'bar',
		unicorn: false,
	},
});
new Conf<UnicornFoo>({
	projectName: typeTestProjectName,
	cwd: temporaryDirectory(),
	configName: '',
});
new Conf<UnicornFoo>({
	projectName: 'foo',
	cwd: temporaryDirectory(),
});
new Conf<UnicornFoo>({
	projectName: typeTestProjectName,
	cwd: '',
});
new Conf<UnicornFoo>({
	projectName: typeTestProjectName,
});
new Conf<UnicornFoo>({
	projectName: typeTestProjectName,
});
new Conf<UnicornFoo>({
	projectName: typeTestProjectName,
});
new Conf<UnicornFoo>({
	projectName: typeTestProjectName,
});
new Conf<UnicornFoo>({
	projectName: typeTestProjectName,
	cwd: temporaryDirectory(),
	fileExtension: '.foo',
});
new Conf<UnicornFoo>({
	projectName: typeTestProjectName,
	cwd: temporaryDirectory(),
	configFileMode: 0o600,
});
new Conf<UnicornFoo>({
	projectName: typeTestProjectName,
	cwd: temporaryDirectory(),
	clearInvalidConfig: false,
});
new Conf<UnicornFoo>({
	projectName: typeTestProjectName,
	cwd: temporaryDirectory(),
	onLoadFailure(error) {
		expectTypeOf(error).toEqualTypeOf<unknown>();
	},
});
new Conf<UnicornFoo>({
	projectName: typeTestProjectName,
	cwd: temporaryDirectory(),
	onSchemaViolation(violation) {
		expectTypeOf(violation.error).toEqualTypeOf<Error>();
		expectTypeOf(violation.resetKeys).toEqualTypeOf<string[] | undefined>();
	},
});
new Conf<UnicornFoo>({
	projectName: typeTestProjectName,
	cwd: temporaryDirectory(),
	serialize: () => 'foo',
});
new Conf<UnicornFoo>({
	projectName: typeTestProjectName,
	cwd: temporaryDirectory(),
	deserialize: () => ({foo: 'foo', unicorn: true}),
});
new Conf<UnicornFoo>({
	projectName: typeTestProjectName,
	cwd: temporaryDirectory(),
	projectSuffix: 'foo',
});
new Conf<UnicornFoo>({
	projectName: typeTestProjectName,
	cwd: temporaryDirectory(),
	watch: true,
});

new Conf<UnicornFoo>({
	projectName: typeTestProjectName,
	cwd: temporaryDirectory(),
	schema: {
		foo: {
			type: 'string',
			default: 'foobar',
		},
		unicorn: {
			type: 'boolean',
		},
		hello: {
			type: 'number',
		},
		nested: {
			type: 'object',
			properties: {
				prop: {
					type: 'number',
				},
			},
		},
	},
});

conf.set('hello', 1);
conf.set('unicorn', false);
conf.set({foo: 'nope'});

conf.appendToArray('items', 'a');

conf.set('nested.prop', 3);

conf.set({
	nested: {
		prop: 3,
	},
});

expectTypeOf(conf.get('foo')).toEqualTypeOf<string>();
expectTypeOf(conf.get('foo', 'bar')).toEqualTypeOf<string>();
expectTypeOf(conf.get('nested.prop')).toEqualTypeOf<number | undefined>();
expectTypeOf(conf.get('nested.prop', 5)).toEqualTypeOf<number>();
conf.delete('foo');
expectTypeOf(conf.has('foo')).toEqualTypeOf<boolean>();
conf.delete('nested.prop');
expectTypeOf(conf.has('nested.prop')).toEqualTypeOf<boolean>();
conf.clear();
const off = conf.onDidChange('foo', (newValue, oldValue) => {
	expectTypeOf(newValue).toExtend<UnicornFoo[keyof UnicornFoo]>();
	expectTypeOf(oldValue).toExtend<UnicornFoo[keyof UnicornFoo]>();
});

expectTypeOf(off).toEqualTypeOf<() => void>();
off();

const offForNestedProp = conf.onDidChange('nested.prop', (newValue, oldValue) => {
	expectTypeOf(newValue).toEqualTypeOf<number | undefined>();
	expectTypeOf(oldValue).toEqualTypeOf<number | undefined>();
});

expectTypeOf(offForNestedProp).toEqualTypeOf<() => void>();
offForNestedProp();

conf.store = {
	foo: 'bar',
	unicorn: false,
};
expectTypeOf(conf.path).toEqualTypeOf<string>();
expectTypeOf(conf.size).toEqualTypeOf<number>();

expectTypeOf(conf[Symbol.iterator]()).toEqualTypeOf<IterableIterator<[keyof UnicornFoo, UnicornFoo[keyof UnicornFoo]]>>();
for (const [key, value] of conf) {
	expectTypeOf(key).toEqualTypeOf<keyof UnicornFoo>();
	expectTypeOf(value).toEqualTypeOf<UnicornFoo[keyof UnicornFoo]>();
}

// -- Docs examples --

type StoreType = {
	isRainbow: boolean;
	unicorn?: string;
};

const config = new Conf<StoreType>({
	projectName: typeTestProjectName,
	defaults: {
		isRainbow: true,
	},
});

config.get('isRainbow');
//=> true

expectTypeOf(conf.get('foo', 'bar')).toEqualTypeOf<string>();

config.set('unicorn', '🦄');
console.log(config.get('unicorn'));
//=> '🦄'

config.delete('unicorn');
console.log(config.get('unicorn'));
//=> undefined

// Should be stored type or default
expectTypeOf(config.get('isRainbow')).toEqualTypeOf<boolean>();
expectTypeOf(config.get('isRainbow', false)).toEqualTypeOf<boolean>();

expectTypeOf(config.get('unicorn')).toEqualTypeOf<string | undefined>();
expectTypeOf(config.get('unicorn', 'rainbow')).toEqualTypeOf<string>();
// @ts-expect-error - Type 'number' is not assignable to type 'string'
expectTypeOf(config.get('unicorn', 1)).toEqualTypeOf<string>();

// --

// -- Migrations --
new Conf({
	projectName: typeTestProjectName,
	projectVersion: '1.0.0',
	beforeEachMigration(store, context) {
		console.log(`[main-config] migrate from ${context.fromVersion} → ${context.toVersion}`);
		console.log(`[main-config] final migration version ${context.finalVersion}, all migrations that were run or will be ran: ${context.versions.toString()}`);
		console.log(`[main-config] phase ${(store.get('phase') ?? 'none') as string}`);
	},
	migrations: {
		'0.0.1'(store) {
			store.set('debug phase', true);
		},
		'1.0.0'(store) {
			store.delete('debug phase');
			store.set('phase', '1.0');
		},
		'1.0.2'(store) {
			store.set('phase', '>1.0');
		},
	},
});
// --

// -- initMigration --
new Conf<UnicornFoo>({
	projectName: typeTestProjectName,
	projectVersion: '1.0.0',
	initMigration(store) {
		expectTypeOf(store).toEqualTypeOf<Conf<UnicornFoo>>();
		store.set('foo', 'bar');
	},
});

new Conf<UnicornFoo>({
	projectName: typeTestProjectName,
	projectVersion: '1.0.0',
	mode: 'async',
	async initMigration(store) {
		expectTypeOf(store).toEqualTypeOf<Conf<UnicornFoo>>();
	},
});
// --

// -- Async mode --
const asyncConf = new Conf<UnicornFoo>({
	projectName: typeTestProjectName,
	cwd: temporaryDirectory(),
	mode: 'async',
	encryption: {
		encrypt: async data => Buffer.from(data),
		decrypt: async data => data.toString(),
	},
	projectVersion: '1.0.0',
	async beforeEachMigration(store, context) {
		expectTypeOf(store).toEqualTypeOf<Conf<UnicornFoo>>();
		expectTypeOf(context.toVersion).toEqualTypeOf<string>();
	},
	migrations: {
		async '1.0.0'(store) {
			store.set('hello', 1);
		},
		'1.0.1'(store) {
			store.set('hello', 2);
		},
	},
});

expectTypeOf(asyncConf.load()).toEqualTypeOf<Promise<void>>();
expectTypeOf(asyncConf.isLoaded).toEqualTypeOf<boolean>();
expectTypeOf(asyncConf.whenLoaded).toEqualTypeOf<Promise<Conf<UnicornFoo>>>();
expectTypeOf(asyncConf.flush()).toEqualTypeOf<Promise<void>>();
expectTypeOf(asyncConf.flushSync()).toEqualTypeOf<void>();
expectTypeOf(asyncConf.writeToDisk()).toEqualTypeOf<void>();
expectTypeOf(asyncConf.hasUnwrittenChanges).toEqualTypeOf<boolean>();

// @ts-expect-error - `hasUnwrittenChanges` is read-only
asyncConf.hasUnwrittenChanges = false;

// @ts-expect-error - `isLoaded` is read-only
asyncConf.isLoaded = true;

// @ts-expect-error - `whenLoaded` is read-only
asyncConf.whenLoaded = Promise.resolve(asyncConf);

new Conf<UnicornFoo>({
	projectName: typeTestProjectName,
	mode: 'sync',
});

new Conf<UnicornFoo>({
	projectName: typeTestProjectName,
	// @ts-expect-error - There is no such mode
	mode: 'lazy',
});

new Conf<UnicornFoo>({
	projectName: typeTestProjectName,
	encryption: {
		// @ts-expect-error - The encryption hooks are async only
		encrypt: (data: string) => Buffer.from(data),
		// @ts-expect-error - The encryption hooks are async only
		decrypt: (data: Buffer) => data.toString(),
	},
});
// --

// -- mutate --
conf.mutate('hello', value => {
	expectTypeOf(value).toEqualTypeOf<number | undefined>();
	return (value ?? 0) + 1;
});
conf.mutate('foo', value => {
	expectTypeOf(value).toEqualTypeOf<string>();
	return value.toUpperCase();
});
conf.mutate('nested.prop', value => {
	expectTypeOf(value).toEqualTypeOf<number | undefined>();
	return (value ?? 0) + 1;
});
expectTypeOf(conf.mutate('foo', value => value)).toEqualTypeOf<void>();
// @ts-expect-error - There is no such key
conf.mutate('missing', () => 1);
// @ts-expect-error - The mutation must return the type of the key
conf.mutate('foo', () => 1);
// @ts-expect-error - The mutation must be a function
conf.mutate('foo', 'bar');
// --

// -- merge --
conf.merge('nested', {prop: 1});
conf.merge('nested.prop');
conf.merge('nested');
expectTypeOf(conf.merge('nested', {prop: 1})).toEqualTypeOf<void>();
// @ts-expect-error - The key must be a string
conf.merge(1, {});
// --

// -- reset --
conf.reset('foo');
conf.reset('foo', 'unicorn', 'hello');
conf.reset('nested.prop');
conf.reset();
expectTypeOf(conf.reset('foo')).toEqualTypeOf<void>();
// @ts-expect-error - There is no such key
conf.reset('missing');
// @ts-expect-error - There is no such key
conf.reset('foo', 'missing');
// --

// -- onDidAnyChange --
const offAny = conf.onDidAnyChange((newValue, oldValue) => {
	expectTypeOf(newValue).toEqualTypeOf<Readonly<UnicornFoo>>();
	expectTypeOf(oldValue).toEqualTypeOf<Readonly<UnicornFoo> | undefined>();
});
expectTypeOf(offAny).toEqualTypeOf<() => void>();
offAny();
// @ts-expect-error - The callback is required
conf.onDidAnyChange();
// @ts-expect-error - The callback must be a function
conf.onDidAnyChange('foo');
// --

// -- Atomic changes --
expectTypeOf(conf.setAtomicChangeLock()).toEqualTypeOf<Promise<PromiseWithResolvers<void>>>();
expectTypeOf(conf.setAtomicChangeLock(false)).toEqualTypeOf<Promise<PromiseWithResolvers<void>>>();
// @ts-expect-error - `shouldWaitForPrevious` is a boolean
conf.setAtomicChangeLock('yes');
expectTypeOf(conf.currentAtomicChangeLock).toEqualTypeOf<PromiseWithResolvers<void> | undefined>();
// @ts-expect-error - `currentAtomicChangeLock` is read-only
conf.currentAtomicChangeLock = undefined;

expectTypeOf(conf.runAtomicChange(() => undefined)).toEqualTypeOf<Promise<void>>();
expectTypeOf(conf.runAtomicChange(async () => undefined)).toEqualTypeOf<Promise<void>>();
// @ts-expect-error - The handler is required
conf.runAtomicChange();
// @ts-expect-error - The handler must return nothing
conf.runAtomicChange(() => 1);
expectTypeOf(conf.runAtomicChange).parameter(0).toEqualTypeOf<() => void | Promise<void>>();
// --

// -- Change events --
expectTypeOf(conf.triggerChangeEvent()).toEqualTypeOf<void>();
expectTypeOf(conf.events).toEqualTypeOf<EventTarget>();
// @ts-expect-error - `events` is read-only
conf.events = new EventTarget();
// --

// -- Cache and timestamps --
expectTypeOf(conf.clearCache()).toEqualTypeOf<void>();
expectTypeOf(conf.lastUpdate).toEqualTypeOf<number>();
// @ts-expect-error - `lastUpdate` is read-only
conf.lastUpdate = 0;
// --
