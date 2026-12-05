// 主题：外观（浅色 / 深色 / 跟随系统）× T3 Code 内置配色方案 × macOS 字体平滑。操作 DOM，属于 Web 界面层，不进 core。
// 配色完整复用 T3 Code 6 套内置主题（T3 Code / T3 Chat / Grove / Ocean / Ember / Iris）的浅深色角色表，
// 保留完整 OKLCH 彩度与独立侧栏层级，并保留「经典」方案；index.css 首屏默认即为 T3 Code 配色。
import { useSyncExternalStore } from "react";
import { platform, type WindowTheme } from "./core";

export type Appearance = "light" | "dark" | "system";
/** 兼容旧名 */
export type Theme = Appearance;

export type RGB = [number, number, number];

/** 单套配色（浅色或深色）对应的原始颜色定义，支持 hex 与 oklch(...) */
export type RoleSpec = {
  app: string;
  panel: string;
  sunken: string;
  popover: string;
  hover: string;
  select: string;
  line: string;
  "input-line": string;
  fg: string;
  muted: string;
  faint: string;
  bubble: string;
  code: string;
  primary: string;
  "primary-fg": string;
  "primary-soft": string;
  "primary-ink": string;
  sidebar: string;
  "sidebar-fg": string;
  "sidebar-muted": string;
  "sidebar-hover": string;
  "sidebar-active": string;
  "sidebar-border": string;
  danger: string;
  "danger-bg": string;
  "danger-fg": string;
  "danger-soft": string;
  warn: string;
  "warn-soft": string;
  ok: string;
  "ok-soft": string;
  human: string;
  "human-soft": string;
  scrollbar: string;
  "scrollbar-hover": string;
};

export type Palette = {
  id: string;
  name: string;
  /** 浅色下侧栏激活项为纯白卡片、需要 1px 轻描边时设为 true */
  lightActiveRing?: boolean;
  light: RoleSpec;
  dark: RoleSpec;
};

