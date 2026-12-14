// Async serializer pattern:
// https://advancedweb.hu/how-to-serialize-calls-to-an-async-function/
let queue: Promise<void> = Promise.resolve();

export function serialize<T>(fn: () => Promise<T>): Promise<T> {
    const res = queue.catch(() => {}).then(() => fn());
    queue = res.then(
        () => {},
        () => {},
    );
    return res;
}

/**
 * Writer-fair read/write lock with bounded reader concurrency.
 * Readers run concurrently up to `maxShared` when no writer is active or waiting;
 * writers wait for all active readers and earlier writers, then run alone.
 */
export class ReadWriteLock {
    private activeReaders = 0;
    private writerActive = false;
    private readerQueue: Array<() => void> = [];
    private writerQueue: Array<() => void> = [];

    constructor(private readonly maxShared: number = 4) {}

    private drain(): void {
        if (this.writerActive) return;
        if (this.writerQueue.length > 0) {
            if (this.activeReaders === 0) {
                this.writerActive = true;
                const next = this.writerQueue.shift()!;
                next();
            }
            return;
        }
        while (
            this.readerQueue.length > 0 &&
            this.activeReaders < this.maxShared
        ) {
            this.activeReaders++;
            const next = this.readerQueue.shift()!;
            next();
        }
    }

    async runShared<T>(fn: () => Promise<T>): Promise<T> {
        if (
            !this.writerActive &&
            this.writerQueue.length === 0 &&
            this.activeReaders < this.maxShared
        ) {
            this.activeReaders++;
        } else {
            await new Promise<void>((resolve) => {
                this.readerQueue.push(resolve);
            });
        }
        try {
            return await fn();
        } finally {
            this.activeReaders--;
            this.drain();
        }
    }

    async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
        if (
            !this.writerActive &&
            this.activeReaders === 0 &&
            this.writerQueue.length === 0
        ) {
            this.writerActive = true;
        } else {
            await new Promise<void>((resolve) => {
                this.writerQueue.push(resolve);
            });
        }
        try {
            return await fn();
        } finally {
            this.writerActive = false;
            this.drain();
        }
    }
}

export const supervisorLock = new ReadWriteLock(8);
