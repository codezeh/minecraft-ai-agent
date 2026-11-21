"""t5 截图：用 playwright(Chromium) 打开 vite dev 上的**真实组件**夹具页，逐状态截 PNG。

为什么要截图：交付要求"界面上三个状态的实际截图或可复现操作步骤"。
离线环境没有 mindserver + 真 bot，所以夹具（poc/first-night-card-preview.ts）喂的是
照抄 t4 `job:*` 与 `board:list` 形状的假数据，组件本身**一行没改**。

用法（vite dev 已在 5173 跑着）：
    python web/poc/first-night-shot.py
产物：web/poc/first-night-<state>.png
"""
import os
import sys

from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
BASE = os.environ.get("PREVIEW_BASE", "http://127.0.0.1:5173/poc/first-night-card-preview.html")
APP = os.environ.get("APP_BASE", "http://127.0.0.1:5173")
STATES = ["accepted", "running", "failed", "stopped", "done", "unexecuted", "action-missing", "stopping"]


def main() -> int:
    with sync_playwright() as p:
        browser = p.chromium.launch()
        page = browser.new_page(viewport={"width": 900, "height": 760}, device_scale_factor=2)
        for state in STATES:
            page.goto(f"{BASE}?state={state}", wait_until="networkidle")
            # 等组件把状态渲染出来（.night 卡片出现、且不再处于"还没开始"的空态）
            page.wait_for_selector(".night", timeout=10_000)
            page.wait_for_timeout(300)
            out = os.path.join(HERE, f"first-night-{state}.png")
            page.screenshot(path=out, full_page=True)
            print(f"shot {state} -> {out}")

        # 真首页布局（ConsoleView）+ 卡片，见夹具 ?view=home
        page.goto(f"{BASE}?state=running&view=home", wait_until="networkidle")
        page.wait_for_selector(".night", timeout=10_000)
        page.wait_for_timeout(500)
        out = os.path.join(HERE, "first-night-home-layout.png")
        page.screenshot(path=out, full_page=True)
        print(f"shot home-layout -> {out}")

        # 真实应用外壳里的挂载点（没有 mindserver 时 `/(首页)` 会显示"未连接"空态，
        # `/board` 仍然渲染卡片 —— 用它证明"真的挂上去了"，而不是只在夹具页里）
        for path, name in (("/board", "app-board"), ("/", "app-home")):
            page.goto(f"{APP}{path}", wait_until="networkidle")
            page.wait_for_timeout(600)
            out = os.path.join(HERE, f"first-night-{name}.png")
            page.screenshot(path=out, full_page=True)
            print(f"shot {name} -> {out}")
        browser.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
