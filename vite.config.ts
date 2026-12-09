import { defineConfig } from "vite-plus";

const ignore = ["refs/**", ".lab/**", "**/dist/**", "**/build/**", "pnpm-lock.yaml"];

export default defineConfig({
  defaultPackage: "./apps/web",
  resolve: {
    conditions: ["source"],
  },
  fmt: {
    printWidth: 100,
    ignorePatterns: [...ignore, "THIRD_PARTY_NOTICES.md", "docs/**"],
  },
  lint: {
    categories: {
      correctness: "error",
    },
    ignorePatterns: ignore,
    overrides: [
      {
        files: ["packages/**/*.{ts,tsx}", "apps/**/*.{ts,tsx}", "scripts/**/*.{ts,tsx}"],
        rules: {
          "no-restricted-globals": [
            "error",
            {
              name: "Bun",
              message: "rip4 runs on Node.js via Vite+; use node: APIs instead of Bun globals.",
            },
          ],
          "no-restricted-imports": [
            "error",
            {
              patterns: [
                {
                  group: ["bun:*"],
                  message: "Bun built-ins are not allowed; use node: APIs.",
                },
                {
                  group: ["node:ffi"],
                  message:
                    "node:ffi is restricted to p4-native/ffi-transport.ts and testkit/pty.ts.",
                },
              ],
            },
          ],
        },
      },
      {
        files: ["packages/p4-native/src/ffi-transport.ts", "packages/testkit/src/pty.ts"],
        rules: {
          "no-restricted-imports": [
            "error",
            {
              patterns: [
                {
                  group: ["bun:*"],
                  message: "Bun built-ins are not allowed; use node: APIs.",
                },
              ],
            },
          ],
        },
      },
      {
        files: ["apps/web/src/client/**/*.{ts,tsx}"],
        rules: {
          "no-restricted-imports": [
            "error",
            {
              patterns: [
                {
                  group: ["node:*", "bun:*", "@rip4/*", "../server/*"],
                  message:
                    "Browser client code cannot import Node built-ins, workspace packages, or server modules.",
                },
              ],
            },
          ],
        },
      },
      {
        files: ["apps/tui/src/**/*.{ts,tsx}"],
        rules: {
          "no-restricted-imports": [
            "error",
            {
              paths: [
                { name: "@rip4/p4", message: "TUI views must go through @rip4/core." },
                { name: "@rip4/review", message: "TUI views must go through @rip4/core." },
                { name: "@rip4/swarm", message: "TUI views must go through @rip4/core." },
                { name: "@rip4/ai", message: "TUI views must go through @rip4/core." },
                { name: "@rip4/p4-native", message: "Only main.ts may import @rip4/p4-native." },
              ],
            },
          ],
        },
      },
      {
        files: ["apps/tui/src/main.ts"],
        rules: {
          "no-restricted-imports": "off",
        },
      },
      {
        files: ["packages/p4/src/**/*.ts"],
        rules: {
          "no-restricted-imports": [
            "error",
            {
              paths: [
                "@rip4/review",
                "@rip4/core",
                "@rip4/p4-native",
                "@rip4/testkit",
                "@rip4/swarm",
                "@rip4/ai",
              ],
            },
          ],
        },
      },
      {
        files: ["packages/review/src/**/*.ts"],
        rules: {
          "no-restricted-imports": [
            "error",
            {
              paths: ["@rip4/core", "@rip4/p4-native", "@rip4/testkit", "@rip4/swarm", "@rip4/ai"],
            },
          ],
        },
      },
      {
        files: ["packages/ai/src/**/*.ts"],
        rules: {
          "no-restricted-imports": [
            "error",
            {
              paths: ["@rip4/p4", "@rip4/core", "@rip4/p4-native", "@rip4/testkit", "@rip4/swarm"],
            },
          ],
        },
      },
      {
        files: ["packages/core/src/**/*.ts"],
        rules: {
          "no-restricted-imports": [
            "error",
            {
              paths: ["@rip4/p4-native", "@rip4/testkit"],
            },
          ],
        },
      },
      {
        files: ["packages/swarm/src/**/*.ts"],
        rules: {
          "no-restricted-imports": [
            "error",
            {
              paths: [
                "@rip4/p4",
                "@rip4/review",
                "@rip4/core",
                "@rip4/p4-native",
                "@rip4/testkit",
                "@rip4/ai",
              ],
            },
          ],
        },
      },
      {
        files: ["packages/p4-native/src/**/*.ts"],
        rules: {
          "no-restricted-imports": [
            "error",
            {
              paths: ["@rip4/review", "@rip4/core", "@rip4/testkit", "@rip4/swarm", "@rip4/ai"],
            },
          ],
        },
      },
    ],
  },
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
    projects: [
      {
        extends: true,
        test: {
          name: "packages",
          include: ["packages/*/test/**/*.test.ts"],
          exclude: ["**/node_modules/**", "**/dist/**"],
        },
      },
      {
        extends: true,
        test: {
          name: "tui",
          include: ["apps/tui/test/**/*.test.ts"],
          exclude: ["**/node_modules/**", "**/dist/**"],
        },
      },
      {
        extends: true,
        oxc: {
          jsx: {
            runtime: "automatic",
            importSource: "react",
          },
        },
        test: {
          name: "web",
          include: ["apps/web/test/**/*.test.{ts,tsx}"],
          exclude: ["**/node_modules/**", "**/dist/**"],
        },
      },
    ],
  },
});
