// MarkerNebula board renderer — runs inside VS Code's native notebook webview.
// Renders the x-application/markernebula-board output of a whiteboard cell as
// an editable canvas, and reports stroke edits back to the extension host via
// renderer messaging (the extension persists them into the cell output).

const STYLES = `
.mn-board { font-family: var(--vscode-font-family); }
.mn-controls {
    display: flex; gap: 8px; align-items: center; flex-wrap: wrap;
    font-size: 12px; margin-bottom: 6px; color: var(--vscode-foreground);
}
.mn-controls button {
    padding: 3px 8px; cursor: pointer;
    background: var(--vscode-button-secondaryBackground, #444);
    color: var(--vscode-button-secondaryForeground, #fff);
    border: 1px solid transparent; border-radius: 4px;
}
.mn-controls button.active {
    background: var(--vscode-button-background);
    color: var(--vscode-button-foreground);
}
.mn-spacer { flex: 1; }
.mn-scroll {
    position: relative; overflow: auto; max-height: 620px;
    border: 1px solid var(--vscode-panel-border, #555); border-radius: 4px;
}
.mn-canvas { background: #ffffff; touch-action: none; display: block; cursor: crosshair; }
.mn-text-input {
    position: absolute; z-index: 2; font: 14px sans-serif;
    border: 1px dashed #888; background: rgba(255, 255, 255, 0.9); padding: 2px 4px;
}
`;

export function activate(context) {
    const style = document.createElement('style');
    style.textContent = STYLES;
    document.head.appendChild(style);

    // Keyed by ipywb cell id; the DOM lives across re-renders so drawing is
    // never interrupted. External state changes arrive as boardSync messages.
    const boards = new Map();

    context.onDidReceiveMessage?.((msg) => {
        if (msg?.type !== 'boardSync') return;
        const board = boards.get(msg.cellId);
        if (!board) return;
        if (JSON.stringify(board.getCanvas()) === JSON.stringify(msg.canvas)) return;
        if (Date.now() - board.lastLocalEdit() < 500) return; // in-flight local edits win
        board.setCanvas(msg.canvas);
    });

    return {
        renderOutputItem(outputItem, element) {
            let data;
            try {
                data = outputItem.json();
            } catch {
                element.textContent = 'MarkerNebula: could not read board data.';
                return;
            }
            if (!data || !data.cellId || !data.canvas) {
                element.textContent = 'MarkerNebula: empty board output.';
                return;
            }

            let board = boards.get(data.cellId);
            if (!board) {
                board = createBoard(data, (canvas) =>
                    context.postMessage?.({ type: 'boardUpdate', cellId: data.cellId, canvas })
                );
                boards.set(data.cellId, board);
                // The output payload is only written at load and can be stale;
                // ask the extension for the authoritative canvas (metadata).
                context.postMessage?.({ type: 'boardRequest', cellId: data.cellId });
            }
            element.replaceChildren(board.root);
        },
        disposeOutputItem(id) {
            if (id === undefined) boards.clear();
        }
    };
}

