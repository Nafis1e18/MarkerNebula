/** Shared shapes of the on-disk .ipywb format and the kernel bridge protocol. */

export interface WhiteboardCanvas {
    width: number;
    height: number;
    /** Freehand strokes ({color,size,points}) and shape strokes ({shape,...}). */
    strokes: unknown[];
}

export interface CellOutput {
    type: 'stream' | 'execute_result' | 'display_data' | 'error';
    name?: string;
    text?: string;
    data?: Record<string, unknown>;
    ename?: string;
    evalue?: string;
    traceback?: string[];
}

export interface IpywbCell {
    id: string;
    type: 'code' | 'whiteboard' | 'markdown';
    source?: string;
    outputs?: CellOutput[];
    execution_count?: number | null;
    canvas?: WhiteboardCanvas;
}

export interface IpywbContent {
    metadata: {
        name: string;
        kernelspec: { name: string; display_name: string };
        ipywb_version: string;
    };
    cells: IpywbCell[];
}

export function newCellId(): string {
    return 'cell-' + Math.random().toString(36).slice(2, 10);
}

export function defaultCanvas(): WhiteboardCanvas {
    return { width: 1600, height: 1000, strokes: [] };
}

export function defaultNotebookJson(): IpywbContent {
    return {
        metadata: {
            name: 'Untitled',
            kernelspec: { name: 'python3', display_name: 'Python 3' },
            ipywb_version: '1.0'
        },
        cells: [
            { id: newCellId(), type: 'whiteboard', canvas: defaultCanvas() },
            { id: newCellId(), type: 'code', source: '', outputs: [], execution_count: null }
        ]
    };
}
