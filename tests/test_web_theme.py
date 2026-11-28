"""前端主题、字体渲染与桌面端 CSP 一致性守卫测试。

将审查暴露的问题固化为自动校验：
1. web/index.html 不含会被 Electron CSP (script-src 'self') 拦截的内联 <script>，且加载外部 ./theme-boot.js；
2. web/public/theme-boot.js 的 7 套首屏配色与 web/src/theme.ts 的 resolveTokens 精确一致；
3. web/src/index.css 的 :root / .dark 默认值与 T3 Code 配色精确一致，杜绝双源漂移；
4. 全套 7 × 2 配色在正文、选中行（bg-select）、气泡（bg-bubble）、侧栏与语义色上全部满足 WCAG AA 对比度；
5. 「字体平滑」设置项仅在 macOS 显示，且字体栈在 Windows 上优先使用带 hinting 的 Segoe UI。
"""

from __future__ import annotations

import json
import math
import re
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WEB = ROOT / "web"


def _load_resolved_palettes() -> dict[str, dict[str, dict[str, list[int]]]]:
    """通过 web/node_modules/esbuild 解析 web/src/theme.ts 并调用真实的 resolveTokens。"""
    js = r"""
const esbuild = require("./web/node_modules/esbuild");
const fs = require("fs");
const code = fs.readFileSync("web/src/theme.ts", "utf8");
const out = esbuild.transformSync(code, { loader: "ts", format: "cjs" }).code;
const mod = { exports: {} };
const fn = new Function("exports", "require", "module", out);
fn(
  mod.exports,
  (id) =>
    id === "react"
      ? { useSyncExternalStore: () => {} }
      : { platform: () => ({ storage: { get: () => null, set: () => {} } }) },
  mod,
);
const { PALETTES, resolveTokens } = mod.exports;
const res = {};
for (const p of PALETTES) {
  res[p.id] = { light: resolveTokens(p, false), dark: resolveTokens(p, true) };
}
process.stdout.write(JSON.stringify(res));
"""
    proc = subprocess.run(["node", "-e", js], cwd=ROOT, check=True, capture_output=True, text=True)
    return json.loads(proc.stdout)


def _rel_luminance(rgb: list[int]) -> float:
    def ch(c: int) -> float:
        x = c / 255.0
        return x / 12.92 if x <= 0.03928 else ((x + 0.055) / 1.055) ** 2.4

    return 0.2126 * ch(rgb[0]) + 0.7152 * ch(rgb[1]) + 0.0722 * ch(rgb[2])


def _contrast(a: list[int], b: list[int]) -> float:
    la, lb = _rel_luminance(a), _rel_luminance(b)
    return (max(la, lb) + 0.05) / (min(la, lb) + 0.05)


def test_index_html_csp_and_theme_boot_sync() -> None:
    html = (WEB / "index.html").read_text(encoding="utf-8")
    # 所有 <script> 都必须带 src，不能有会被 Electron script-src 'self' 拦截的内联脚本
    scripts = re.findall(r"<script\b([^>]*)>(.*?)</script>", html, flags=re.S | re.I)
    assert scripts, "index.html 缺少脚本标签"
    for attrs, body in scripts:
        assert "src=" in attrs and not body.strip(), f"发现内联脚本，将被桌面端 CSP 拦截: <script{attrs}>"
    assert '<script src="./theme-boot.js"></script>' in html

    boot_path = WEB / "public" / "theme-boot.js"
    assert boot_path.is_file(), "缺少 web/public/theme-boot.js"
    boot_js = boot_path.read_text(encoding="utf-8")
    m = re.search(r"var B = (\{[\s\S]*?\n    \});", boot_js)
    assert m, "未能从 theme-boot.js 解析首屏配色表"
    boot_table = json.loads(
        subprocess.run(
            ["node", "-e", f"process.stdout.write(JSON.stringify({m.group(1)}))"],
            check=True,
            capture_output=True,
            text=True,
        ).stdout
    )
    palettes = _load_resolved_palettes()
    assert set(boot_table.keys()) == set(palettes.keys())
    for pid, modes in palettes.items():
        for short, full in (("l", "light"), ("d", "dark")):
            tokens = modes[full]
            expected = [
                " ".join(map(str, tokens["sidebar"])),
                " ".join(map(str, tokens["panel"])),
                " ".join(map(str, tokens["fg"])),
                " ".join(map(str, tokens["line"])),
                " ".join(map(str, tokens["app"])),
                "#" + "".join(f"{v:02x}" for v in tokens["sidebar"]),
            ]
            assert boot_table[pid][short] == expected, f"theme-boot.js {pid}:{full} 与 theme.ts 不一致"