// 角色值取自 T3 Code 内置主题（themePalette + main CSS），并校验全套选行/气泡 WCAG AA 对比度
export const PALETTES: Palette[] = [
  {
    id: "t3-code",
    name: "Slate",
    lightActiveRing: true,
    light: {
      app: "#fcfcfc",
      panel: "#ffffff",
      sunken: "#fafafa",
      popover: "#ffffff",
      hover: "#f4f4f5",
      select: "#ededf0",
      line: "#e4e4e7",
      "input-line": "#d4d4d8",
      fg: "#27272a",
      muted: "#63636e",
      faint: "#676773",
      bubble: "#ebebed",
      code: "#f7f7f8",
      primary: "#1b4ed8",
      "primary-fg": "#ffffff",
      "primary-soft": "#e0e6f7",
      "primary-ink": "#1b4ed8",
      sidebar: "#fafafa",
      "sidebar-fg": "#27272a",
      "sidebar-muted": "#676773",
      "sidebar-hover": "#f1f1f4",
      "sidebar-active": "#ffffff",
      "sidebar-border": "#e4e4e7",
      danger: "#c10007",
      "danger-bg": "#c81e24",
      "danger-fg": "#ffffff",
      "danger-soft": "#fcebec",
      warn: "#bb4d00",
      "warn-soft": "#fcf4e8",
      ok: "#047857",
      "ok-soft": "#ecfdf5",
      human: "#63636e",
      "human-soft": "#f4f4f5",
      scrollbar: "#d4d4d8",
      "scrollbar-hover": "#a1a1aa",
    },
    dark: {
      app: "#0a0a0a",
      panel: "#111111",
      sunken: "#0a0a0a",
      popover: "#161618",
      hover: "#1c1c1e",
      select: "#232326",
      line: "#242426",
      "input-line": "#2c2c30",
      fg: "#f5f5f5",
      muted: "#a6a6a8",
      faint: "#969699",
      bubble: "#1e1e20",
      code: "#0c0c0e",
      primary: "#346bf1",
      "primary-fg": "#ffffff",
      "primary-soft": "#121b34",
      "primary-ink": "#51a2ff",
      sidebar: "#000000",
      "sidebar-fg": "#f1f3f7",
      "sidebar-muted": "#a3a3a3",
      "sidebar-hover": "#131314",
      "sidebar-active": "#1a1b1b",
      "sidebar-border": "#18181a",
      danger: "#ff6467",
      "danger-bg": "#c82330",
      "danger-fg": "#ffffff",
      "danger-soft": "#301214",
      warn: "#ffb900",
      "warn-soft": "#312108",
      ok: "#34d399",
      "ok-soft": "#0d2a20",
      human: "#a6a6a8",
      "human-soft": "#1c1c1e",
      scrollbar: "#2a2a2e",
      "scrollbar-hover": "#3f3f46",
    },
  },
  {
    id: "t3-chat",
    name: "Blossom",
    light: {
      app: "oklch(0.982446 0.010114 325.653)",
      panel: "oklch(0.971835 0.012884 321.894)",
      sunken: "oklch(0.953855 0.019695 315.668)",
      popover: "oklch(1 0 0)",
      hover: "oklch(0.939552 0.024286 321.664)",
      select: "oklch(0.916 0.032 325)",
      line: "oklch(0.903 0.025 328.096)",
      "input-line": "oklch(0.851713 0.055822 336.6)",
      fg: "oklch(0.325698 0.116116 325.037)",
      muted: "oklch(0.47 0.175 354.544)",
      faint: "oklch(0.485 0.095 323.149)",
      bubble: "oklch(0.926746 0.037898 332.6)",
      code: "oklch(0.953855 0.019695 315.668)",
      primary: "oklch(0.591646 0.217985 0.584)",
      "primary-fg": "oklch(1 0 0)",
      "primary-soft": "oklch(0.930264 0.036194 341.45)",
      "primary-ink": "oklch(0.494754 0.190937 354.544)",
      sidebar: "oklch(0.928886 0.031178 322.592)",
      "sidebar-fg": "oklch(0.325698 0.116116 325.037)",
      "sidebar-muted": "oklch(0.494754 0.190937 354.544)",
      "sidebar-hover": "oklch(0.96 0.016 324)",
      "sidebar-active": "oklch(0.978851 0.001321 106.424)",
      "sidebar-border": "oklch(0.885 0.03 328)",
      danger: "oklch(0.458704 0.169677 3.815)",
      "danger-bg": "oklch(0.52 0.2 7.734)",
      "danger-fg": "#ffffff",
      "danger-soft": "oklch(0.942787 0.032076 344.963)",
      warn: "oklch(0.54612 0.143036 48.949)",
      "warn-soft": "oklch(0.962901 0.015297 48.56)",
      ok: "#047857",
      "ok-soft": "#e8f7f0",
      human: "oklch(0.47 0.175 354.544)",
      "human-soft": "oklch(0.939552 0.024286 321.664)",
      scrollbar: "oklch(0.85 0.04 330)",
      "scrollbar-hover": "oklch(0.75 0.06 330)",
    },
    dark: {
      app: "oklch(0.22813 0.020366 307.469)",
      panel: "oklch(0.267101 0.02016 311.799)",
      sunken: "oklch(0.22813 0.020366 307.469)",
      popover: "oklch(0.205 0.018 320)",
      hover: "oklch(0.32 0.032 310)",
      select: "oklch(0.345 0.046 308.491)",
      line: "oklch(0.345 0.028 312)",
      "input-line": "oklch(0.405 0.036 320)",
      fg: "oklch(0.980735 0.004092 301.426)",
      muted: "oklch(0.84 0.028 338)",
      faint: "oklch(0.77 0.024 330)",
      bubble: "oklch(0.325 0.026 312)",
      code: "oklch(0.22813 0.020366 307.469)",
      primary: "oklch(0.460685 0.185347 4.099)",
      "primary-fg": "oklch(0.901233 0.057189 343.694)",
      "primary-soft": "oklch(0.305 0.068 342.914)",
      "primary-ink": "oklch(0.835 0.105 344)",
      sidebar: "oklch(0.185778 0.019368 322.159)",
      "sidebar-fg": "oklch(0.967434 0.001326 286.375)",
      "sidebar-muted": "oklch(0.82 0.03 340)",
      "sidebar-hover": "oklch(0.23366 0.026081 338.196)",
      "sidebar-active": "oklch(0.275 0.034 336)",
      "sidebar-border": "oklch(0.269132 0.030766 351.067)",
      danger: "oklch(0.8 0.1 8)",
      "danger-bg": "oklch(0.48 0.17 6)",
      "danger-fg": "oklch(0.96 0.02 344)",
      "danger-soft": "oklch(0.29 0.058 348)",
      warn: "oklch(0.836861 0.164422 84.429)",
      "warn-soft": "oklch(0.321706 0.036256 60.806)",
      ok: "#4ade80",
      "ok-soft": "oklch(0.29 0.045 155)",
      human: "oklch(0.84 0.028 338)",
      "human-soft": "oklch(0.32 0.032 310)",
      scrollbar: "oklch(0.38 0.03 316)",
      "scrollbar-hover": "oklch(0.48 0.04 316)",
    },
  },
  {
    id: "grove",
    name: "Grove",
    light: {
      app: "oklch(0.972369 0.005497 157.15)",
      panel: "oklch(0.972369 0.005497 157.15)",
      sunken: "oklch(0.945455 0.012308 162.879)",
      popover: "oklch(0.985 0.004 157.15)",
      hover: "oklch(0.922 0.018 164.612)",
      select: "oklch(0.902 0.023 165)",
      line: "oklch(0.864831 0.01312 167.255)",
      "input-line": "oklch(0.829746 0.016084 168.234)",
      fg: "oklch(0.222003 0.03479 328.979)",
      muted: "oklch(0.46 0.014 320.683)",
      faint: "oklch(0.47 0.015 326.176)",
      bubble: "oklch(0.908 0.022 164.929)",
      code: "oklch(0.955888 0.004783 158.391)",
      primary: "oklch(0.523295 0.112292 158.089)",
      "primary-fg": "oklch(0.990339 0.008411 325.64)",
      "primary-soft": "oklch(0.900411 0.02384 164.795)",
      "primary-ink": "oklch(0.388012 0.080082 158.768)",
      sidebar: "oklch(0.936464 0.014601 163.554)",
      "sidebar-fg": "oklch(0.222003 0.03479 328.979)",
      "sidebar-muted": "oklch(0.48 0.013 318.897)",
      "sidebar-hover": "oklch(0.886676 0.027374 164.983)",
      "sidebar-active": "oklch(0.85335 0.03597 165.158)",
      "sidebar-border": "oklch(0.860274 0.010287 168.339)",
      danger: "oklch(0.509494 0.208583 28.513)",
      "danger-bg": "oklch(0.52 0.2 25.436)",
      "danger-fg": "#ffffff",
      "danger-soft": "oklch(0.936968 0.014243 26.295)",
      warn: "oklch(0.545036 0.155019 45.359)",
      "warn-soft": "oklch(0.953175 0.02009 93.379)",
      ok: "oklch(0.45 0.095 158)",
      "ok-soft": "oklch(0.91 0.024 162)",
      human: "oklch(0.46 0.014 320.683)",
      "human-soft": "oklch(0.922 0.018 164.612)",
      scrollbar: "oklch(0.824752 0.005 164)",
      "scrollbar-hover": "oklch(0.755495 0.008 164)",
    },
    dark: {
      app: "oklch(0.260865 0.02152 162.75)",
      panel: "oklch(0.260865 0.02152 162.75)",
      sunken: "oklch(0.225 0.02 162.75)",
      popover: "oklch(0.32 0.02 165)",
      hover: "oklch(0.32 0.036 160.5)",
      select: "oklch(0.345 0.044 159.8)",
      line: "oklch(0.39 0.036 161)",
      "input-line": "oklch(0.45 0.042 161)",
      fg: "oklch(0.990339 0.008411 325.64)",
      muted: "oklch(0.78 0.012 170)",
      faint: "oklch(0.76 0.008 175)",
      bubble: "oklch(0.335 0.04 160)",
      code: "oklch(0.225 0.02 163)",
      primary: "oklch(0.796228 0.133058 157.319)",
      "primary-fg": "oklch(0.222003 0.03479 328.979)",
      "primary-soft": "oklch(0.355 0.048 159.5)",
      "primary-ink": "oklch(0.86276 0.089288 159.704)",
      sidebar: "oklch(0.22 0.022 162)",
      "sidebar-fg": "oklch(0.990339 0.008411 325.64)",
      "sidebar-muted": "oklch(0.74 0.008 175.89)",
      "sidebar-hover": "oklch(0.295 0.034 160.5)",
      "sidebar-active": "oklch(0.345 0.044 159.8)",
      "sidebar-border": "oklch(0.36 0.028 162)",
      danger: "oklch(0.704237 0.187511 22.228)",
      "danger-bg": "oklch(0.52 0.19 23.473)",
      "danger-fg": "#ffffff",
      "danger-soft": "oklch(0.312773 0.02923 32.121)",
      warn: "oklch(0.829017 0.171221 81.038)",
      "warn-soft": "oklch(0.345524 0.046882 99.736)",
      ok: "oklch(0.796228 0.133058 157.319)",
      "ok-soft": "oklch(0.335 0.044 160)",
      human: "oklch(0.78 0.012 170)",
      "human-soft": "oklch(0.32 0.036 160.5)",
      scrollbar: "oklch(0.45 0.02 164)",
      "scrollbar-hover": "oklch(0.55 0.02 164)",
    },
  },
  {
    id: "ocean",
    name: "Ocean",
    light: {
      app: "oklch(0.974199 0.002856 241.597)",
      panel: "oklch(0.974199 0.002856 241.597)",
      sunken: "oklch(0.948004 0.009649 241.695)",
      popover: "oklch(0.986 0.002 241.597)",
      hover: "oklch(0.924 0.016 241.836)",
      select: "oklch(0.905 0.021 242)",
      line: "oklch(0.867646 0.013482 252.362)",
      "input-line": "oklch(0.832939 0.017389 252.598)",
      fg: "oklch(0.222003 0.03479 328.979)",
      muted: "oklch(0.46 0.018 313.823)",
      faint: "oklch(0.47 0.017 323.531)",
      bubble: "oklch(0.91 0.02 241.913)",
      code: "oklch(0.957684 0.002906 253.68)",
      primary: "oklch(0.536684 0.120219 247.01)",
      "primary-fg": "oklch(0.990339 0.008411 325.64)",
      "primary-soft": "oklch(0.904165 0.021144 241.874)",
      "primary-ink": "oklch(0.397497 0.084999 246.523)",
      sidebar: "oklch(0.939254 0.01193 241.729)",
      "sidebar-fg": "oklch(0.222003 0.03479 328.979)",
      "sidebar-muted": "oklch(0.48 0.018 311.433)",
      "sidebar-hover": "oklch(0.890798 0.024681 241.933)",
      "sidebar-active": "oklch(0.858363 0.033325 242.089)",
      "sidebar-border": "oklch(0.862823 0.011384 256.926)",
      danger: "oklch(0.509494 0.208583 28.513)",
      "danger-bg": "oklch(0.52 0.2 25.436)",
      "danger-fg": "#ffffff",
      "danger-soft": "oklch(0.938747 0.016377 7.186)",
      warn: "oklch(0.546927 0.155556 45.359)",
      "warn-soft": "oklch(0.954846 0.016009 81.731)",
      ok: "#047857",
      "ok-soft": "#e6f5ee",
      human: "oklch(0.46 0.018 313.823)",
      "human-soft": "oklch(0.924 0.016 241.836)",
      scrollbar: "oklch(0.826271 0.008 248)",
      "scrollbar-hover": "oklch(0.756866 0.012 248)",
    },
    dark: {
      app: "oklch(0.242641 0.024125 250.573)",
      panel: "oklch(0.242641 0.024125 250.573)",
      sunken: "oklch(0.205 0.022 250.573)",
      popover: "oklch(0.305 0.022 254)",
      hover: "oklch(0.31 0.035 246)",
      select: "oklch(0.335 0.042 244.8)",
      line: "oklch(0.375 0.034 246)",
      "input-line": "oklch(0.435 0.04 245)",
      fg: "oklch(0.990339 0.008411 325.64)",
      muted: "oklch(0.77 0.016 260)",
      faint: "oklch(0.75 0.013 266)",
      bubble: "oklch(0.325 0.038 245)",
      code: "oklch(0.205 0.022 251)",
      primary: "oklch(0.758933 0.105833 241.548)",
      "primary-fg": "oklch(0.222003 0.03479 328.979)",
      "primary-soft": "oklch(0.345 0.046 244)",
      "primary-ink": "oklch(0.840844 0.069217 240.151)",
      sidebar: "oklch(0.205 0.023 250)",
      "sidebar-fg": "oklch(0.990339 0.008411 325.64)",
      "sidebar-muted": "oklch(0.73 0.014 266.424)",
      "sidebar-hover": "oklch(0.285 0.034 246)",
      "sidebar-active": "oklch(0.335 0.042 244.8)",
      "sidebar-border": "oklch(0.345 0.028 248)",
      danger: "oklch(0.702184 0.189226 22.228)",
      "danger-bg": "oklch(0.52 0.19 23.473)",
      "danger-fg": "#ffffff",
      "danger-soft": "oklch(0.298933 0.036443 350.094)",
      warn: "oklch(0.829017 0.171221 81.038)",
      "warn-soft": "oklch(0.329449 0.028712 84.495)",
      ok: "#34d399",
      "ok-soft": "oklch(0.305 0.042 162)",
      human: "oklch(0.77 0.016 260)",
      "human-soft": "oklch(0.31 0.035 246)",
      scrollbar: "oklch(0.43 0.022 250)",
      "scrollbar-hover": "oklch(0.54 0.026 250)",
    },
  },
  {
    id: "ember",
    name: "Ember",
    light: {
      app: "oklch(0.976527 0.002685 60.725)",
      panel: "oklch(0.976527 0.002685 60.725)",
      sunken: "oklch(0.950842 0.009273 51.528)",
      popover: "oklch(0.988 0.002 60.725)",
      hover: "oklch(0.928 0.016 49.597)",
      select: "oklch(0.908 0.02 49.2)",
      line: "oklch(0.870631 0.013204 39.431)",
      "input-line": "oklch(0.836213 0.017153 38.661)",
      fg: "oklch(0.222003 0.03479 328.979)",
      muted: "oklch(0.465 0.018 341.181)",
      faint: "oklch(0.475 0.017 331.964)",
      bubble: "oklch(0.914 0.019 49.163)",
      code: "oklch(0.959965 0.002668 47.512)",
      primary: "oklch(0.552831 0.129438 44.656)",
      "primary-fg": "oklch(0.990339 0.008411 325.64)",
      "primary-soft": "oklch(0.907902 0.020621 49.36)",
      "primary-ink": "oklch(0.408647 0.091207 45.037)",
      sidebar: "oklch(0.942267 0.01151 50.785)",
      "sidebar-fg": "oklch(0.222003 0.03479 328.979)",
      "sidebar-muted": "oklch(0.485 0.018 343.427)",
      "sidebar-hover": "oklch(0.894819 0.024151 49.073)",
      "sidebar-active": "oklch(0.863104 0.032855 48.586)",
      "sidebar-border": "oklch(0.865593 0.011154 35.246)",
      danger: "oklch(0.509494 0.208583 28.513)",
      "danger-bg": "oklch(0.52 0.2 25.436)",
      "danger-fg": "#ffffff",
      "danger-soft": "oklch(0.941094 0.019938 19.375)",
      warn: "oklch(0.549154 0.156188 45.359)",
      "warn-soft": "oklch(0.957148 0.020843 76.702)",
      ok: "#047857",
      "ok-soft": "#ebf6ef",
      human: "oklch(0.465 0.018 341.181)",
      "human-soft": "oklch(0.928 0.016 49.597)",
      scrollbar: "oklch(0.828185 0.008 45)",
      "scrollbar-hover": "oklch(0.758584 0.012 45)",
    },
    dark: {
      app: "oklch(0.245899 0.019144 42.044)",
      panel: "oklch(0.245899 0.019144 42.044)",
      sunken: "oklch(0.208 0.017 42.044)",
      popover: "oklch(0.31 0.018 38)",
      hover: "oklch(0.315 0.035 49)",
      select: "oklch(0.34 0.042 49.5)",
      line: "oklch(0.38 0.034 48)",
      "input-line": "oklch(0.44 0.04 49)",
      fg: "oklch(0.990339 0.008411 325.64)",
      muted: "oklch(0.78 0.015 32)",
      faint: "oklch(0.76 0.011 22)",
      bubble: "oklch(0.33 0.038 49.5)",
      code: "oklch(0.208 0.017 40)",
      primary: "oklch(0.762174 0.124117 52.082)",
      "primary-fg": "oklch(0.222003 0.03479 328.979)",
      "primary-soft": "oklch(0.35 0.046 50)",
      "primary-ink": "oklch(0.841456 0.079585 53.521)",
      sidebar: "oklch(0.208 0.019 42)",
      "sidebar-fg": "oklch(0.990339 0.008411 325.64)",
      "sidebar-muted": "oklch(0.73 0.012 24.638)",
      "sidebar-hover": "oklch(0.29 0.032 48)",
      "sidebar-active": "oklch(0.34 0.042 49.5)",
      "sidebar-border": "oklch(0.35 0.028 45)",
      danger: "oklch(0.702184 0.189226 22.228)",
      "danger-bg": "oklch(0.52 0.19 23.473)",
      "danger-fg": "#ffffff",
      "danger-soft": "oklch(0.310955 0.059624 24.334)",
      warn: "oklch(0.829017 0.171221 81.038)",
      "warn-soft": "oklch(0.339137 0.055638 66.911)",
      ok: "#34d399",
      "ok-soft": "oklch(0.305 0.04 156)",
      human: "oklch(0.78 0.015 32)",
      "human-soft": "oklch(0.315 0.035 49)",
      scrollbar: "oklch(0.44 0.02 42)",
      "scrollbar-hover": "oklch(0.55 0.025 42)",
    },
  },
  {
    id: "iris",
    name: "Iris",
    light: {
      app: "oklch(0.976531 0.003855 303.226)",
      panel: "oklch(0.976531 0.003855 303.226)",
      sunken: "oklch(0.950194 0.011956 300.733)",
      popover: "oklch(0.988 0.003 303.226)",
      hover: "oklch(0.928 0.019 299.986)",
      select: "oklch(0.908 0.025 299.6)",
      line: "oklch(0.869608 0.018226 303.859)",
      "input-line": "oklch(0.834773 0.023405 303.676)",
      fg: "oklch(0.222003 0.03479 328.979)",
      muted: "oklch(0.465 0.022 321.556)",
      faint: "oklch(0.475 0.019 325.652)",
      bubble: "oklch(0.914 0.023 299.758)",
      code: "oklch(0.95997 0.004338 306.542)",
      primary: "oklch(0.525348 0.15373 294.176)",
      "primary-fg": "oklch(0.990339 0.008411 325.64)",
      "primary-soft": "oklch(0.90602 0.025754 299.867)",
      "primary-ink": "oklch(0.389926 0.10825 294.547)",
      sidebar: "oklch(0.941387 0.014687 300.474)",
      "sidebar-fg": "oklch(0.222003 0.03479 328.979)",
      "sidebar-muted": "oklch(0.485 0.022 320.681)",
      "sidebar-hover": "oklch(0.892522 0.030022 299.704)",
      "sidebar-active": "oklch(0.85971 0.040501 299.36)",
      "sidebar-border": "oklch(0.864805 0.015938 305.371)",
      danger: "oklch(0.509494 0.208583 28.513)",
      "danger-bg": "oklch(0.52 0.2 25.436)",
      "danger-fg": "#ffffff",
      "danger-soft": "oklch(0.941043 0.019582 4.235)",
      warn: "oklch(0.549154 0.156188 45.359)",
      "warn-soft": "oklch(0.957054 0.016197 69.932)",
      ok: "#047857",
      "ok-soft": "#e9f6f0",
      human: "oklch(0.465 0.022 321.556)",
      "human-soft": "oklch(0.928 0.019 299.986)",
      scrollbar: "oklch(0.828195 0.012 303)",
      "scrollbar-hover": "oklch(0.758596 0.016 303)",
    },
    dark: {
      app: "oklch(0.225975 0.031062 293.741)",
      panel: "oklch(0.225975 0.031062 293.741)",
      sunken: "oklch(0.19 0.028 293.741)",
      popover: "oklch(0.295 0.028 297)",
      hover: "oklch(0.295 0.048 294)",
      select: "oklch(0.32 0.06 294)",
      line: "oklch(0.355 0.048 296)",
      "input-line": "oklch(0.415 0.056 296)",
      fg: "oklch(0.990339 0.008411 325.64)",
      muted: "oklch(0.76 0.024 302)",
      faint: "oklch(0.74 0.018 304)",
      bubble: "oklch(0.31 0.054 294)",
      code: "oklch(0.19 0.028 295)",
      primary: "oklch(0.671712 0.169136 293.929)",
      "primary-fg": "oklch(0.222003 0.03479 328.979)",
      "primary-soft": "oklch(0.335 0.068 294)",
      "primary-ink": "oklch(0.785032 0.108439 296.344)",
      sidebar: "oklch(0.19 0.028 294)",
      "sidebar-fg": "oklch(0.990339 0.008411 325.64)",
      "sidebar-muted": "oklch(0.72 0.022 302.949)",
      "sidebar-hover": "oklch(0.27 0.046 294)",
      "sidebar-active": "oklch(0.32 0.06 294)",
      "sidebar-border": "oklch(0.33 0.038 296)",
      danger: "oklch(0.702184 0.189226 22.228)",
      "danger-bg": "oklch(0.52 0.19 23.473)",
      "danger-fg": "#ffffff",
      "danger-soft": "oklch(0.291658 0.054707 352.238)",
      warn: "oklch(0.829017 0.171221 81.038)",
      "warn-soft": "oklch(0.318952 0.033845 51.646)",
      ok: "#34d399",
      "ok-soft": "oklch(0.295 0.042 158)",
      human: "oklch(0.76 0.024 302)",
      "human-soft": "oklch(0.295 0.048 294)",
      scrollbar: "oklch(0.41 0.03 298)",
      "scrollbar-hover": "oklch(0.52 0.035 298)",
    },
  },
  {
    id: "classic",
    name: "经典",
    light: {
      app: "#f7f7f9",
      panel: "#ffffff",
      sunken: "#f4f4f7",
      popover: "#ffffff",
      hover: "#eeeef3",
      select: "#eeeffc",
      line: "#e3e3ea",
      "input-line": "#d6d6e0",
      fg: "#20212a",
      muted: "#585b6b",
      faint: "#5f6277",
      bubble: "#f3f3f7",
      code: "#f4f4f7",
      primary: "#515bc0",
      "primary-fg": "#ffffff",
      "primary-soft": "#eeeffc",
      "primary-ink": "#4852b5",
      sidebar: "#f4f4f7",
      "sidebar-fg": "#20212a",
      "sidebar-muted": "#585b6b",
      "sidebar-hover": "#eeeef3",
      "sidebar-active": "#eeeffc",
      "sidebar-border": "#e3e3ea",
      danger: "#b92735",
      "danger-bg": "#b92735",
      "danger-fg": "#ffffff",
      "danger-soft": "#fef1f2",
      warn: "#8a5910",
      "warn-soft": "#fcf5e7",
      ok: "#1c7046",
      "ok-soft": "#e7f5ed",
      human: "#585b6b",
      "human-soft": "#eeeef3",
      scrollbar: "#d5d5df",
      "scrollbar-hover": "#b8b8c8",
    },
    dark: {
      app: "#16171c",
      panel: "#1c1d24",
      sunken: "#17181e",
      popover: "#22242d",
      hover: "#282a34",
      select: "#2a304e",
      line: "#353642",
      "input-line": "#414352",
      fg: "#eeeef5",
      muted: "#b8bad0",
      faint: "#adb0c8",
      bubble: "#292a35",
      code: "#17181e",
      primary: "#a3aeff",
      "primary-fg": "#171a2d",
      "primary-soft": "#2a304e",
      "primary-ink": "#b3bdff",
      sidebar: "#17181e",
      "sidebar-fg": "#eeeef5",
      "sidebar-muted": "#afb1c1",
      "sidebar-hover": "#282a34",
      "sidebar-active": "#2a304e",
      "sidebar-border": "#353642",
      danger: "#ff9199",
      "danger-bg": "#b92735",
      "danger-fg": "#ffffff",
      "danger-soft": "#42242d",
      warn: "#f5c16f",
      "warn-soft": "#392b1f",
      ok: "#77cd9d",
      "ok-soft": "#1f372c",
      human: "#b8bad0",
      "human-soft": "#282a34",
      scrollbar: "#353642",
      "scrollbar-hover": "#4b4d5f",
    },
  },
];