function createBoard(data, sendUpdate) {
    const state = { canvas: data.canvas };
    let lastEdit = 0;
    const history = [JSON.stringify(state.canvas)];
    let historyIndex = 0;

    const root = document.createElement('div');
    root.className = 'mn-board';

    const controls = document.createElement('div');
    controls.className = 'mn-controls';
    controls.innerHTML = `
        <label>Pen <input type="color" value="#1f6feb" class="mn-color" /></label>
        <label>Size <input type="range" min="1" max="20" value="3" class="mn-size" /></label>
        <button class="mn-mode active" data-mode="pen">Pen</button>
        <button class="mn-mode" data-mode="eraser">Eraser</button>
        <button class="mn-mode" data-mode="line">Line</button>
        <button class="mn-mode" data-mode="rect">Rect</button>
        <button class="mn-mode" data-mode="ellipse">Ellipse</button>
        <button class="mn-mode" data-mode="arrow">Arrow</button>
        <button class="mn-mode" data-mode="text">Text</button>
        <button class="mn-undo" title="Undo last stroke">Undo</button>
        <button class="mn-redo" title="Redo">Redo</button>
        <button class="mn-clear">Clear</button>
        <span class="mn-spacer"></span>
        <button class="mn-resize" data-dw="-200" data-dh="0">W -200</button>
        <button class="mn-resize" data-dw="400" data-dh="0">W +400</button>
        <button class="mn-resize" data-dw="0" data-dh="-200">H -200</button>
        <button class="mn-resize" data-dw="0" data-dh="400">H +400</button>
        <button class="mn-scale" data-f="0.8">Scale down</button>
        <button class="mn-scale" data-f="1.25">Scale up</button>
    `;
    root.appendChild(controls);

    const scrollBox = document.createElement('div');
    scrollBox.className = 'mn-scroll';
    const canvasEl = document.createElement('canvas');
    canvasEl.className = 'mn-canvas';
    canvasEl.width = state.canvas.width;
    canvasEl.height = state.canvas.height;
    scrollBox.appendChild(canvasEl);
    root.appendChild(scrollBox);

    const ctx = canvasEl.getContext('2d');
    redrawStrokes(ctx, state.canvas.strokes);

    let mode = 'pen';
    let color = '#1f6feb';
    let size = 3;
    let drawing = false;
    let currentStroke = null;
    let shapeStart = null;
    let erasedAny = false;

    const commit = () => {
        lastEdit = Date.now();
        history.splice(historyIndex + 1);
        history.push(JSON.stringify(state.canvas));
        if (history.length > 60) history.shift();
        historyIndex = history.length - 1;
        sendUpdate(state.canvas);
    };

    function applySnapshot(snapshot) {
        state.canvas = JSON.parse(snapshot);
        canvasEl.width = state.canvas.width;
        canvasEl.height = state.canvas.height;
        redrawStrokes(ctx, state.canvas.strokes);
        lastEdit = Date.now();
        sendUpdate(state.canvas);
    }

    function undo() {
        if (historyIndex <= 0) return;
        historyIndex--;
        applySnapshot(history[historyIndex]);
    }

    function redo() {
        if (historyIndex >= history.length - 1) return;
        historyIndex++;
        applySnapshot(history[historyIndex]);
    }

    const setMode = (m) => {
        mode = m;
        controls.querySelectorAll('.mn-mode').forEach((b) => b.classList.toggle('active', b.dataset.mode === m));
    };
    controls.querySelectorAll('.mn-mode').forEach((b) => (b.onclick = () => setMode(b.dataset.mode)));
    controls.querySelector('.mn-color').oninput = (e) => (color = e.target.value);
    controls.querySelector('.mn-size').oninput = (e) => (size = Number(e.target.value));
    controls.querySelector('.mn-undo').onclick = undo;
    controls.querySelector('.mn-redo').onclick = redo;
    controls.querySelector('.mn-clear').onclick = () => {
        state.canvas.strokes = [];
        redrawStrokes(ctx, state.canvas.strokes);
        commit();
    };
    controls.querySelectorAll('.mn-resize').forEach((b) => {
        b.onclick = () => {
            state.canvas.width = Math.max(200, state.canvas.width + Number(b.dataset.dw));
            state.canvas.height = Math.max(200, state.canvas.height + Number(b.dataset.dh));
            applySize();
        };
    });
    controls.querySelectorAll('.mn-scale').forEach((b) => {
        b.onclick = () => {
            const f = Number(b.dataset.f);
            state.canvas.width = Math.max(200, Math.round(state.canvas.width * f));
            state.canvas.height = Math.max(200, Math.round(state.canvas.height * f));
            applySize();
        };
    });

    function applySize() {
        canvasEl.width = state.canvas.width;
        canvasEl.height = state.canvas.height;
        redrawStrokes(ctx, state.canvas.strokes);
        commit();
    }

    const eraserRadius = () => size * 3 + 4;

    function placeTextInput(pos) {
        const existing = scrollBox.querySelector('.mn-text-input');
        if (existing) existing.remove();
        const input = document.createElement('input');
        input.className = 'mn-text-input';
        input.style.left = pos.x + 'px';
        input.style.top = pos.y + 'px';
        input.style.color = color;
        scrollBox.appendChild(input);
        input.focus();
        let done = false;
        const finish = () => {
            if (done) return;
            done = true;
            const value = input.value.trim();
            input.remove();
            if (value) {
                const fontHeight = Math.max(12, size * 5);
                state.canvas.strokes.push({ shape: 'text', color, size, x: pos.x, y: pos.y + fontHeight, text: value });
                redrawStrokes(ctx, state.canvas.strokes);
                commit();
            }
        };
        input.onkeydown = (ev) => {
            if (ev.key === 'Enter') finish();
            else if (ev.key === 'Escape') {
                done = true;
                input.remove();
            }
        };
        input.onblur = finish;
    }

    canvasEl.addEventListener('pointerdown', (e) => {
        const pos = getPos(canvasEl, e);
        if (mode === 'text') {
            placeTextInput(pos);
            return;
        }
        canvasEl.setPointerCapture(e.pointerId);
        drawing = true;
        if (mode === 'line' || mode === 'rect' || mode === 'ellipse' || mode === 'arrow') {
            shapeStart = pos;
        } else if (mode === 'eraser') {
            erasedAny = eraseAt(pos);
        } else {
            currentStroke = { color, size, points: [{ x: pos.x, y: pos.y, pressure: e.pressure || 0.5 }] };
        }
    });

    canvasEl.addEventListener('pointermove', (e) => {
        if (!drawing) return;
        const pos = getPos(canvasEl, e);
        if (mode === 'pen') {
            currentStroke.points.push({ x: pos.x, y: pos.y, pressure: e.pressure || 0.5 });
            drawSegment(ctx, currentStroke);
        } else if (mode === 'eraser') {
            if (eraseAt(pos)) erasedAny = true;
        } else if (shapeStart) {
            redrawStrokes(ctx, state.canvas.strokes);
            drawShapePreview(ctx, mode, shapeStart, pos, color, size);
        }
    });

    canvasEl.addEventListener('pointerup', (e) => {
        if (!drawing) return;
        drawing = false;
        if (shapeStart) {
            const pos = getPos(canvasEl, e);
            state.canvas.strokes.push(shapeToStroke(mode, shapeStart, pos, color, size));
            redrawStrokes(ctx, state.canvas.strokes);
            commit();
        } else if (mode === 'eraser') {
            if (erasedAny) commit();
            erasedAny = false;
        } else if (currentStroke) {
            state.canvas.strokes.push(currentStroke);
            commit();
        }
        currentStroke = null;
        shapeStart = null;
    });

    canvasEl.addEventListener('pointercancel', () => {
        drawing = false;
        currentStroke = null;
        shapeStart = null;
        erasedAny = false;
        redrawStrokes(ctx, state.canvas.strokes);
    });

    function eraseAt(pos) {
        const before = state.canvas.strokes.length;
        state.canvas.strokes = state.canvas.strokes.filter((s) => !strokeHits(s, pos, eraserRadius()));
        if (state.canvas.strokes.length !== before) {
            redrawStrokes(ctx, state.canvas.strokes);
            return true;
        }
        return false;
    }

    return {
        root,
        getCanvas: () => state.canvas,
        lastLocalEdit: () => lastEdit,
        /** Adopt external state (undo/revert/late sync) without echoing it back. */
        setCanvas(canvas) {
            state.canvas = JSON.parse(JSON.stringify(canvas));
            canvasEl.width = state.canvas.width;
            canvasEl.height = state.canvas.height;
            redrawStrokes(ctx, state.canvas.strokes);
            history.splice(historyIndex + 1);
            history.push(JSON.stringify(state.canvas));
            if (history.length > 60) history.shift();
            historyIndex = history.length - 1;
        }
    };
}

