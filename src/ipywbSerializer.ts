import * as vscode from 'vscode';
import {
    CellOutput,
    IpywbCell,
    IpywbContent,
    WhiteboardCanvas,
    defaultCanvas,
    defaultNotebookJson,
    newCellId
} from './ipywbTypes';

export const NOTEBOOK_TYPE = 'markernebula-ipywb';
export const BOARD_MIME = 'x-application/markernebula-board';
export const BOARD_LANGUAGE = 'markernebula-board';

/** Build the NotebookCellData for a whiteboard cell. The authoritative canvas
 *  lives in cell METADATA (updated per stroke via updateCellMetadata, which
 *  does not re-render the cell — no flicker); the custom-MIME output only
 *  bootstraps the renderer, which then syncs to the metadata state. */
export function makeBoardCellData(id: string, canvas: WhiteboardCanvas): vscode.NotebookCellData {
    const cell = new vscode.NotebookCellData(vscode.NotebookCellKind.Code, '', BOARD_LANGUAGE);
    cell.metadata = { ipywbId: id, ipywbType: 'whiteboard', inputCollapsed: true, ipywbCanvas: canvas };
    cell.outputs = [
        new vscode.NotebookCellOutput([vscode.NotebookCellOutputItem.json({ cellId: id, canvas }, BOARD_MIME)])
    ];
    return cell;
}

/** Convert one bridge/file output into VS Code output items. Errors keep their
 *  ANSI-colored tracebacks — the native notebook UI renders those properly. */
export function ipywbOutputToItems(out: CellOutput): vscode.NotebookCellOutputItem[] {
    if (out.type === 'stream') {
        const text = out.text ?? '';
        return [
            out.name === 'stderr'
                ? vscode.NotebookCellOutputItem.stderr(text)
                : vscode.NotebookCellOutputItem.stdout(text)
        ];
    }
    if (out.type === 'error') {
        return [
            vscode.NotebookCellOutputItem.error({
                name: out.ename ?? 'Error',
                message: out.evalue ?? '',
                stack: (out.traceback ?? []).join('\n')
            } as Error)
        ];
    }
    const items: vscode.NotebookCellOutputItem[] = [];
    for (const [mime, value] of Object.entries(out.data ?? {})) {
        if (mime.startsWith('image/') && typeof value === 'string') {
            items.push(new vscode.NotebookCellOutputItem(Buffer.from(value, 'base64'), mime));
        } else if (typeof value === 'string') {
            items.push(vscode.NotebookCellOutputItem.text(value, mime));
        } else {
            items.push(vscode.NotebookCellOutputItem.json(value, mime));
        }
    }
    if (!items.length) items.push(vscode.NotebookCellOutputItem.text('', 'text/plain'));
    return items;
}

const STDOUT_MIME = 'application/vnd.code.notebook.stdout';
const STDERR_MIME = 'application/vnd.code.notebook.stderr';
const ERROR_MIME = 'application/vnd.code.notebook.error';

function decodeText(item: vscode.NotebookCellOutputItem): string {
    return Buffer.from(item.data).toString('utf8');
}

function notebookOutputToIpywb(output: vscode.NotebookCellOutput): CellOutput[] {
    const result: CellOutput[] = [];
    for (const item of output.items) {
        if (item.mime === STDOUT_MIME) {
            result.push({ type: 'stream', name: 'stdout', text: decodeText(item) });
        } else if (item.mime === STDERR_MIME) {
            result.push({ type: 'stream', name: 'stderr', text: decodeText(item) });
        } else if (item.mime === ERROR_MIME) {
            try {
                const err = JSON.parse(decodeText(item));
                result.push({
                    type: 'error',
                    ename: err.name ?? 'Error',
                    evalue: err.message ?? '',
                    traceback: typeof err.stack === 'string' ? err.stack.split('\n') : []
                });
            } catch {
                result.push({ type: 'error', ename: 'Error', evalue: decodeText(item), traceback: [] });
            }
        } else if (item.mime.startsWith('image/')) {
            result.push({
                type: 'display_data',
                data: { [item.mime]: Buffer.from(item.data).toString('base64') }
            });
        } else {
            result.push({ type: 'display_data', data: { [item.mime]: decodeText(item) } });
        }
    }
    return result;
}

