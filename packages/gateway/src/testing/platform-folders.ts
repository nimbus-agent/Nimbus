/**
 * The folder and profile fields of a test's paths literal, with no separate profile: what clients
 * read sits in the data folder, and the marker in the config folder.
 */
export function testProfileFolders(configDir: string, dataDir: string) {
  return {
    runtimeDir: dataDir,
    baseConfigDir: configDir,
    profile: { name: "default", separate: false, source: "default" as const },
    configDir,
    dataDir,
  };
}
