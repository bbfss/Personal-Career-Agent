import type { Config } from "tailwindcss";

const v = (name: string) => `rgb(var(--${name}) / <alpha-value>)`;

export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  darkMode: ["class"],
  theme: {
    extend: {
      colors: {
        app: v("app"),
        panel: v("panel"),
        sunken: v("sunken"),
        hover: v("hover"),
        line: v("line"),
        fg: v("fg"),
        muted: v("muted"),
        faint: v("faint"),
        primary: { DEFAULT: v("primary"), soft: v("primary-soft"), fg: v("primary-fg") },
        human: { DEFAULT: v("human"), soft: v("human-soft") },
        danger: { DEFAULT: v("danger"), soft: v("danger-soft") },
        warn: { DEFAULT: v("warn"), soft: v("warn-soft") },
        ok: { DEFAULT: v("ok"), soft: v("ok-soft") },
        bubble: v("bubble"),
        select: v("select"),
      },
      fontSize: { "2xs": ["12px", "16px"] },
      boxShadow: {
        pop: "0 24px 64px -24px rgb(0 0 0 / 0.35), 0 2px 6px rgb(0 0 0 / 0.05)",
      },
    },
  },
  plugins: [],
} satisfies Config;
