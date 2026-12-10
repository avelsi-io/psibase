import path from "path";
import { defineConfig } from "vite";

import {
    createPsibaseConfig,
    createSharedViteConfig,
    getSharedUIPlugins,
    verifyViteCache,
} from "../../../vite.shared";

const appDirectory = path.resolve(__dirname);
verifyViteCache(appDirectory);

// https://vitejs.dev/config/
export default defineConfig((config) => ({
    plugins: [
        createSharedViteConfig(),
        createPsibaseConfig(config, { appDirectory }),
        ...getSharedUIPlugins(),
        {
            // Content-hash Supervisor's JS/CSS/WASM assets so stale-while-revalidate
            // can never mix an updated entry script with an older jco core WASM.
            name: "supervisor-hashed-assets",
            config: () => ({
                build: {
                    rollupOptions: {
                        output: {
                            entryFileNames: "assets/[name]-[hash].js",
                            chunkFileNames: "assets/[name]-[hash].js",
                            assetFileNames: (assetInfo) => {
                                if (assetInfo.name === "prompt.html") {
                                    return "prompt.html";
                                }
                                return "assets/[name]-[hash][extname]";
                            },
                        },
                    },
                },
            }),
        },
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
