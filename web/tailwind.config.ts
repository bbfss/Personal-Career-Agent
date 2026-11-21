import type { Config } from "tailwindcss";

const v = (name: string) => `rgb(var(--${name}) / <alpha-value>)`;

export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  darkMode: ["class"],
  theme: {
    extend: {
      colors: {
        background: v("background"),
        foreground: v("foreground"),
        card: {
          DEFAULT: v("card"),
          foreground: v("card-foreground"),
        },
        popover: {
          DEFAULT: v("popover"),
          foreground: v("popover-foreground"),
        },
        sidebar: {
          DEFAULT: v("sidebar"),
          foreground: v("sidebar-foreground"),
          accent: v("sidebar-accent"),
          border: v("border"),
        },
        primary: {
          DEFAULT: v("primary"),
          hover: v("primary-hover"),
          text: v("primary-text"),
          soft: v("primary-soft"),
          foreground: v("primary-foreground"),
        },
        secondary: {
          DEFAULT: v("secondary"),
          foreground: v("secondary-foreground"),
        },
        muted: {
          DEFAULT: v("muted"),
          foreground: v("muted-foreground"),
        },
        faint: v("faint"),
        accent: {
          DEFAULT: v("accent"),
          foreground: v("accent-foreground"),
        },
        destructive: {
          DEFAULT: v("destructive"),
          text: v("destructive-text"),
          soft: v("destructive-soft"),
          foreground: v("destructive-foreground"),
        },
        success: {
          DEFAULT: v("success"),
          text: v("success-text"),
          soft: v("success-soft"),
        },
        warning: {
          DEFAULT: v("warning"),
          text: v("warning-text"),
          soft: v("warning-soft"),
        },
        bubble: {
          incoming: v("bubble-incoming"),
          outgoing: v("bubble-outgoing"),
          note: v("bubble-note"),
          "note-fg": v("bubble-note-fg"),
        },
        "composer-note": v("composer-note"),
        border: v("border"),
        input: v("input"),
        ring: v("ring"),
      },
      borderRadius: {
        xl: "calc(var(--radius) + 2px)",
        lg: "var(--radius)",
        md: "calc(var(--radius) - 2px)",
        sm: "calc(var(--radius) - 4px)",
      },
      fontSize: {
        "2xs": ["12px", "16px"],
      },
      boxShadow: {
        "2xs": "0 1px 2px rgb(0 0 0 / 0.04)",
        card: "0 1px 2px rgb(0 0 0 / 0.03)",
        pop: "0 10px 28px rgb(0 0 0 / 0.10), 0 2px 6px rgb(0 0 0 / 0.05)",
      },
      keyframes: {
        "accordion-down": {
          from: { height: "0" },
          to: { height: "var(--radix-accordion-content-height)" },
        },
        "accordion-up": {
          from: { height: "var(--radix-accordion-content-height)" },
          to: { height: "0" },
        },
        "fade-in": {
          from: { opacity: "0" },
          to: { opacity: "1" },
        },
        "zoom-in-95": {
          from: { opacity: "0", transform: "scale(0.96)" },
          to: { opacity: "1", transform: "scale(1)" },
        },
      },
      animation: {
        "accordion-down": "accordion-down 0.18s ease-out",
        "accordion-up": "accordion-up 0.16s ease-out",
        "fade-in": "fade-in 0.14s ease-out",
        "zoom-in": "zoom-in-95 0.14s ease-out",
      },
    },
  },
  plugins: [],
} satisfies Config;
