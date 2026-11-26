// 主题：外观（浅色 / 深色 / 跟随系统）× 配色方案。操作 DOM，属于 Web 界面层，不进 core。
// 配色方案参考 T3 Code：每套只给 背景 / 文字 / 强调色 三个种子色，其余 token 按固定比例推导，
// 保证所有方案的层级、对比度和组件观感一致。「经典」不写内联变量，沿用 index.css 的原始 token。
import { useSyncExternalStore } from "react";
import { platform } from "./core";

export type Appearance = "light" | "dark" | "system";
/** 兼容旧名 */
export type Theme = Appearance;

type RGB = [number, number, number];
type Seed = { bg: string; fg: string; accent: string };
export type Palette = { id: string; name: string; light: Seed; dark: Seed };

// 种子色取自 T3 Code 内置主题（apps/web/index.html 与 index.css）
export const PALETTES: Palette[] = [
  {
    id: "t3-code", name: "T3 Code",
    light: { bg: "#fcfcfc", fg: "#18181b", accent: "oklch(0.488 0.217 264)" },
    dark: { bg: "#000000", fg: "#f5f5f5", accent: "oklch(0.571 0.21 264)" },
  },
  {
    id: "t3-chat", name: "T3 Chat",
    light: { bg: "oklch(0.982446 0.010114 325.653)", fg: "oklch(0.325698 0.116116 325.037)", accent: "oklch(0.591646 0.217985 0.584)" },
    dark: { bg: "oklch(0.22813 0.020366 307.469)", fg: "oklch(0.980735 0.004092 301.426)", accent: "oklch(0.460685 0.185347 4.099)" },
  },
  {
    id: "grove", name: "Grove",
    light: { bg: "oklch(0.972369 0.005497 157.15)", fg: "oklch(0.222003 0.03479 328.979)", accent: "oklch(0.523295 0.112292 158.089)" },
    dark: { bg: "oklch(0.260865 0.02152 162.75)", fg: "oklch(0.990339 0.008411 325.64)", accent: "oklch(0.796228 0.133058 157.319)" },
  },
  {
    id: "ocean", name: "Ocean",
    light: { bg: "oklch(0.974199 0.002856 241.597)", fg: "oklch(0.222003 0.03479 328.979)", accent: "oklch(0.536684 0.120219 247.01)" },
    dark: { bg: "oklch(0.242641 0.024125 250.573)", fg: "oklch(0.990339 0.008411 325.64)", accent: "oklch(0.758933 0.105833 241.548)" },
  },
  {
    id: "ember", name: "Ember",
    light: { bg: "oklch(0.976527 0.002685 60.725)", fg: "oklch(0.222003 0.03479 328.979)", accent: "oklch(0.552831 0.129438 44.656)" },
    dark: { bg: "oklch(0.245899 0.019144 42.044)", fg: "oklch(0.990339 0.008411 325.64)", accent: "oklch(0.762174 0.124117 52.082)" },
  },
  {
    id: "iris", name: "Iris",
    light: { bg: "oklch(0.976531 0.003855 303.226)", fg: "oklch(0.222003 0.03479 328.979)", accent: "oklch(0.525348 0.15373 294.176)" },
    dark: { bg: "oklch(0.225975 0.031062 293.741)", fg: "oklch(0.990339 0.008411 325.64)", accent: "oklch(0.671712 0.169136 293.929)" },
  },
  {
    id: "classic", name: "经典",
    light: { bg: "#f7f7f9", fg: "#20212a", accent: "#515bc0" },
    dark: { bg: "#16171c", fg: "#eeeef5", accent: "#a3aeff" },
  },
];
export const DEFAULT_PALETTE = "t3-code";

// ---------------------------------------------------------------- 颜色换算

