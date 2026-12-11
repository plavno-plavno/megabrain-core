// Protected template file: restored before every build by @megabrain/page-sandbox.
import path from "node:path";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { viteSingleFile } from "vite-plugin-singlefile";

/**
 * Rollup guard rejecting imports that attempt to escape the sandboxed `src/` directory,
 * load external URLs, or abuse `?raw`/`?url`/`import.meta.glob` to read container files.
 */
function sandboxImportGuard(): Plugin {
  let rootDir = process.cwd();
  let srcRoot = path.resolve(rootDir, "src");
  let nodeModulesRoot = path.resolve(rootDir, "node_modules");
  const isInside = (target: string, base: string): boolean => {
    const rel = path.relative(base, target);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  };

  return {
    name: "sandbox-import-guard",
    enforce: "pre",
    configResolved(config) {
      rootDir = config.root;
      srcRoot = path.resolve(rootDir, "src");
      nodeModulesRoot = path.resolve(rootDir, "node_modules");
    },
    resolveId(source, importer) {
      if (!source || source.startsWith("\0")) return null;
      if (/^(https?:|wss?:|ftp:|file:)/i.test(source)) {
        throw new Error(`[sandbox-import-guard] external URL import blocked: ${source}`);
      }
      const cleanSource = source.split(/[?#]/)[0] ?? source;
      const hasAssetQuery = /[?&](raw|url|worker|sharedworker|inline)\b/i.test(source);

      if (cleanSource.startsWith("node:")) {
        throw new Error(`[sandbox-import-guard] Node built-in import blocked in browser bundle: ${source}`);
      }

      // Allow the protected HTML entry & virtual roots from Vite.
      if (!importer || importer.endsWith("index.html")) return null;

      // Relative or absolute filesystem paths must stay inside src/ (or node_modules for package internals).
      if (cleanSource.startsWith(".") || cleanSource.startsWith("/") || cleanSource.startsWith("@fs")) {
        if (cleanSource.startsWith("/@fs") || cleanSource.startsWith("@fs")) {
          throw new Error(`[sandbox-import-guard] @fs import blocked: ${source}`);
        }
        const importerClean = importer.split(/[?#]/)[0] ?? importer;
        const fromNodeModules = isInside(importerClean, nodeModulesRoot) || importerClean.includes(`${path.sep}node_modules${path.sep}`);
        if (fromNodeModules) return null;

        const resolved = cleanSource.startsWith("/")
          ? path.resolve(rootDir, "." + cleanSource)
          : path.resolve(path.dirname(importerClean), cleanSource);
        if (hasAssetQuery && !isInside(resolved, srcRoot)) {
          throw new Error(`[sandbox-import-guard] asset query outside src/ blocked: ${source}`);
        }
        if (!isInside(resolved, srcRoot) && !isInside(resolved, nodeModulesRoot)) {
          throw new Error(`[sandbox-import-guard] import outside src/ blocked: ${source}`);
        }
      } else if (hasAssetQuery) {
        const importerClean = importer.split(/[?#]/)[0] ?? importer;
        if (isInside(importerClean, srcRoot) && !isInside(importerClean, path.join(srcRoot, "kit"))) {
          throw new Error(`[sandbox-import-guard] external asset query blocked: ${source}`);
        }
      }
      return null;
    },
    transform(code, id) {
      const cleanId = id.split(/[?#]/)[0] ?? id;
      if (!isInside(cleanId, srcRoot)) return null;
      if (/\bimport\.meta\.glob\s*\(/.test(code)) {
        const globArgs = code.match(/\bimport\.meta\.glob\s*\(([^)]*)\)/g) ?? [];
        for (const call of globArgs) {
          if (call.includes("..") || /['"]\/(?!src\/)/.test(call)) {
            throw new Error(`[sandbox-import-guard] import.meta.glob outside src/ blocked in ${path.relative(rootDir, cleanId)}`);
          }
        }
      }
      return null;
    },
  };
}

export default defineConfig(({ command }) => {
  return {
    plugins: [
      sandboxImportGuard(),
      react(),
      tailwindcss(),
      viteSingleFile({ removeViteModuleLoader: false }),
    ],
    base: "./",
    cacheDir: process.env.SANDBOX_VITE_CACHE ?? "/tmp/vite-cache",
    logLevel: "warn",
    build: {
      outDir: process.env.SANDBOX_OUT_DIR ?? "dist",
      emptyOutDir: true,
      assetsInlineLimit: 100_000_000,
      cssCodeSplit: false,
      sourcemap: false,
      reportCompressedSize: false,
      minify: command === "build" ? "esbuild" : false,
    },
  };
});
