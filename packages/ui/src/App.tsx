import { createBrowserRouter, RouterProvider } from "react-router";
import { adoptHashRoute } from "./lib/hash-route";
import { appRoutes } from "./routes";

// The popup and quick-query windows open at `index.html#/<route>`; route them by pathname.
adoptHashRoute();

const router = createBrowserRouter(appRoutes);

export function App() {
  return <RouterProvider router={router} />;
}
