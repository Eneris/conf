/**
Work that sync and async mode share, written once as a generator. It yields every value that async mode has to wait for and goes on with what that value settled to.
*/
export type Steps<Result = void> = Generator<unknown, Result, unknown>;

// Sync mode: hands each yielded value straight back
export const runSync = <Result>(steps: Steps<Result>): Result => {
	let step = steps.next();

	while (!step.done) {
		step = steps.next(step.value);
	}

	return step.value;
};

// Async mode: awaits each yielded value and hands the result back. A rejection is thrown back in at the `yield`, where the steps can catch it like a synchronous throw.
export const runAsync = async <Result>(steps: Steps<Result>): Promise<Result> => {
	let step = steps.next();

	while (!step.done) {
		let settled: unknown;

		try {
			// eslint-disable-next-line no-await-in-loop
			settled = await step.value;
		} catch (error: unknown) {
			step = steps.throw(error);
			continue;
		}

		step = steps.next(settled);
	}

	return step.value;
};