// ---------- geometry / drawing helpers ----------

function strokeHits(stroke, pos, radius) {
    const r = radius + (stroke.size || 1) / 2;
    if (stroke.shape === 'line' || stroke.shape === 'arrow') {
        return distToSegment(pos, { x: stroke.x1, y: stroke.y1 }, { x: stroke.x2, y: stroke.y2 }) <= r;
    }
    if (stroke.shape === 'rect') {
        const corners = [
            { x: stroke.x, y: stroke.y },
            { x: stroke.x + stroke.w, y: stroke.y },
            { x: stroke.x + stroke.w, y: stroke.y + stroke.h },
            { x: stroke.x, y: stroke.y + stroke.h }
        ];
        for (let i = 0; i < 4; i++) {
            if (distToSegment(pos, corners[i], corners[(i + 1) % 4]) <= r) return true;
        }
        return false;
    }
    if (stroke.shape === 'ellipse') {
        const cx = stroke.x + stroke.w / 2;
        const cy = stroke.y + stroke.h / 2;
        const rx = Math.max(1, Math.abs(stroke.w / 2));
        const ry = Math.max(1, Math.abs(stroke.h / 2));
        for (let a = 0; a < Math.PI * 2; a += Math.PI / 24) {
            if (Math.hypot(pos.x - (cx + rx * Math.cos(a)), pos.y - (cy + ry * Math.sin(a))) <= r) return true;
        }
        return false;
    }
    if (stroke.shape === 'text') {
        const h = Math.max(12, stroke.size * 5);
        const w = (stroke.text || '').length * h * 0.6;
        return pos.x >= stroke.x - r && pos.x <= stroke.x + w + r && pos.y >= stroke.y - h - r && pos.y <= stroke.y + r;
    }
    const pts = stroke.points || [];
    if (pts.length === 1) return Math.hypot(pos.x - pts[0].x, pos.y - pts[0].y) <= r;
    for (let i = 1; i < pts.length; i++) {
        if (distToSegment(pos, pts[i - 1], pts[i]) <= r) return true;
    }
    return false;
}

