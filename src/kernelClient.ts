import * as cp from 'child_process';
import * as path from 'path';
import { CellOutput } from './ipywbTypes';

export interface ExecResult {
    success: boolean;
    executionCount?: number;
}

function errorOutput(message: string): CellOutput {
    return { type: 'error', ename: 'KernelError', evalue: message, traceback: [message] };
}

interface PendingExecution {
    onOutput: (out: CellOutput) => void;
    resolve: (result: ExecResult) => void;
}

/**
 * Talks to python/kernel_bridge.py over stdin/stdout.
 * The bridge owns a real Jupyter kernel (ipykernel) launched on the same
 * interpreter, so code cells share state across runs just like a normal
 * notebook. Outputs stream back live, and interrupt() stops a running cell.
 */
export class KernelClient {
    private proc: cp.ChildProcessWithoutNullStreams;
    private buffer = '';
    private pending: PendingExecution[] = [];
    private dead = false;
    private deathReason = '';

    constructor(extensionPath: string, private readonly pythonPath: string) {
        const script = path.join(extensionPath, 'python', 'kernel_bridge.py');
        this.proc = cp.spawn(pythonPath, [script], { cwd: extensionPath });

        this.proc.stdout.on('data', (chunk: Buffer) => this.handleChunk(chunk.toString('utf8')));
        this.proc.stderr.on('data', (chunk: Buffer) => {
            console.error('[MarkerNebula kernel]', chunk.toString('utf8'));
        });
        this.proc.on('error', (err) => {
            this.fail(
                `Could not start "${this.pythonPath}" (${err.message}). ` +
                    'Pick a different kernel or set markernebula.pythonPath to a valid Python interpreter.'
            );
        });
        this.proc.on('exit', (code) => {
            this.fail(
                `The kernel bridge exited (code ${code}). Make sure "${this.pythonPath}" has ` +
                    'jupyter_client and ipykernel installed (pip install jupyter_client ipykernel).'
            );
        });
    }

    get alive(): boolean {
        return !this.dead;
    }

    /** Mark the client unusable and finish every waiting execute() with an error output. */
    private fail(message: string) {
        if (this.dead) return;
        this.dead = true;
        this.deathReason = message;
        console.error('[MarkerNebula kernel]', message);
        this.flushPending(message);
    }

    private flushPending(message: string) {
        const waiting = this.pending;
        this.pending = [];
        for (const p of waiting) {
            p.onOutput(errorOutput(message));
            p.resolve({ success: false });
        }
    }

    private handleChunk(chunk: string) {
        this.buffer += chunk;
        let idx: number;
        while ((idx = this.buffer.indexOf('\n')) >= 0) {
            const line = this.buffer.slice(0, idx);
            this.buffer = this.buffer.slice(idx + 1);
            if (!line.trim()) continue;
            try {
                const msg = JSON.parse(line);
                if (msg.cmd === 'output') {
                    this.pending[0]?.onOutput(msg.output as CellOutput);
                } else if (msg.cmd === 'done') {
                    const current = this.pending.shift();
                    current?.resolve({
                        success: msg.success !== false,
                        executionCount: typeof msg.execution_count === 'number' ? msg.execution_count : undefined
                    });
                } else if (msg.cmd === 'log') {
                    console.log('[MarkerNebula kernel]', msg.message);
                }
            } catch {
                console.error('[MarkerNebula kernel] could not parse line:', line);
            }
        }
    }

    /** Run one cell; onOutput fires for each output as it streams in. */
    async execute(code: string, onOutput: (out: CellOutput) => void): Promise<ExecResult> {
        if (this.dead) {
            onOutput(errorOutput(this.deathReason));
            return { success: false };
        }
        return new Promise((resolve) => {
            this.pending.push({ onOutput, resolve });
            try {
                this.proc.stdin.write(JSON.stringify({ cmd: 'execute', code }) + '\n');
            } catch (err) {
                this.fail(`Could not reach the kernel bridge: ${err}`);
            }
        });
    }

    /** Interrupt the currently running cell (KeyboardInterrupt in the kernel). */
    interrupt(): void {
        if (this.dead) return;
        try {
            this.proc.stdin.write(JSON.stringify({ cmd: 'interrupt' }) + '\n');
        } catch {
            /* process may already be gone */
        }
    }

    dispose(): void {
        if (!this.dead) {
            this.dead = true;
            this.deathReason = 'The kernel was shut down.';
            this.flushPending(this.deathReason);
        }
        try {
            this.proc.stdin.write(JSON.stringify({ cmd: 'shutdown' }) + '\n');
        } catch {
            /* process may already be gone */
        }
        this.proc.kill();
    }
}
