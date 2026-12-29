import process from 'node:process';
import fs from 'node:fs';
import path from 'node:path';
import {writeFile as atomicWriteFile, writeFileSync as atomicWriteFileSync} from 'atomically';
import {type Options} from './types.js';
import {type Steps, runAsync, runSync} from './steps.js';

/**
The file operations behind a `Persistence`. A sync adapter returns each result, an async adapter a promise of it.
*/
export type FileSystem = {
	mkdir: (directory: string) => unknown;
	// Gives a `Buffer`. Fails with the code `ENOENT` when the file does not exist.
	readFile: (filePath: string) => unknown;
	// Writes in place
	writeFile: (filePath: string, data: string | Buffer, mode: number | undefined) => unknown;
	writeFileAtomic: (filePath: string, data: string | Buffer, mode: number | undefined) => unknown;
};

/**
What a read found: the decoded data of the config file, or `undefined` when there is no file. The wrapper keeps a file that decodes to `undefined` apart from a missing file.
*/
export type StoredData<T> = undefined | {data: T};

type PersistenceOptions<T extends Record<string, any>> = Readonly<Pick<
	Partial<Options<T>>,
	'cwd' | 'configName' | 'fileExtension' | 'configFileMode' | 'serialize' | 'deserialize' | 'encryption' | 'writeTimeout' | 'mode' | 'onLoadFailure'
>>;

// A failed read or decryption is tried this many times in all
const readAttempts = 2;

// The errors of decryptions that failed on every try. A set of the error objects, so that the error passes on unchanged.
const decryptionFailures = new WeakSet<object>();

/**
Whether a `read()` failed because the file could not be decrypted.
*/
export const isDecryptionFailure = (error: unknown): boolean => typeof error === 'object' && error !== null && decryptionFailures.has(error);

// `fs` is reached through its default export at call time, so that a test can replace its methods
const syncFileSystem: FileSystem = {
	mkdir: directory => fs.mkdirSync(directory, {recursive: true}),
	readFile: filePath => fs.readFileSync(filePath),
	writeFile(filePath, data, mode) {
		fs.writeFileSync(filePath, data, {mode});
	},
	writeFileAtomic(filePath, data, mode) {
		atomicWriteFileSync(filePath, data, {mode});
	},
};

const asyncFileSystem: FileSystem = {
	mkdir: async directory => fs.promises.mkdir(directory, {recursive: true}),
	readFile: async filePath => fs.promises.readFile(filePath),
	writeFile: async (filePath, data, mode) => fs.promises.writeFile(filePath, data, {mode}),
	writeFileAtomic: async (filePath, data, mode) => atomicWriteFile(filePath, data, {mode}),
};

function * writeFileSteps(fileSystem: FileSystem, filePath: string, data: string | Buffer, mode: number | undefined): Steps {
	// Ensure the directory exists as it could have been deleted in the meantime.
	yield fileSystem.mkdir(path.dirname(filePath));

	// Temporary workaround for Conf being packaged in a Ubuntu Snap app.
	// See https://github.com/sindresorhus/conf/pull/82
	if (process.env.SNAP !== undefined && process.env.SNAP !== '') {
		yield fileSystem.writeFile(filePath, data, mode);
		return;
	}

	try {
		yield fileSystem.writeFileAtomic(filePath, data, mode);
	} catch (error: unknown) {
		// Fix for https://github.com/sindresorhus/electron-store/issues/106
		// Sometimes on Windows, we will get an EXDEV error when atomic writing
		// (even though to the same directory), so we fall back to non atomic write
		if ((error as NodeJS.ErrnoException)?.code === 'EXDEV') {
			yield fileSystem.writeFile(filePath, data, mode);
			return;
		}

		throw error;
	}
}

/**
Keeps the data of a store in its config file: where the file is, how the data is encoded, and when it is written.

The owner keeps the data. It reports each change with `markChanged()`, and the latest data is asked for through `getData` at the moment of each write.
*/
export class Persistence<T extends Record<string, any>> {
	readonly path: string;
	readonly #options: PersistenceOptions<T>;
	readonly #getData: () => T;
	readonly #fileSystem: FileSystem;
	// Counts the changes of the data. The data is on disk when `#writtenRevision` has caught up.
	#revision = 0;
	#writtenRevision = 0;
	#writePending = false;
	#writeTimer?: NodeJS.Timeout;
	// Async mode: the write sequence in flight, and whether another write was requested behind it.
	#writeSequence?: Promise<void>;
	#isWriteQueued = false;
	// With `encryption`: the newest finished encryption, the one encryption in flight, and whether the changes that wait are being encrypted ahead.
	#encrypted?: {revision: number; data: Buffer};
	#encryption?: Promise<void>;
	#isEncryptingAhead = false;

