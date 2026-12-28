// Test support: a connector's own source in the installed `@nimbus-dev/connectors` package, as one text. A
// connector may keep its tools in `src/tools.ts`, in modules beside it or in a folder; which one is its own business.
import {
  installedConnectorsPackageRoot,
  readConnectorPackageSources,
} from "./connector-write-registrations.ts";

const SOURCES = readConnectorPackageSources(installedConnectorsPackageRoot());

/** Every `.ts` file under `connectors/<connector>/src`, comments included, one after the other. */
export function installedConnectorSource(connector: string): string {
  const files = SOURCES.filter((s) => s.rel.startsWith(`connectors/${connector}/src/`));
  if (files.length === 0) throw new Error(`${connector}: no source in the installed package`);
  return files.map((s) => s.text).join("\n");
}
