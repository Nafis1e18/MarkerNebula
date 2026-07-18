import * as vscode from 'vscode';
import { KernelClient } from './kernelClient';
import { NOTEBOOK_TYPE, ipywbOutputToItems } from './ipywbSerializer';
import { CellOutput } from './ipywbTypes';

interface ActiveKernel {
    pythonPath: string;
    client: KernelClient;
}

/**
 * Registers NotebookControllers for the .ipywb notebook type so kernels show
 * up in VS Code's native "Select Kernel" picker:
 *  - one controller driven by the markernebula.pythonPath setting, and
 *  - one per Python environment discovered by the ms-python extension.
 * Each open notebook gets its own kernel bridge process (variables persist
 * across cells, independent per file).
 */
export class ControllerManager implements vscode.Disposable {
    private controllers: vscode.NotebookController[] = [];
    private controllerIds = new Set<string>();
    private kernels = new Map<string, ActiveKernel>();
    private disposables: vscode.Disposable[] = [];

    constructor(private readonly extensionPath: string) {
        this.addController(
            'markernebula-settings',
            'MarkerNebula Python',
            () => vscode.workspace.getConfiguration('markernebula').get<string>('pythonPath', 'python'),
            'Uses the markernebula.pythonPath setting'
        );
        void this.addPythonExtensionControllers();
    }

    private addController(id: string, label: string, getPath: () => string, description?: string) {
        if (this.controllerIds.has(id)) return;
        this.controllerIds.add(id);
        const controller = vscode.notebooks.createNotebookController(id, NOTEBOOK_TYPE, label);
        controller.supportedLanguages = ['python'];
        controller.supportsExecutionOrder = true;
        controller.description = description ?? getPath();
        controller.executeHandler = async (cells, notebook) => {
            const client = this.clientFor(notebook, getPath());
            for (const cell of cells) {
                await this.runCell(controller, cell, client);
            }
        };
        controller.interruptHandler = (notebook) => {
            this.kernels.get(notebook.uri.toString())?.client.interrupt();
        };
        this.controllers.push(controller);
    }

    /** Surface every interpreter the Python extension knows about as a kernel choice. */
    private async addPythonExtensionControllers() {
        const ext = vscode.extensions.getExtension('ms-python.python');
        if (!ext) return;
        try {
            const api: any = await ext.activate();
            const envApi = api?.environments;
            if (!envApi) return;
            const sync = () => {
                for (const env of envApi.known ?? []) {
                    const exe: string | undefined = env?.executable?.uri?.fsPath ?? env?.path;
                    if (!exe) continue;
                    const v = env?.version;
                    const ver = v?.major != null ? ` ${v.major}.${v.minor ?? 0}.${v.micro ?? 0}` : '';
                    const name = env?.environment?.name ? ` (${env.environment.name})` : '';
                    this.addController(`markernebula-env:${env.id ?? exe}`, `Python${ver}${name}`, () => exe, exe);
                }
            };
            sync();
            if (typeof envApi.onDidChangeEnvironments === 'function') {
                this.disposables.push(envApi.onDidChangeEnvironments(() => sync()));
            }
        } catch (err) {
            console.error('[MarkerNebula] could not read Python extension environments:', err);
        }
    }

    /** Reuse the notebook's kernel if it matches the interpreter, else (re)spawn. */
    private clientFor(notebook: vscode.NotebookDocument, pythonPath: string): KernelClient {
        const key = notebook.uri.toString();
        const existing = this.kernels.get(key);
        if (existing && existing.pythonPath === pythonPath && existing.client.alive) {
            return existing.client;
        }
        existing?.client.dispose();
        const client = new KernelClient(this.extensionPath, pythonPath);
        this.kernels.set(key, { pythonPath, client });
        return client;
    }

    private async runCell(
        controller: vscode.NotebookController,
        cell: vscode.NotebookCell,
        client: KernelClient
    ): Promise<void> {
        const execution = controller.createNotebookCellExecution(cell);
        execution.start(Date.now());
        await execution.clearOutput();

        let hadError = false;
        const cancelSub = execution.token.onCancellationRequested(() => client.interrupt());
        const result = await client.execute(cell.document.getText(), (out: CellOutput) => {
            if (out.type === 'error') hadError = true;
            void execution.appendOutput(new vscode.NotebookCellOutput(ipywbOutputToItems(out)));
        });
        cancelSub.dispose();

        if (result.executionCount !== undefined) {
            execution.executionOrder = result.executionCount;
        }
        execution.end(result.success && !hadError, Date.now());
    }

    /** Kill the notebook's kernel; the next run starts a fresh one. */
    restartKernelFor(notebook: vscode.NotebookDocument): void {
        const key = notebook.uri.toString();
        this.kernels.get(key)?.client.dispose();
        this.kernels.delete(key);
    }

    disposeKernelFor(notebook: vscode.NotebookDocument): void {
        this.restartKernelFor(notebook);
    }

    dispose(): void {
        for (const controller of this.controllers) controller.dispose();
        for (const kernel of this.kernels.values()) kernel.client.dispose();
        this.kernels.clear();
        for (const d of this.disposables) d.dispose();
    }
}