	// Does no file I/O
	constructor(options: PersistenceOptions<T>, getData: () => T, fileSystem: FileSystem = options.mode === 'async' ? asyncFileSystem : syncFileSystem) {
		this.#options = options;
		this.#getData = getData;
		this.#fileSystem = fileSystem;

		const normalizedFileExtension = typeof options.fileExtension === 'string' ? options.fileExtension : undefined;
		const fileExtension = normalizedFileExtension !== undefined && normalizedFileExtension !== '' ? `.${normalizedFileExtension}` : '';
		this.path = path.resolve(options.cwd!, `${options.configName ?? 'config'}${fileExtension}`);
	}

	get hasUnwrittenChanges(): boolean {
		return this.#revision !== this.#writtenRevision;
	}

	/**
	Reads and decodes the config file. The directory of a missing file is created.

	Sync mode returns the result, async mode a promise of it.
	*/
	read(): StoredData<T> | Promise<StoredData<T>> {
		return this.#options.mode === 'async' ? runAsync(this.#readSteps()) : runSync(this.#readSteps());
	}

	// The data has changed and is not on disk yet
	markChanged(): void {
		this.#revision++;
	}

	// Writes right away, then collects the changes of the next `writeTimeout` milliseconds into one more write.
	scheduleWrite(): void {
		if (this.#writeTimer) {
			this.#writePending = true;
		} else {
			this.writeNow();
			this.#startWriteTimeout();
		}

		// With `writeTimeout`, a change that waits, for the timer or behind a write in flight, is encrypted in the meantime
		if (this.#writeTimer && (this.#writePending || this.#isWriteQueued)) {
			this.#encryptAhead();
		}
	}

	/**
	Writes the latest data without waiting for `writeTimeout`.

	In sync mode the file is written before this returns, and a failure is thrown, or logged with `onLoadFailure`. In async mode this only requests the write, behind any write in flight.
	*/
	writeNow(): void {
		this.#cancelWriteTimeout();

		if (this.#options.mode === 'async') {
			this.#requestWrite();
			return;
		}

		try {
			runSync(writeFileSteps(this.#fileSystem, this.path, this.#serialize(), this.#options.configFileMode));
			this.#writtenRevision = this.#revision;
		} catch (error: unknown) {
			// A store with `onLoadFailure` is meant to keep running, so its failed write is logged as in async mode and the change stays unwritten
			if (this.#options.onLoadFailure === undefined) {
				throw error;
			}

			this.#logWriteFailure(error);
		}
	}

	/**
	Waits until the data is on disk. Never rejects: a failed write is logged and leaves `hasUnwrittenChanges` set, so that a later call can try again.
	*/
	async flush(): Promise<void> {
		if (this.#options.mode !== 'async') {
			this.flushSync();
			return;
		}

		// Each revision is requested at most once here, so a failing write is not retried forever.
		let requestedRevision: number | undefined;

		while (this.#writeSequence !== undefined || (this.hasUnwrittenChanges && requestedRevision !== this.#revision)) {
			if (this.#writeSequence === undefined) {
				requestedRevision = this.#revision;
				this.writeNow();
			}

			// eslint-disable-next-line no-await-in-loop
			await this.#writeSequence;
		}
	}

	/**
	Writes what can be written without waiting, before this returns. Never throws: a failed write is logged and leaves `hasUnwrittenChanges` set.

	Sync mode writes the latest data. Async mode writes through the sync file system: the latest data without `encryption`, and with it the newest finished encryption, so a change that is not encrypted yet stays unwritten. There the write timer goes on, and the next write takes what is left.
	*/
	flushSync(): void {
		try {
			if (!this.hasUnwrittenChanges) {
				return;
			}

			if (this.#options.mode !== 'async') {
				this.writeNow();
				return;
			}

			const ready = this.#options.encryption ? this.#encrypted : {revision: this.#revision, data: this.#serialize()};

			if (ready === undefined || ready.revision <= this.#writtenRevision) {
				return;
			}

			runSync(writeFileSteps(syncFileSystem, this.path, ready.data, this.#options.configFileMode));
			this.#writtenRevision = ready.revision;

			// A write in flight lands on top of this one with its older data, so one more write is queued behind it
			if (this.#writeSequence) {
				this.#isWriteQueued = true;
			}
		} catch (error: unknown) {
			this.#logWriteFailure(error);
		}
	}

	// Reads, decrypts and deserializes the config file.
	// A failed read or decryption can be passing, such as a busy file or a locked keychain, so it is tried once more, and the error of the second try is thrown as is. A missing file and a failed deserialization are not tried again.
	* #readSteps(): Steps<StoredData<T>> {
		const {encryption, deserialize} = this.#options;
		let text: string;

		for (let attempt = 1; ; attempt++) {
			let isDecrypting = false;

			try {
				const file = (yield this.#fileSystem.readFile(this.path)) as Buffer;
				isDecrypting = encryption !== undefined;
				text = encryption ? (yield encryption.decrypt(file)) as string : file.toString();
				break;
			} catch (error: unknown) {
				if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
					yield this.#fileSystem.mkdir(path.dirname(this.path));
					return undefined;
				}

				if (attempt < readAttempts) {
					continue;
				}

				if (isDecrypting && typeof error === 'object' && error !== null) {
					decryptionFailures.add(error);
				}

				throw error;
			}
		}

		return {data: deserialize ? deserialize(text) : JSON.parse(text) as T};
	}

	// Serializes the latest data
	#serialize(): string {
		const {serialize} = this.#options;
		const data = this.#getData();
		return serialize ? serialize(data) : JSON.stringify(data, undefined, '\t');
	}

	// Encrypts the latest data and keeps the result with its revision, which is taken in the same tick as the data
	async #encrypt(): Promise<void> {
		const revision = this.#revision;
		const data = await this.#options.encryption!.encrypt(this.#serialize());
		this.#encrypted = {revision, data};
	}

	/**
	Waits until the data of `revision`, or newer data, is encrypted, and gives that encryption.

	One encryption runs at a time for the whole store, ahead or for a write. A caller that finds one running waits for it and ignores its failure. Otherwise it starts one, and rejects when that one fails. So every caller ends after at most one failed encryption of its own.
	*/
	async #encryptUpTo(revision: number): Promise<{revision: number; data: Buffer}> {
		while (this.#encrypted === undefined || this.#encrypted.revision < revision) {
			if (this.#encryption) {
				try {
					// eslint-disable-next-line no-await-in-loop
					await this.#encryption;
				} catch {
					// Whoever started it handles the failure
				}
			} else {
				this.#encryption = this.#encrypt();

				try {
					// eslint-disable-next-line no-await-in-loop
					await this.#encryption;
				} finally {
					this.#encryption = undefined;
				}
			}
		}

		return this.#encrypted;
	}

