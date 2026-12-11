import { Navigate, createBrowserRouter } from "react-router-dom";

import { Layout } from "./layout";
import { Admin } from "./pages/admin";
import { BatchPage } from "./pages/batch";
import { Bridge } from "./pages/bridge";
import { Explorer } from "./pages/explorer";
import { Settings } from "./pages/settings";

// The query service owns `/explorer/…`, `/snapshot` and the other JSON paths on this origin, so
// the app's own pages live elsewhere.
export const router = createBrowserRouter([
    {
        path: "/",
        element: <Layout />,
        children: [
            { path: "", element: <Bridge /> },
            { path: "explore", element: <Navigate to="/explore/batches" replace /> },
            { path: "explore/batch/:id", element: <BatchPage /> },
            { path: "explore/:view", element: <Explorer /> },
            { path: "admin", element: <Admin /> },
            { path: "settings", element: <Settings /> },
            { path: "*", element: <Navigate to="/" replace /> },
        ],
    },
]);
