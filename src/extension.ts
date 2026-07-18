import * as vscode from 'vscode';
import * as path from 'path';
import { IpywbSerializer, NOTEBOOK_TYPE, BOARD_LANGUAGE, BOARD_MIME, makeBoardCellData } from './ipywbSerializer';
import { WhiteboardCanvas, defaultCanvas, defaultNotebookJson, newCellId } from './ipywbTypes';
import { ControllerManager } from './controllers';

export function activate(context: vscode.ExtensionContext) {
    context.subscriptions.push(
        vscode.workspace.registerNotebookSerializer(NOTEBOOK_TYPE, new IpywbSerializer())
    );

    const controllers = new ControllerManager(context.extensionPath);
    context.subscriptions.push(controllers);
    context.subscriptions.push(
        vscode.workspace.onDidCloseNotebookDocument((nb) => {
            if (nb.notebookType === NOTEBOOK_TYPE) controllers.disposeKernelFor(nb);
        })
    );

    // Strokes drawn in the board renderer arrive here. They are persisted into
    // CELL METADATA — updateCellMetadata does not recreate the cell or its
    // output, so drawing never flickers, yet edits still dirty the file and
    // each stroke is a native undo step.
    const messaging = vscode.notebooks.createRendererMessaging('markernebula-board');

    function findBoardCell(notebook: vscode.NotebookDocument, cellId: string): vscode.NotebookCell | undefined {
        return notebook.getCells().find((c) => (c.metadata as Record<string, unknown>)?.ipywbId === cellId);
    }

    context.subscriptions.push(
        messaging.onDidReceiveMessage(async ({ editor, message }) => {
            if (message?.type === 'boardUpdate') {
                const cell = findBoardCell(editor.notebook, message.cellId);
                if (!cell) return;
                const edit = new vscode.WorkspaceEdit();
                edit.set(editor.notebook.uri, [
                    vscode.NotebookEdit.updateCellMetadata(cell.index, {
                        ...cell.metadata,
                        ipywbCanvas: message.canvas
                    })
                ]);
                await vscode.workspace.applyEdit(edit);
            } else if (message?.type === 'boardRequest') {
                // The renderer just (re)booted from the possibly-stale output
                // payload and asks for the authoritative canvas.
                const cell = findBoardCell(editor.notebook, message.cellId);
                const canvas = (cell?.metadata as Record<string, unknown> | undefined)?.ipywbCanvas;
                if (canvas) {
                    void messaging.postMessage({ type: 'boardSync', cellId: message.cellId, canvas }, editor);
                }
            }
        })
    );

    // When a board's stored canvas changes underneath the renderer (undo,
    // redo, revert), push the new state so the drawing repaints.
    context.subscriptions.push(
        vscode.workspace.onDidChangeNotebookDocument((e) => {
            if (e.notebook.notebookType !== NOTEBOOK_TYPE) return;
            for (const change of e.cellChanges) {
                const meta = change.metadata as Record<string, unknown> | undefined;
                if (!meta || meta.ipywbType !== 'whiteboard' || !meta.ipywbCanvas) continue;
                void messaging.postMessage({ type: 'boardSync', cellId: meta.ipywbId, canvas: meta.ipywbCanvas });
            }
        })
    );

    // Board cells are self-healing: "Clear All Outputs" (or clearing a single
    // cell's outputs) removes the board's canvas output, but the strokes live
    // in cell metadata — rebuild the output so the board never disappears.
    const recentRestores = new Map<string, number>();
    context.subscriptions.push(
        vscode.workspace.onDidChangeNotebookDocument(async (e) => {
            if (e.notebook.notebookType !== NOTEBOOK_TYPE) return;
            const edits: vscode.NotebookEdit[] = [];
            for (const change of e.cellChanges) {
                if (!change.outputs) continue; // outputs did not change
                const meta = change.cell.metadata as Record<string, unknown> | undefined;
                if (meta?.ipywbType !== 'whiteboard' || typeof meta.ipywbId !== 'string') continue;
                const hasBoardOutput = change.cell.outputs.some((o) =>
                    o.items.some((item) => item.mime === BOARD_MIME)
                );
                if (hasBoardOutput) continue;
                // Guard against tight restore loops (e.g. repeated undo).
                const key = `${e.notebook.uri.toString()}#${meta.ipywbId}`;
                const last = recentRestores.get(key) ?? 0;
                if (Date.now() - last < 2000) continue;
                recentRestores.set(key, Date.now());
                const canvas = (meta.ipywbCanvas as WhiteboardCanvas) ?? defaultCanvas();
                edits.push(
                    vscode.NotebookEdit.replaceCells(
                        new vscode.NotebookRange(change.cell.index, change.cell.index + 1),
                        [makeBoardCellData(meta.ipywbId, canvas)]
                    )
                );
            }
            if (edits.length) {
                const edit = new vscode.WorkspaceEdit();
                edit.set(e.notebook.uri, edits);
                await vscode.workspace.applyEdit(edit);
            }
        })
    );

    // A permanent "+ Board above / below" on every cell's status bar — the
    // built-in between-cell "+ Code / + Markdown" hover bar is not extensible,
    // so this is the always-visible way to add a board anywhere.
    context.subscriptions.push(
        vscode.notebooks.registerNotebookCellStatusBarItemProvider(NOTEBOOK_TYPE, {
            provideCellStatusBarItems(cell: vscode.NotebookCell): vscode.NotebookCellStatusBarItem[] {
                const above = new vscode.NotebookCellStatusBarItem(
                    '$(paintcan) + Board above',
                    vscode.NotebookCellStatusBarAlignment.Left
                );
                above.command = {
                    title: 'Insert Board Above',
                    command: 'markernebula.insertBoardCellAbove',
                    arguments: [cell]
                };
                above.tooltip = 'Insert a whiteboard cell above this cell';
                const below = new vscode.NotebookCellStatusBarItem(
                    '$(paintcan) + Board below',
                    vscode.NotebookCellStatusBarAlignment.Left
                );
                below.command = {
                    title: 'Insert Board Below',
                    command: 'markernebula.insertBoardCellBelow',
                    arguments: [cell]
                };
                below.tooltip = 'Insert a whiteboard cell below this cell';
                return [above, below];
            }
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('markernebula.newNotebook', async () => {
            const folder = vscode.workspace.workspaceFolders?.[0];
            if (!folder) {
                vscode.window.showErrorMessage('Open a folder first to create a .ipywb notebook.');
                return;
            }
            const defaultUri = vscode.Uri.file(path.join(folder.uri.fsPath, 'notebook.ipywb'));
            const target = await vscode.window.showSaveDialog({
                defaultUri,
                filters: { 'MarkerNebula Notebook': ['ipywb'] }
            });
            if (!target) return;

            const template = Buffer.from(JSON.stringify(defaultNotebookJson(), null, 2), 'utf8');
            await vscode.workspace.fs.writeFile(target, template);
            const doc = await vscode.workspace.openNotebookDocument(target);
            await vscode.window.showNotebookDocument(doc);
        })
    );

    async function insertBoardAt(notebook: vscode.NotebookDocument, index: number) {
        const cellData = makeBoardCellData(newCellId(), defaultCanvas());
        const edit = new vscode.WorkspaceEdit();
        edit.set(notebook.uri, [vscode.NotebookEdit.insertCells(index, [cellData])]);
        await vscode.workspace.applyEdit(edit);
    }

    /** Commands from notebook/cell/title menus receive the cell as argument;
     *  from the palette or keybinding we fall back to the active selection. */
    function resolveCell(arg: unknown): vscode.NotebookCell | undefined {
        const candidate = (arg as { cell?: vscode.NotebookCell })?.cell ?? (arg as vscode.NotebookCell);
        if (candidate && typeof candidate.index === 'number' && candidate.notebook) return candidate;
        const editor = vscode.window.activeNotebookEditor;
        if (!editor || editor.notebook.notebookType !== NOTEBOOK_TYPE) return undefined;
        const sel = editor.selections[0];
        if (!sel || editor.notebook.cellCount === 0) return undefined;
        return editor.notebook.cellAt(Math.min(Math.max(sel.end - 1, 0), editor.notebook.cellCount - 1));
    }

    context.subscriptions.push(
        vscode.commands.registerCommand('markernebula.insertBoardCell', async () => {
            const editor = vscode.window.activeNotebookEditor;
            if (!editor || editor.notebook.notebookType !== NOTEBOOK_TYPE) {
                vscode.window.showErrorMessage('Open a .ipywb notebook first.');
                return;
            }
            const index = editor.selections[0]?.end ?? editor.notebook.cellCount;
            await insertBoardAt(editor.notebook, index);
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('markernebula.insertBoardCellBelow', async (arg: unknown) => {
            const cell = resolveCell(arg);
            if (!cell) return;
            await insertBoardAt(cell.notebook, cell.index + 1);
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('markernebula.insertBoardCellAbove', async (arg: unknown) => {
            const cell = resolveCell(arg);
            if (!cell) return;
            await insertBoardAt(cell.notebook, cell.index);
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('markernebula.convertCellToBoard', async (arg: unknown) => {
            const cell = resolveCell(arg);
            if (!cell) return;
            const replacement = makeBoardCellData(newCellId(), defaultCanvas());
            const edit = new vscode.WorkspaceEdit();
            edit.set(cell.notebook.uri, [
                vscode.NotebookEdit.replaceCells(new vscode.NotebookRange(cell.index, cell.index + 1), [replacement])
            ]);
            await vscode.workspace.applyEdit(edit);
        })
    );

    // The native "+ Code" button copies the language of a neighbouring cell,
    // so a cell added next to a board can be born with the board language and
    // would never run. Rewrite such user-added cells to Python (our own board
    // insertions carry ipywbId metadata and are left alone).
    context.subscriptions.push(
        vscode.workspace.onDidChangeNotebookDocument(async (e) => {
            if (e.notebook.notebookType !== NOTEBOOK_TYPE) return;
            const edits: vscode.NotebookEdit[] = [];
            for (const change of e.contentChanges) {
                for (const cell of change.addedCells) {
                    if (
                        cell.kind === vscode.NotebookCellKind.Code &&
                        cell.document.languageId === BOARD_LANGUAGE &&
                        !(cell.metadata as Record<string, unknown>)?.ipywbId
                    ) {
                        const data = new vscode.NotebookCellData(
                            vscode.NotebookCellKind.Code,
                            cell.document.getText(),
                            'python'
                        );
                        data.metadata = { ipywbId: newCellId(), ipywbType: 'code' };
                        edits.push(
                            vscode.NotebookEdit.replaceCells(new vscode.NotebookRange(cell.index, cell.index + 1), [data])
                        );
                    }
                }
            }
            if (edits.length) {
                const edit = new vscode.WorkspaceEdit();
                edit.set(e.notebook.uri, edits);
                await vscode.workspace.applyEdit(edit);
            }
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('markernebula.restartKernel', () => {
            const editor = vscode.window.activeNotebookEditor;
            if (!editor || editor.notebook.notebookType !== NOTEBOOK_TYPE) {
                vscode.window.showErrorMessage('Open a .ipywb notebook first.');
                return;
            }
            controllers.restartKernelFor(editor.notebook);
            vscode.window.showInformationMessage('MarkerNebula: kernel will restart on the next run.');
        })
    );
}

export function deactivate() {
    /* kernels are disposed via ControllerManager in context.subscriptions */
}