function parse(c: string): RGB {
  const m = c.match(/^oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\)$/);
  if (m) return oklch(+m[1], +m[2], +m[3]);
  const h = c.replace("#", "");
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)) as RGB;
}
function oklch(L: number, C: number, H: number): RGB {
  const a = C * Math.cos((H * Math.PI) / 180), b = C * Math.sin((H * Math.PI) / 180);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const lin = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
  return lin.map((x) => {
    const v = x <= 0.0031308 ? 12.92 * x : 1.055 * Math.max(x, 0) ** (1 / 2.4) - 0.055;
    return Math.round(Math.min(1, Math.max(0, v)) * 255);
  }) as RGB;
}
/** a 向 b 混合 t（0–1） */
const mix = (a: RGB, b: RGB, t: number): RGB => a.map((v, i) => Math.round(v + (b[i] - v) * t)) as RGB;
const luminance = ([r, g, b]: RGB) => (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
const WHITE: RGB = [255, 255, 255];
export const toHex = (c: RGB) => "#" + c.map((v) => v.toString(16).padStart(2, "0")).join("");

/** 由三个种子色推导完整 token（与 index.css 的变量名一一对应，值为 "r g b"） */
export function derive(seed: Seed, dark: boolean): Record<string, RGB> {
  const bg = parse(seed.bg), fg = parse(seed.fg), accent = parse(seed.accent);
  const tone = (t: number) => mix(bg, fg, t);
  return dark
    ? {
        app: bg, panel: bg, sunken: tone(0.06), hover: tone(0.08), line: tone(0.14), select: tone(0.11),
        fg, muted: tone(0.67), faint: tone(0.58), bubble: tone(0.1),
        primary: accent, "primary-soft": mix(bg, accent, 0.2),
        "primary-fg": luminance(accent) > 0.55 ? bg : WHITE,
        human: tone(0.67), "human-soft": tone(0.08),
      }
    : {
        app: bg, panel: mix(bg, WHITE, 0.6), sunken: tone(0.025), hover: tone(0.045), line: tone(0.1), select: tone(0.065),
        fg, muted: tone(0.7), faint: tone(0.6), bubble: tone(0.05),
        primary: accent, "primary-soft": mix(mix(bg, WHITE, 0.6), accent, 0.1),
        "primary-fg": luminance(accent) > 0.6 ? fg : WHITE,
        human: tone(0.7), "human-soft": tone(0.045),
      };
}

// ---------------------------------------------------------------- 状态与应用

type State = { appearance: Appearance; palette: string };
const subs = new Set<() => void>();
let state: State = { appearance: "system", palette: DEFAULT_PALETTE };
const mq = typeof matchMedia !== "undefined" ? matchMedia("(prefers-color-scheme: dark)") : null;
let applied: string[] = [];

export const findPalette = (id: string) => PALETTES.find((p) => p.id === id) ?? PALETTES[0];

function apply() {
  const root = document.documentElement;
  const dark = state.appearance === "dark" || (state.appearance === "system" && !!mq?.matches);
  root.classList.toggle("dark", dark);
  root.dataset.palette = state.palette;
  applied.forEach((k) => root.style.removeProperty(k));
  applied = [];
  const p = findPalette(state.palette);
  if (p.id !== "classic") {
    for (const [k, v] of Object.entries(derive(dark ? p.dark : p.light, dark))) {
      root.style.setProperty(`--${k}`, v.join(" "));
      applied.push(`--${k}`);
    }
  }
  const app = parse((dark ? p.dark : p.light).bg);
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", toHex(app));
}

function update(next: Partial<State>) {
  state = { ...state, ...next };
  apply();
  subs.forEach((f) => f());
}

/** 平台注入后调用：读取保存的外观与配色并应用 */
export function initTheme() {
  const s = platform().storage;
  state = {
    appearance: (s.get("theme") as Appearance) || "system",
    palette: s.get("theme-palette") || DEFAULT_PALETTE,
  };
  apply();
  mq?.addEventListener("change", apply);
}
export function setAppearance(a: Appearance) {
  platform().storage.set("theme", a);
  update({ appearance: a });
}
export function setPalette(id: string) {
  platform().storage.set("theme-palette", id);
  update({ palette: id });
}
/** 兼容旧名 */
export const setTheme = setAppearance;

const useState_ = () => useSyncExternalStore((f) => (subs.add(f), () => void subs.delete(f)), () => state);
export const useThemeState = useState_;
export const useTheme = () => useState_().appearance;
