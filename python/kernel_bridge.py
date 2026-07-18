"""
MarkerNebula kernel bridge.

Spawned once per open .ipywb file by the VS Code extension (see
src/kernelClient.ts). Owns a genuine Jupyter kernel (ipykernel) so that
code cells share variables and imports across runs, exactly like a
regular .ipynb notebook.

The kernel is launched on sys.executable — the same interpreter this
bridge was started with — so the kernel picked in VS Code's notebook UI
is the one that actually runs the cells.

Protocol: line-delimited JSON over stdin/stdout.

  -> {"cmd": "execute", "code": "print(1)"}
  <- {"cmd": "output", "output": {"type": "stream", "name": "stdout", "text": "1\n"}}   (streamed, 0..n times)
  <- {"cmd": "done", "success": true, "execution_count": 1}

  -> {"cmd": "interrupt"}   (raises KeyboardInterrupt in the running cell)
  -> {"cmd": "shutdown"}    (process exits)

Requires: pip install jupyter_client ipykernel
"""

import json
import os
import queue
import signal
import subprocess
import sys
import tempfile
import threading

from jupyter_client import BlockingKernelClient
from jupyter_client.connect import write_connection_file


def emit(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def log(message: str) -> None:
    emit({"cmd": "log", "message": message})


def start_kernel():
    """Launch an ipykernel on this same interpreter and connect a client to it."""
    fd, conn_file = tempfile.mkstemp(prefix="markernebula-kernel-", suffix=".json")
    os.close(fd)
    write_connection_file(fname=conn_file)

    env = os.environ.copy()
    popen_kwargs = {
        # The kernel must not share our stdio: stdout would corrupt the JSON
        # protocol and stdin belongs to the extension. stderr is inherited so
        # kernel errors surface in the extension console.
        "stdin": subprocess.DEVNULL,
        "stdout": subprocess.DEVNULL,
        "env": env,
    }
    interrupt_event = None
    if sys.platform == "win32":
        # Windows can't SIGINT another process; ipykernel instead waits on an
        # inheritable Win32 event (the same mechanism jupyter_client uses).
        from jupyter_client.win_interrupt import create_interrupt_event

        interrupt_event = create_interrupt_event()
        env["JPY_INTERRUPT_EVENT"] = str(interrupt_event)
        env["IPY_INTERRUPT_EVENT"] = env["JPY_INTERRUPT_EVENT"]
        popen_kwargs["close_fds"] = False  # the event handle must be inherited

    proc = subprocess.Popen(
        [sys.executable, "-m", "ipykernel_launcher", "-f", conn_file],
        **popen_kwargs,
    )

    kc = BlockingKernelClient(connection_file=conn_file)
    kc.load_connection_file()
    kc.start_channels()
    kc.wait_for_ready(timeout=60)
    return proc, kc, conn_file, interrupt_event


def interrupt_kernel(proc, interrupt_event) -> None:
    if sys.platform == "win32":
        from jupyter_client.win_interrupt import send_interrupt

        send_interrupt(interrupt_event)
    else:
        os.kill(proc.pid, signal.SIGINT)


def run_cell(kc: BlockingKernelClient, proc, code: str, execution_count: int, stopping) -> None:
    """Execute one cell, streaming outputs as they arrive from the kernel."""
    msg_id = kc.execute(code)
    success = True

    while True:
        try:
            msg = kc.get_iopub_msg(timeout=5)
        except queue.Empty:
            # No hard timeout for long-running cells — the user can interrupt.
            # But bail out if we're shutting down or the kernel process died.
            if stopping.is_set():
                success = False
                break
            if proc.poll() is not None:
                emit({"cmd": "output", "output": {
                    "type": "error", "ename": "KernelDied",
                    "evalue": f"Kernel process exited with code {proc.returncode}", "traceback": []}})
                success = False
                break
            continue

        if msg["parent_header"].get("msg_id") != msg_id:
            continue  # message belongs to a different request; ignore

        msg_type = msg["header"]["msg_type"]
        content = msg["content"]

        if msg_type == "stream":
            emit({"cmd": "output", "output": {"type": "stream", "name": content["name"], "text": content["text"]}})
        elif msg_type in ("execute_result", "display_data"):
            emit({"cmd": "output", "output": {"type": msg_type, "data": content.get("data", {})}})
        elif msg_type == "error":
            success = False
            emit({"cmd": "output", "output": {
                "type": "error",
                "ename": content["ename"],
                "evalue": content["evalue"],
                "traceback": content["traceback"],
            }})
        elif msg_type == "status" and content.get("execution_state") == "idle":
            break

    emit({"cmd": "done", "success": success, "execution_count": execution_count})


def main() -> None:
    try:
        proc, kc, conn_file, interrupt_event = start_kernel()
    except Exception as exc:
        print(f"failed to start ipykernel on {sys.executable}: {exc}", file=sys.stderr)
        sys.exit(1)
    log("kernel ready")

    # stdin is read on a separate thread so "interrupt" can act immediately
    # while the main thread is blocked streaming a running cell's output.
    requests: "queue.Queue[dict | None]" = queue.Queue()
    stopping = threading.Event()

    def stop() -> None:
        stopping.set()
        try:
            # Kick the kernel out of any running cell so run_cell can exit.
            interrupt_kernel(proc, interrupt_event)
        except Exception:
            pass
        requests.put(None)

    def reader() -> None:
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            try:
                request = json.loads(line)
            except json.JSONDecodeError:
                log(f"could not parse request: {line}")
                continue
            cmd = request.get("cmd")
            if cmd == "interrupt":
                try:
                    interrupt_kernel(proc, interrupt_event)
                except Exception as exc:
                    log(f"interrupt failed: {exc}")
            elif cmd == "shutdown":
                stop()
                return
            else:
                requests.put(request)
        stop()  # stdin closed: extension is gone

    threading.Thread(target=reader, daemon=True).start()

    execution_count = 0
    try:
        while not stopping.is_set():
            request = requests.get()
            if request is None:
                break
            if request.get("cmd") == "execute":
                execution_count += 1
                run_cell(kc, proc, request.get("code", ""), execution_count, stopping)
    finally:
        try:
            kc.shutdown()
        except Exception:
            pass
        kc.stop_channels()
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
        try:
            os.unlink(conn_file)
        except OSError:
            pass


if __name__ == "__main__":
    main()