def test_index_css_defaults_match_t3_code_palette() -> None:
    css = (WEB / "src" / "index.css").read_text(encoding="utf-8")
    t3 = _load_resolved_palettes()["t3-code"]

    def extract_vars(selector_regex: str) -> dict[str, str]:
        m = re.search(selector_regex + r"\s*\{([^}]+)\}", css, flags=re.S)
        assert m, f"未在 index.css 找到 {selector_regex}"
        return dict(re.findall(r"--([a-z0-9-]+)\s*:\s*(\d+\s+\d+\s+\d+)\s*;", m.group(1)))

    light_vars = extract_vars(r":root")
    dark_vars = extract_vars(r"\n\.dark")
    for role, rgb in t3["light"].items():
        assert light_vars.get(role) == " ".join(map(str, rgb)), f":root --{role} 漂移"
    for role, rgb in t3["dark"].items():
        assert dark_vars.get(role) == " ".join(map(str, rgb)), f".dark --{role} 漂移"


def test_all_palettes_wcag_aa_contrast() -> None:
    palettes = _load_resolved_palettes()
    pairs = [
        ("fg", "panel", 7.0),
        ("fg", "select", 6.0),
        ("fg", "bubble", 6.0),
        ("fg", "primary-soft", 6.0),
        ("muted", "panel", 4.5),
        ("muted", "select", 4.5),
        ("muted", "bubble", 4.5),
        ("faint", "panel", 4.5),
        ("faint", "select", 4.5),
        ("sidebar-fg", "sidebar", 7.0),
        ("sidebar-fg", "sidebar-active", 6.0),
        ("sidebar-muted", "sidebar", 4.5),
        ("primary-fg", "primary", 4.5),
        ("primary-ink", "panel", 4.5),
        ("primary-ink", "primary-soft", 4.5),
        ("primary-ink", "select", 4.5),
        ("primary-ink", "hover", 4.5),
        ("danger", "panel", 4.5),
        ("danger", "danger-soft", 4.5),
        ("danger-fg", "danger-bg", 4.5),
        ("warn", "panel", 4.5),
        ("warn", "warn-soft", 4.5),
        ("ok", "panel", 4.5),
        ("ok", "ok-soft", 4.5),
    ]
    failures: list[str] = []
    for pid, modes in palettes.items():
        for mode, tokens in modes.items():
            for fg, bg, minimum in pairs:
                ratio = _contrast(tokens[fg], tokens[bg])
                if ratio < minimum:
                    failures.append(f"{pid}:{mode} {fg} on {bg} = {ratio:.2f} < {minimum}")
            # .btn-danger hover 使用 filter: brightness(0.92)，前景与背景同步按 0.92 缩放
            hover_fg = [math.floor(c * 0.92) for c in tokens["danger-fg"]]
            hover_bg = [math.floor(c * 0.92) for c in tokens["danger-bg"]]
            hover_cr = _contrast(hover_fg, hover_bg)
            if hover_cr < 4.5:
                failures.append(f"{pid}:{mode} danger-fg on danger-bg:hover = {hover_cr:.2f} < 4.5")
    assert not failures, "对比度未达标:\n" + "\n".join(failures)


def test_font_stack_and_macos_smoothing_gate() -> None:
    css = (WEB / "src" / "index.css").read_text(encoding="utf-8")
    m = re.search(r"--font-sans\s*:\s*([^;]+);", css)
    assert m, "缺少 --font-sans"
    stack = m.group(1)
    assert stack.index("Segoe UI") < stack.index("Inter Variable"), "Windows 应优先走带 hinting 的 Segoe UI，再回退 Inter Variable"

    tw = (WEB / "tailwind.config.ts").read_text(encoding="utf-8")
    assert 'textColor:' in tw and 'DEFAULT: v("primary-ink")' in tw, "text-primary 必须映射到 --primary-ink"

    contacts = (WEB / "src" / "pages" / "Contacts.tsx").read_text(encoding="utf-8")
    assert "isMacOS()" in contacts and "字体平滑" in contacts