export const DEFAULT_PALETTE = "t3-code";

// ---------------------------------------------------------------- 颜色换算

function parseColor(c: string): RGB {
  const m = c.match(/^oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\)$/);
  if (m) return oklch(+m[1], +m[2], +m[3]);
  const h = c.replace("#", "");
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)) as RGB;
}

function oklch(L: number, C: number, H: number): RGB {
  const a = C * Math.cos((H * Math.PI) / 180);
  const b = C * Math.sin((H * Math.PI) / 180);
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

export const toHex = (c: RGB) => "#" + c.map((v) => v.toString(16).padStart(2, "0")).join("");

const tokenCache = new Map<string, Record<keyof RoleSpec, RGB>>();

/** 将配色角色表解析为 sRGB 三元组（结果缓存，与 index.css 变量名一一对应） */
export function resolveTokens(p: Palette, dark: boolean): Record<keyof RoleSpec, RGB> {
  const key = `${p.id}:${dark ? "d" : "l"}`;
  const hit = tokenCache.get(key);
  if (hit) return hit;
  const spec = dark ? p.dark : p.light;
  const out = {} as Record<keyof RoleSpec, RGB>;
  for (const [k, val] of Object.entries(spec) as [keyof RoleSpec, string][]) {
    out[k] = parseColor(val);
  }
  tokenCache.set(key, out);
  return out;
}

// ---------------------------------------------------------------- 状态与应用

/** `-webkit-font-smoothing` 仅在桌面端 macOS 生效（排除 iPhone / iPad） */
export const isMacOS = () =>
  typeof navigator !== "undefined" &&
  /Mac/i.test(navigator.platform || navigator.userAgent || "") &&
  !/iPhone|iPad|iPod/i.test(navigator.userAgent || "") &&
  !(navigator.maxTouchPoints > 1);

// 高分屏（≥1.5x）默认开启灰阶抗锯齿（与 T3 Code macOS 观感一致），低分屏默认关闭以避免细笔画发虚
const defaultFontSmoothing = () => typeof window !== "undefined" && (window.devicePixelRatio || 1) >= 1.5;

type State = { appearance: Appearance; palette: string; fontSmoothing: boolean };
const subs = new Set<() => void>();
let state: State = { appearance: "system", palette: DEFAULT_PALETTE, fontSmoothing: true };
let manualSmoothing = false;
const mq = typeof matchMedia !== "undefined" ? matchMedia("(prefers-color-scheme: dark)") : null;
let dprMq: MediaQueryList | null = null;
let applied: string[] = [];

export const findPalette = (id: string) => PALETTES.find((p) => p.id === id) ?? PALETTES[0];

function watchDpr() {
  if (!isMacOS() || typeof matchMedia === "undefined" || typeof window === "undefined") return;
  const cur = window.devicePixelRatio || 1;
  const nextMq = matchMedia(`(resolution: ${cur}dppx)`);
  const onChange = () => {
    nextMq.removeEventListener("change", onChange);
    watchDpr();
    if (!manualSmoothing) {
      const next = defaultFontSmoothing();
      if (next !== state.fontSmoothing) update({ fontSmoothing: next });
    }
  };
  dprMq?.removeEventListener("change", onChange);
  dprMq = nextMq;
  dprMq.addEventListener("change", onChange, { once: true });
}

function apply() {
  const root = document.documentElement;
  const dark = state.appearance === "dark" || (state.appearance === "system" && !!mq?.matches);
  root.classList.toggle("dark", dark);
  const p = findPalette(state.palette);
  root.dataset.palette = p.id;
  applied.forEach((k) => root.style.removeProperty(k));
  applied = [];
  const tokens = resolveTokens(p, dark);
  for (const [k, v] of Object.entries(tokens) as [keyof RoleSpec, RGB][]) {
    root.style.setProperty(`--${k}`, v.join(" "));
    applied.push(`--${k}`);
  }
  const activeShadow =
    !dark && p.lightActiveRing
      ? "0 1px 2px rgb(0 0 0 / 0.05), 0 0 0 1px rgb(var(--sidebar-border) / 0.85)"
      : "none";
  root.style.setProperty("--sidebar-active-shadow", activeShadow);
  applied.push("--sidebar-active-shadow");

  if (isMacOS() && state.fontSmoothing) {
    root.style.setProperty("-webkit-font-smoothing", "antialiased");
    root.style.setProperty("-moz-osx-font-smoothing", "grayscale");
  } else {
    root.style.removeProperty("-webkit-font-smoothing");
    root.style.removeProperty("-moz-osx-font-smoothing");
  }
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", toHex(tokens.sidebar));
  // 桌面端：同步窗口外壳（Windows 右上角按钮图标色、窗口底色、原生深浅）；浏览器端无此能力，直接跳过
  platform().setWindowTheme?.(windowThemeOf(state.appearance, dark, tokens));
}

/**
 * 窗口外壳主题：底色取侧栏画布（无边框窗口的最底层），右上角按钮图标取正文色。
 * 正文色在所有配色的主画布 / 侧栏 / 工作区上均满足 ≥ 7:1 对比度（tests/test_web_theme.py 与单测守卫）。
 */
export function windowThemeOf(appearance: Appearance, dark: boolean, tokens: Record<keyof RoleSpec, RGB>): WindowTheme {
  return { appearance, dark, background: toHex(tokens.sidebar), symbol: toHex(tokens.fg) };
}

function update(next: Partial<State>) {
  state = { ...state, ...next };
  apply();
  subs.forEach((f) => f());
}

/** 平台注入后调用：读取保存的外观、配色与字体平滑并应用 */
export function initTheme() {
  const s = platform().storage;
  const savedSmooth = s.get("font-smoothing");
  manualSmoothing = savedSmooth !== null;
  state = {
    appearance: (s.get("theme") as Appearance) || "system",
    palette: s.get("theme-palette") || DEFAULT_PALETTE,
    fontSmoothing: savedSmooth === null ? defaultFontSmoothing() : savedSmooth === "1",
  };
  apply();
  mq?.addEventListener("change", apply);
  watchDpr();
}

export function setAppearance(a: Appearance) {
  platform().storage.set("theme", a);
  update({ appearance: a });
}

export function setPalette(id: string) {
  platform().storage.set("theme-palette", id);
  update({ palette: id });
}

export function setFontSmoothing(on: boolean) {
  manualSmoothing = true;
  platform().storage.set("font-smoothing", on ? "1" : "0");
  update({ fontSmoothing: on });
}

/** 兼容旧名 */
export const setTheme = setAppearance;

const useState_ = () => useSyncExternalStore((f) => (subs.add(f), () => void subs.delete(f)), () => state);
export const useThemeState = useState_;
export const useTheme = () => useState_().appearance;
