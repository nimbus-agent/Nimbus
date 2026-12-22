/** The one chunk a y/N prompt reads from stdin; empty, so "no", when stdin is not a terminal. */
export async function readStdinLine(): Promise<string> {
  return new Promise((resolve) => {
    if (process.stdin.isTTY !== true) {
      resolve("");
      return;
    }
    const chunk = process.stdin.read();
    if (chunk === null) {
      process.stdin.once("data", (data) => {
        resolve((data as Buffer).toString("utf8"));
      });
    } else {
      resolve(chunk.toString("utf8"));
    }
  });
}
