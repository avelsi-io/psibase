import { createBrowserRouter } from "react-router-dom";

import { Layout } from "@/components/layout";
import { AboutPage } from "@/pages/about";
import { HomePage } from "@/pages/home";
import { PostPage } from "@/pages/post";
import { ThreadPage } from "@/pages/thread";
import { ThreadsPage } from "@/pages/threads";

export const router = createBrowserRouter([
    {
        path: "/",
        element: <Layout />,
        children: [
            { index: true, element: <HomePage /> },
            { path: "threads", element: <ThreadsPage /> },
            { path: "t/:thread", element: <ThreadPage /> },
            { path: "p/:id", element: <PostPage /> },
            { path: "about", element: <AboutPage /> },
        ],
    },
]);
