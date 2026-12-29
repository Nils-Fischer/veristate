import { existsSync } from "node:fs";
import { defineConfig } from "vite-plus";

const localConfig = new URL("./vite.config.local.ts", import.meta.url);

const local = existsSync(localConfig)
  ? (await import(localConfig.href)).default
  : { ignorePatterns: [], jsPlugins: [], rules: {} };

export default defineConfig({
  pack: {
    entry: ["src/index.ts", "src/react.ts", "src/cli.ts"],
    deps: {
      // tsdown <0.23 compatibility: resolve external dependency subpaths.
      // Remove to preserve subpath imports as written (the new default).
      // https://tsdown.dev/options/dependencies#deps-resolvedepsubpath
      resolveDepSubpath: true,
    },
    dts: {
      generator: "tsgo",
    },
    exports: true,
  },
  lint: {
    options: {
      typeAware: true,
      typeCheck: true,
    },
    ignorePatterns: [...local.ignorePatterns],
    jsPlugins: local.jsPlugins,
    rules: local.rules,
  },
  fmt: {
    ignorePatterns: [...local.ignorePatterns],
  },
});
