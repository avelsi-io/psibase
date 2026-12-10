import path from "path";
import { type Plugin, defineConfig } from "vite";

import {
    createPsibaseConfig,
    createSharedViteConfig,
    getSharedUIPlugins,
    verifyViteCache,
} from "../../../vite.shared";

const appDirectory = path.resolve(__dirname);
verifyViteCache(appDirectory);

// No plugin can load until the component parser and the bindgen wasm are here,
// but the browser only finds out about them from scripts it has to download
// first. Naming them in the page starts all of it together.
const preloadWasm = (): Plugin => ({
    name: "supervisor-preload-wasm",
    transformIndexHtml: {
        order: "post",
        handler(_html, ctx) {
            if (!ctx.bundle || !ctx.path.endsWith("index.html")) return;
            const hrefs = [
                "/common/component_parser.wasm",
                ...Object.keys(ctx.bundle)
                    .filter((file) => /\.core\d*\.wasm$/.test(file))
                    .map((file) => `/${file}`),
            ];
            return hrefs.map((href) => ({
                tag: "link",
                attrs: {
                    rel: "preload",
                    as: "fetch",
                    type: "application/wasm",
                    crossorigin: true,
                    href,
                },
                injectTo: "head" as const,
            }));
        },
    },
});

// https://vitejs.dev/config/
export default defineConfig((config) => ({
    plugins: [
        createSharedViteConfig(),
        createPsibaseConfig(config, { appDirectory }),
        ...getSharedUIPlugins(),
        preloadWasm(),
    ],
    build: {
        target: "esnext",
        minify: true,
        sourcemap: false,
        rollupOptions: {
            external: ["hash.js", "elliptic"],
            input: {
                main: path.resolve(appDirectory, "index.html"),
                prompt: path.resolve(appDirectory, "prompt.html"),
            },
            output: {
                entryFileNames: "assets/[name].js",
                chunkFileNames: "assets/[name].js",
                assetFileNames: (assetInfo) => {
                    if (assetInfo.name === "prompt.html") {
                        return "prompt.html";
                    }
                    return "assets/[name].[ext]";
                },
            },
        },
    },
}));
