// The mocks have to be in place before the command module below is loaded.
import "../../../test/helpers/cli-mocks.ts";

const statusMod = await import("../status.ts");
export const { runStatus, runStatusImpl } = statusMod;
