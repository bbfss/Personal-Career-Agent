import type { Config } from "tailwindcss";

const v = (name: string) => `rgb(var(--${name}) / <alpha-value>)`;

export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  darkMode: ["class"],
  theme: {
    extend: {
      fontFamily: {
        sans: ["var(--font-sans)"],
        mono: ["var(--font-mono)"],
      },
      colors: {
        app: v("app"),
        panel: v("panel"),
        sunken: v("sunken"),
        popover: v("popover"),
        hover: v("hover"),
        line: v("line"),
        "input-line": v("input-line"),
        fg: v("fg"),
        muted: v("muted"),
        faint: v("faint"),
        code: v("code"),
        primary: { DEFAULT: v("primary"), soft: v("primary-soft"), fg: v("primary-fg"), ink: v("primary-ink") },
        sidebar: {
          DEFAULT: v("sidebar"),
          fg: v("sidebar-fg"),
          muted: v("sidebar-muted"),
          hover: v("sidebar-hover"),
          active: v("sidebar-active"),
          border: v("sidebar-border"),
        },
        human: { DEFAULT: v("human"), soft: v("human-soft") },
        danger: { DEFAULT: v("danger"), bg: v("danger-bg"), fg: v("danger-fg"), soft: v("danger-soft") },
        warn: { DEFAULT: v("warn"), soft: v("warn-soft") },
        ok: { DEFAULT: v("ok"), soft: v("ok-soft") },
        bubble: v("bubble"),
        select: v("select"),
      },
      textColor: {
        // 文字/链接/角标走 T3 Code updateForeground（primary-ink），保证深浅色与 T3 Chat 等主题下对比度充足
        primary: { DEFAULT: v("primary-ink"), fg: v("primary-fg"), soft: v("primary-soft") },
      },
      fontSize: { "2xs": ["12px", "16px"] },
      boxShadow: {
        pop: "0 24px 64px -24px rgb(0 0 0 / 0.35), 0 2px 6px rgb(0 0 0 / 0.05)",
      },
    },
  },
  plugins: [],
} satisfies Config;