	/**
	Encrypts the changes that wait to be written, so that `flushSync()` has their ciphertext and the write they wait for has nothing left to encrypt.

	Each revision is tried at most once. A failure is not logged here: the write that the change waits for encrypts again, and logs when that fails too.
	*/
	async #encryptAhead(): Promise<void> {
		if (!this.#options.encryption || this.#isEncryptingAhead) {
			return;
		}

		this.#isEncryptingAhead = true;
		let revision: number | undefined;

		while (revision !== this.#revision) {
			revision = this.#revision;

			try {
				// eslint-disable-next-line no-await-in-loop
				await this.#encryptUpTo(revision);
			} catch {
				// Left to the write
			}
		}

		this.#isEncryptingAhead = false;
	}

	#startWriteTimeout() {
		this.#cancelWriteTimeout();

		const hasWriteTimeout = Boolean(this.#options.writeTimeout);
		if (hasWriteTimeout) {
			this.#writeTimer = setTimeout(() => {
				this.#writeTimer = undefined;

				if (!this.#writePending) {
					return;
				}

				this.#writePending = false;
				this.writeNow();
			}, this.#options.writeTimeout);
		}
	}

	#cancelWriteTimeout() {
		if (!this.#writeTimer) {
			return;
		}

		clearTimeout(this.#writeTimer);
		this.#writeTimer = undefined;
		this.#writePending = false;
	}

	/**
	Requests a write of the latest data through the single write sequence of the store.

	A request made while a write is in flight is served right after it, with the data of that moment. So writes never overlap and an older write cannot land on top of a newer one. Only `flushSync()` can overlap a write in flight, and the write it queues then puts the latest data back.
	*/
	#requestWrite(): void {
		if (this.#writeSequence) {
			this.#isWriteQueued = true;
		} else {
			this.#writeSequence = this.#runWriteSequence();
		}
	}

	async #runWriteSequence(): Promise<void> {
		do {
			this.#isWriteQueued = false;
			// eslint-disable-next-line no-await-in-loop
			await this.#writeLatest();
		} while (this.#isWriteQueued);

		this.#writeSequence = undefined;
	}

	/**
	Writes the latest data, unless it is on disk already.

	Never rejects: a failure is logged and leaves `hasUnwrittenChanges` set, so that a later request tries again.
	*/
	async #writeLatest(): Promise<void> {
		const revision = this.#revision;

		if (revision === this.#writtenRevision) {
			return;
		}

		try {
			// Nothing is written before the encryption has succeeded. Without `encryption` nothing is awaited before the file system is reached.
			const latest = this.#options.encryption ? await this.#encryptUpTo(revision) : {revision, data: this.#serialize()};
			await runAsync(writeFileSteps(this.#fileSystem, this.path, latest.data, this.#options.configFileMode));
			// The revision that was written, which is newer than `revision` when the encryption took a later change along
			this.#writtenRevision = latest.revision;
		} catch (error: unknown) {
			this.#logWriteFailure(error);
		}
	}

	// Logs the error only, never the data.
	#logWriteFailure(error: unknown): void {
		console.error(`Failed to write the config file ${this.path}`, error);
	}
}
