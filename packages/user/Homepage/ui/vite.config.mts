import path from "path";
import { defineConfig } from "vite";
import svgr from "vite-plugin-svgr";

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
        createSharedViteConfig({
            manualChunks: {
                vendor: ["react", "react-dom", "react-router-dom"],
            },
        }),
        createPsibaseConfig(config, { appDirectory }),
        ...getSharedUIPlugins(),
        svgr(),
        {
            // Content-hash Homepage's JS/CSS assets under /assets/ so Sites serves
            // them with `Cache-Control: public, max-age=31536000, immutable`.
            name: "homepage-hashed-assets",
            config: () => ({
                build: {
                    rollupOptions: {
                        output: {
                            entryFileNames: "assets/[name]-[hash].js",
                            chunkFileNames: "assets/[name]-[hash].js",
                            assetFileNames: "assets/[name]-[hash][extname]",
                        },
                    },
                },
            }),
        },
    ],
    build: {
        minify: true,
        sourcemap: false,
    },
}));
