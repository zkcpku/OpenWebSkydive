"""
Minimal synchronous Python client for `benchmarks/pw-bridge.mjs` (`playwright-core` in Node.js).
"""

from __future__ import annotations

import base64
import json
import subprocess
from pathlib import Path
from typing import Any, Dict, Optional

BRIDGE_MJS = Path(__file__).resolve().parent / "pw-bridge.mjs"


class _MouseProxy:
    def __init__(self, page: "BridgePage") -> None:
        self._p = page

    def click(self, x: float, y: float) -> None:
        self._p._rpc("click", pid=self._p.pid, x=float(x), y=float(y))

    def wheel(self, dx: float, dy: float) -> None:
        self._p._rpc("wheel", pid=self._p.pid, dx=float(dx), dy=float(dy))


class _KeyboardProxy:
    def __init__(self, page: "BridgePage") -> None:
        self._p = page

    def press(self, key: str) -> None:
        self._p._rpc("press", pid=self._p.pid, key=key)

    def type(self, text: str, delay: int = 6) -> None:
        for ch in text:
            self._p._rpc("press", pid=self._p.pid, key=ch)


class BridgePage:
    def __init__(self, client: "PlaywrightBridge", pid: str) -> None:
        self._c = client
        self.pid = pid
        self.mouse = _MouseProxy(self)
        self.keyboard = _KeyboardProxy(self)

    def _rpc(self, cmd: str, **kwargs: Any) -> Any:
        return self._c.rpc(cmd, **kwargs)

    @property
    def url(self) -> str:
        return str(self._rpc("url", pid=self.pid))

    def bring_to_front(self) -> None:
        self._rpc("bring_to_front", pid=self.pid)

    def goto(self, url: str, wait_until: str = "load", timeout: int = 20000) -> str:
        return str(self._rpc("goto", pid=self.pid, url=url, wait_until=wait_until, timeout=timeout))

    def wait_for_load_state(self, state: str = "domcontentloaded", timeout: int = 3000) -> None:
        self._rpc("wait_load", pid=self.pid, state=state, timeout=timeout)

    def wait_pre_text(self, timeout: int = 8000) -> str:
        return str(self._rpc("wait_pre_text", pid=self.pid, timeout=timeout))

    def evaluate(self, expr: str) -> Any:
        return self._rpc("evaluate", pid=self.pid, expr=expr)

    def type_at(self, x: float, y: float, text: str, submit: bool = False) -> None:
        self._rpc("type_at", pid=self.pid, x=float(x), y=float(y), text=text, submit=bool(submit))

    def screenshot(self, type: str = "png", quality: int = 82, path: Optional[str] = None) -> bytes:
        res = self._rpc("screenshot", pid=self.pid, type=type, quality=quality, path=path)
        if path:
            return Path(path).read_bytes()
        return base64.b64decode(res)


class BridgeContext:
    def __init__(self, client: "PlaywrightBridge", cid: str) -> None:
        self._c = client
        self.cid = cid

    def new_page(self) -> BridgePage:
        pid = str(self._c.rpc("new_page", cid=self.cid))
        return BridgePage(self._c, pid)

    def close(self) -> None:
        self._c.rpc("close_context", cid=self.cid)


class PlaywrightBridge:
    def __init__(self) -> None:
        self._proc = subprocess.Popen(
            ["node", str(BRIDGE_MJS)],
            cwd=str(BRIDGE_MJS.parent.parent),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
            bufsize=1,
        )
        self._req_id = 0

    def __enter__(self) -> "PlaywrightBridge":
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()

    def rpc(self, cmd: str, **kwargs: Any) -> Any:
        self._req_id += 1
        payload: Dict[str, Any] = {"id": self._req_id, "cmd": cmd, **kwargs}
        assert self._proc.stdin is not None and self._proc.stdout is not None
        self._proc.stdin.write(json.dumps(payload) + "\n")
        self._proc.stdin.flush()
        line = self._proc.stdout.readline()
        if not line:
            raise RuntimeError("Playwright bridge exited unexpectedly")
        resp = json.loads(line)
        if not resp.get("ok"):
            raise RuntimeError(resp.get("error") or f"RPC {cmd} failed")
        return resp.get("result")

    def new_context(self, viewport: Optional[Dict[str, int]] = None) -> BridgeContext:
        vp = viewport or {"width": 1280, "height": 800}
        cid = str(self.rpc("new_context", width=vp["width"], height=vp["height"]))
        return BridgeContext(self, cid)

    def close(self) -> None:
        if self._proc.poll() is None:
            try:
                self.rpc("quit")
            except Exception:
                pass
            try:
                self._proc.terminate()
            except Exception:
                pass
