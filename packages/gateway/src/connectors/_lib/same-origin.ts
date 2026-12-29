/** Whether `url` is on exactly `origin` (scheme, host and port); a text that is no URL is not. */
export function isOnOrigin(url: string, origin: string): boolean {
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}