function extractCanvas(cell: vscode.NotebookCellData): WhiteboardCanvas {
    const metaCanvas = (cell.metadata as Record<string, unknown> | undefined)?.ipywbCanvas;
    if (metaCanvas) return metaCanvas as WhiteboardCanvas;
    for (const output of cell.outputs ?? []) {
        for (const item of output.items) {
            if (item.mime === BOARD_MIME) {
                try {
                    const parsed = JSON.parse(decodeText(item));
                    if (parsed?.canvas) return parsed.canvas;
                } catch {
                    /* fall through to default */
                }
            }
        }
    }
    return defaultCanvas();
}

/**
 * Maps .ipywb JSON <-> vscode.NotebookData so VS Code's native notebook
 * editor (Shift+Enter, kernel picker, undo, outline, ...) handles the file.
 */
export class IpywbSerializer implements vscode.NotebookSerializer {
    async deserializeNotebook(content: Uint8Array): Promise<vscode.NotebookData> {
        let parsed: IpywbContent | null = null;
        try {
            const text = Buffer.from(content).toString('utf8').trim();
            parsed = text ? JSON.parse(text) : null;
        } catch {
            parsed = null;
        }
        if (!parsed || !Array.isArray(parsed.cells)) parsed = defaultNotebookJson();

        const cells: vscode.NotebookCellData[] = [];
        for (const cell of parsed.cells) {
            const id = cell.id || newCellId();
            if (cell.type === 'whiteboard') {
                cells.push(makeBoardCellData(id, cell.canvas ?? defaultCanvas()));
            } else if (cell.type === 'markdown') {
                const data = new vscode.NotebookCellData(vscode.NotebookCellKind.Markup, cell.source ?? '', 'markdown');
                data.metadata = { ipywbId: id, ipywbType: 'markdown' };
                cells.push(data);
            } else {
                const data = new vscode.NotebookCellData(vscode.NotebookCellKind.Code, cell.source ?? '', 'python');
                data.metadata = { ipywbId: id, ipywbType: 'code' };
                data.outputs = (cell.outputs ?? []).map(
                    (out) => new vscode.NotebookCellOutput(ipywbOutputToItems(out))
                );
                if (typeof cell.execution_count === 'number') {
                    data.executionSummary = { executionOrder: cell.execution_count };
                }
                cells.push(data);
            }
        }

        const nbData = new vscode.NotebookData(cells);
        nbData.metadata = parsed.metadata ?? defaultNotebookJson().metadata;
        return nbData;
    }

    async serializeNotebook(data: vscode.NotebookData): Promise<Uint8Array> {
        const cells: IpywbCell[] = data.cells.map((cell) => {
            const id = (cell.metadata as Record<string, unknown> | undefined)?.ipywbId as string | undefined ?? newCellId();
            if (cell.languageId === BOARD_LANGUAGE) {
                return { id, type: 'whiteboard', canvas: extractCanvas(cell) };
            }
            if (cell.kind === vscode.NotebookCellKind.Markup) {
                return { id, type: 'markdown', source: cell.value };
            }
            return {
                id,
                type: 'code',
                source: cell.value,
                outputs: (cell.outputs ?? []).flatMap(notebookOutputToIpywb),
                execution_count: cell.executionSummary?.executionOrder ?? null
            };
        });
        const json: IpywbContent = {
            metadata: (data.metadata as IpywbContent['metadata']) ?? defaultNotebookJson().metadata,
            cells
        };
        return Buffer.from(JSON.stringify(json, null, 2), 'utf8');
    }
}
