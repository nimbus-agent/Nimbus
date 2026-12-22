import type { AvailableUpdateCli } from "../extension.ts";

export function captureStreams(): { stdout: string[]; stderr: string[] } {
  return { stdout: [], stderr: [] };
}

export function sampleUpdate(): AvailableUpdateCli {
  return {
    id: "com.x.a",
    displayName: "X",
    fromVersion: "1.0.0",
    toVersion: "1.1.0",
    channel: "stable",
    publisherStatus: "verified",
    verificationStatus: "verified",
    sourceRegistry: "main",
  };
}
