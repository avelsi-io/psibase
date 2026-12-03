import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import ReactDOM from "react-dom/client";
import { RouterProvider } from "react-router-dom";

import { ModeProvider } from "@/hooks/use-mode";

import { ThemeProvider } from "@shared/components/theme-provider";
import { Toaster } from "@shared/shadcn/ui/sonner";

import { router } from "./router";

import "@shared/styles/globals.css";
import "./styles.css";

const queryClient = new QueryClient();

ReactDOM.createRoot(document.getElementById("root")!).render(
    <React.StrictMode>
        <QueryClientProvider client={queryClient}>
            <ThemeProvider defaultTheme="dark" storageKey="vite-ui-theme">
                <ModeProvider>
                    <RouterProvider router={router} />
                    {/* Bottom centre, clear of the bottom tab bar on phones and tablets. */}
                    <Toaster
                        position="bottom-center"
                        offset={{ bottom: 72 }}
                        mobileOffset={{ bottom: 72 }}
                    />
                </ModeProvider>
            </ThemeProvider>
        </QueryClientProvider>
    </React.StrictMode>,
);
