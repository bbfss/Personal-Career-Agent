// 首屏同步主题启动脚本：外部同源加载，可通过 Electron 生产 CSP（script-src 'self'），
// 在 React 挂载前写入深浅模式、配色首屏色值与 macOS 字体平滑，避免启动闪烁。
(function () {
  try {
    var r = document.documentElement;
    var t = localStorage.getItem("theme") || "system";
    var d = t === "dark" || (t === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
    if (d) r.classList.add("dark");
    var p = localStorage.getItem("theme-palette") || "t3-code";
    r.dataset.palette = p;
    // 与 web/src/theme.ts 的 PALETTES 保持一致（sidebar / panel / fg / line / app），由 tests/test_web_theme.py 守卫校验
    var B = {
      "t3-code": {
        "l": [
          "250 250 250",
          "255 255 255",
          "39 39 42",
          "228 228 231",
          "252 252 252",
          "#fafafa"
        ],
        "d": [
          "0 0 0",
          "17 17 17",
          "245 245 245",
          "36 36 38",
          "10 10 10",
          "#000000"
        ]
      },
      "t3-chat": {
        "l": [
          "242 225 244",
          "250 243 251",
          "80 24 84",
          "233 217 232",
          "253 247 253",
          "#f2e1f4"
        ],
        "d": [
          "23 16 24",
          "41 35 45",
          "249 248 251",
          "62 53 68",
          "31 26 36",
          "#171018"
        ]
      },
      "grove": {
        "l": [
          "226 237 231",
          "243 247 244",
          "36 21 35",
          "203 213 209",
          "243 247 244",
          "#e2ede7"
        ],
        "d": [
          "17 30 23",
          "27 40 33",
          "255 250 255",
          "52 75 63",
          "27 40 33",
          "#111e17"
        ]
      },
      "ocean": {
        "l": [
          "228 236 242",
          "245 247 248",
          "36 21 35",
          "205 212 220",
          "245 247 248",
          "#e4ecf2"
        ],
        "d": [
          "15 24 33",
          "23 33 43",
          "255 250 255",
          "50 67 82",
          "23 33 43",
          "#0f1821"
        ]
      },
      "ember": {
        "l": [
          "243 234 229",
          "249 247 245",
          "36 21 35",
          "221 210 206",
          "249 247 245",
          "#f3eae5"
        ],
        "d": [
          "32 21 17",
          "41 30 26",
          "255 250 255",
          "82 61 51",
          "41 30 26",
          "#201511"
        ]
      },
      "iris": {
        "l": [
          "237 234 244",
          "248 247 249",
          "36 21 35",
          "214 209 222",
          "248 247 249",
          "#edeaf4"
        ],
        "d": [
          "20 17 31",
          "29 25 41",
          "255 250 255",
          "62 55 82",
          "29 25 41",
          "#14111f"
        ]
      },
      "classic": {
        "l": [
          "244 244 247",
          "255 255 255",
          "32 33 42",
          "227 227 234",
          "247 247 249",
          "#f4f4f7"
        ],
        "d": [
          "23 24 30",
          "28 29 36",
          "238 238 245",
          "53 54 66",
          "22 23 28",
          "#17181e"
        ]
      }
    };
    var row = (B[p] || B["t3-code"])[d ? "d" : "l"];
    r.style.setProperty("--sidebar", row[0]);
    r.style.setProperty("--panel", row[1]);
    r.style.setProperty("--fg", row[2]);
    r.style.setProperty("--line", row[3]);
    r.style.setProperty("--app", row[4]);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", row[5]);
    var isMac =
      /Mac/i.test(navigator.platform || navigator.userAgent || "") &&
      !/iPhone|iPad|iPod/i.test(navigator.userAgent || "") &&
      !(navigator.maxTouchPoints > 1);
    if (isMac) {
      var sm = localStorage.getItem("font-smoothing");
      if (sm === "1" || (sm === null && (window.devicePixelRatio || 1) >= 1.5)) {
        r.style.setProperty("-webkit-font-smoothing", "antialiased");
        r.style.setProperty("-moz-osx-font-smoothing", "grayscale");
      }
    }
  } catch (e) {}
  // 桌面端沉浸式窗口外壳：preload 经 additionalArguments 同步注入平台标识，首帧即挂上 data-desktop / data-chrome，
  // 侧栏交通灯避让与 Windows 右上角安全区从第一帧生效，不闪烁；浏览器端无 pcaDesktop，不写任何属性（规则与 src/platform/chrome.ts 一致）
  try {
    var os = window.pcaDesktop && window.pcaDesktop.platform;
    if (os === "darwin" || os === "win32" || os === "linux") {
      document.documentElement.setAttribute("data-desktop", os);
      if (os !== "linux") document.documentElement.setAttribute("data-chrome", "frameless");
    }
  } catch (e) {}
})();