function distToSegment(p, a, b) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len2 = dx * dx + dy * dy;
    let t = len2 ? ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function getPos(canvas, e) {
    const rect = canvas.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
}

function drawSegment(ctx, stroke) {
    const pts = stroke.points;
    if (pts.length < 2) return;
    const a = pts[pts.length - 2];
    const b = pts[pts.length - 1];
    ctx.strokeStyle = stroke.color;
    ctx.lineWidth = stroke.size * (0.5 + b.pressure);
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
}

function redrawStrokes(ctx, strokes) {
    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    for (const stroke of strokes) {
        if (stroke.shape === 'rect') {
            ctx.strokeStyle = stroke.color;
            ctx.lineWidth = stroke.size;
            ctx.strokeRect(stroke.x, stroke.y, stroke.w, stroke.h);
            continue;
        }
        if (stroke.shape === 'ellipse') {
            ctx.strokeStyle = stroke.color;
            ctx.lineWidth = stroke.size;
            drawEllipse(ctx, stroke.x, stroke.y, stroke.w, stroke.h);
            continue;
        }
        if (stroke.shape === 'arrow') {
            drawArrow(ctx, stroke.x1, stroke.y1, stroke.x2, stroke.y2, stroke.color, stroke.size);
            continue;
        }
        if (stroke.shape === 'line') {
            ctx.strokeStyle = stroke.color;
            ctx.lineWidth = stroke.size;
            ctx.lineCap = 'round';
            ctx.beginPath();
            ctx.moveTo(stroke.x1, stroke.y1);
            ctx.lineTo(stroke.x2, stroke.y2);
            ctx.stroke();
            continue;
        }
        if (stroke.shape === 'text') {
            ctx.fillStyle = stroke.color;
            ctx.font = `${Math.max(12, stroke.size * 5)}px sans-serif`;
            ctx.fillText(stroke.text || '', stroke.x, stroke.y);
            continue;
        }
        for (let i = 1; i < (stroke.points || []).length; i++) {
            const a = stroke.points[i - 1];
            const b = stroke.points[i];
            ctx.strokeStyle = stroke.color;
            ctx.lineWidth = stroke.size * (0.5 + b.pressure);
            ctx.lineCap = 'round';
            ctx.beginPath();
            ctx.moveTo(a.x, a.y);
            ctx.lineTo(b.x, b.y);
            ctx.stroke();
        }
    }
}

function drawShapePreview(ctx, mode, start, end, color, size) {
    if (mode === 'rect') {
        ctx.strokeStyle = color;
        ctx.lineWidth = size;
        ctx.strokeRect(start.x, start.y, end.x - start.x, end.y - start.y);
    } else if (mode === 'ellipse') {
        ctx.strokeStyle = color;
        ctx.lineWidth = size;
        drawEllipse(ctx, start.x, start.y, end.x - start.x, end.y - start.y);
    } else if (mode === 'line') {
        ctx.strokeStyle = color;
        ctx.lineWidth = size;
        ctx.beginPath();
        ctx.moveTo(start.x, start.y);
        ctx.lineTo(end.x, end.y);
        ctx.stroke();
    } else if (mode === 'arrow') {
        drawArrow(ctx, start.x, start.y, end.x, end.y, color, size);
    }
}

function drawEllipse(ctx, x, y, w, h) {
    const cx = x + w / 2;
    const cy = y + h / 2;
    ctx.beginPath();
    ctx.ellipse(cx, cy, Math.max(1, Math.abs(w / 2)), Math.max(1, Math.abs(h / 2)), 0, 0, Math.PI * 2);
    ctx.stroke();
}

function drawArrow(ctx, x1, y1, x2, y2, color, size) {
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = size;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
    const angle = Math.atan2(y2 - y1, x2 - x1);
    const headLen = 8 + size * 2;
    ctx.beginPath();
    ctx.moveTo(x2, y2);
    ctx.lineTo(x2 - headLen * Math.cos(angle - Math.PI / 6), y2 - headLen * Math.sin(angle - Math.PI / 6));
    ctx.lineTo(x2 - headLen * Math.cos(angle + Math.PI / 6), y2 - headLen * Math.sin(angle + Math.PI / 6));
    ctx.closePath();
    ctx.fill();
}

function shapeToStroke(mode, start, end, color, size) {
    if (mode === 'rect' || mode === 'ellipse') {
        return {
            shape: mode,
            color,
            size,
            x: Math.min(start.x, end.x),
            y: Math.min(start.y, end.y),
            w: Math.abs(end.x - start.x),
            h: Math.abs(end.y - start.y)
        };
    }
    return { shape: mode === 'line' ? 'line' : 'arrow', color, size, x1: start.x, y1: start.y, x2: end.x, y2: end.y };
}
