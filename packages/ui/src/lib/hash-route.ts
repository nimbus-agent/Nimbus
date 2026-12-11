/**
 * The shell opens its extra windows at `index.html#/<route>` (`hitl_popup.rs`, `quick_query.rs`),
 * but the app routes on the pathname (`createBrowserRouter`), which ignores the fragment: those
 * windows matched no route. Before the router is created, move a `#/<route>` fragment into the
 * pathname. Returns the path it moved to, or null when there was nothing to move.
 */
export function adoptHashRoute(
  loc: Pick<Location, "hash" | "search"> = window.location,
  replace: (url: string) => void = (url) => window.history.replaceState(null, "", url),
): string | null {
  if (!loc.hash.startsWith("#/")) return null;
  const path = loc.hash.slice(1);
  replace(`${path}${loc.search}`);
  return path;
}
