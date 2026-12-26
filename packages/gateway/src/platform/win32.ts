import { assemblePlatformServices } from "./assemble.ts";
import type { PlatformPaths } from "./paths.ts";
import type { PlatformServices } from "./types.ts";

export async function create(paths: PlatformPaths): Promise<PlatformServices> {
  return assemblePlatformServices(paths);
}
