export interface Call {
    service: string;
    debugInfo: string;
    startTime?: number;
}

// The callstack leaf inside the entry's composite. The composite's tracers
//   push their frames there instead of here.
export interface StackMirror {
    push(service: string): void;
    pop(): void;
    depth(): number;
    truncate(depth: number): void;
}

export interface StackMark {
    depth: number;
    mirrorDepth?: number;
}

const seeTimingTraces = false;

// Callstack implementation that manages frames for every inter-plugin call
export class CallStack {
    private storage: Array<Call> = [];

    private mirror: StackMirror | undefined;

    // Copies every frame pushed or popped here onto `mirror`, starting from
    //   the frames already on this stack.
    mirrorTo(mirror: StackMirror | undefined): void {
        this.mirror = mirror;
        if (!mirror) return;
        mirror.truncate(0);
        for (const frame of this.storage) {
            mirror.push(frame.service);
        }
    }

    push(service: string, debugInfo: string): void {
        this.storage.push({
            service,
            debugInfo,
            startTime: Date.now(),
        });
        this.mirror?.push(service);
    }

    pop(): Call | undefined {
        if (this.isEmpty()) {
            console.error(`Tried to pop empty callstack`);
            return undefined;
        }
        this.mirror?.pop();

        if (seeTimingTraces) {
            const popped = this.peek(0)!;
            const resolutionTime = Date.now() - popped.startTime!;
            console.log(
                `Callstack: ${" ".repeat(4 * (this.storage.length - 1))}${popped.debugInfo} [${resolutionTime} ms]`,
            );
        }

        return this.storage.pop();
    }

    peek(depth: number): Call | undefined {
        return this.storage[this.storage.length - (1 + depth)];
    }

    peekBottom(height: number): Call | undefined {
        if (this.isEmpty()) {
            return undefined;
        }
        return this.storage[0 + height];
    }

    depth(): number {
        return this.storage.length;
    }

    mark(): StackMark {
        return { depth: this.depth(), mirrorDepth: this.mirror?.depth() };
    }

    // Drops frames a tracer pushed but never popped because the call threw.
    unwindTo(mark: StackMark): void {
        this.storage.length = Math.min(this.storage.length, mark.depth);
        if (this.mirror && mark.mirrorDepth !== undefined) {
            this.mirror.truncate(mark.mirrorDepth);
        }
    }

    isEmpty(): boolean {
        return this.storage.length === 0;
    }

    reset(): void {
        this.storage = [];
        this.mirror?.truncate(0);
    }

    export(): string[] {
        return this.storage.map((frame) => frame.service);
    }
}
