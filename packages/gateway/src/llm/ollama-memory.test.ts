import { afterEach, describe, expect, test } from "bun:test";
import { unloadOllamaModel } from "./ollama-memory.ts";
import { OllamaProvider } from "./ollama-provider.ts";

type Body = Record<string, unknown>;
type Answers = {
  /** What `/api/ps` lists, read at every request. */
  inMemory?: () => string[];
  /** The whole answer of `/api/ps`, for a server that has no such list. */
  ps?: () => Response;
  /** The answer of `/api/generate`; "done" when left out. */
  generate?: (body: Body) => Response | Promise<Response>;
};

let server: ReturnType<typeof Bun.serve> | undefined;
afterEach(async () => {
  await server?.stop(true);
  server = undefined;
});

/** A stand-in for the parts of Ollama's HTTP API that move models, and what it was asked. */
function fakeOllama(answers: Answers = {}): { url: string; asked: Body[] } {
  const asked: Body[] = [];
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      if (new URL(req.url).pathname === "/api/ps") {
        const models = (answers.inMemory?.() ?? []).map((name) => ({ name, model: name }));
        return answers.ps?.() ?? Response.json({ models });
      }
      const body = (await req.json()) as Body;
      asked.push(body);
      return (await answers.generate?.(body)) ?? Response.json({ response: "", done: true });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, asked };
}

describe("loading a model", () => {
  test("names the model, sends no prompt, and asks for the window a question asks for", async () => {
    const { url, asked } = fakeOllama();
    const provider = new OllamaProvider(url, "another:1b", 16_384);
    await provider.loadModel("qwen3:8b");
    expect(asked).toEqual([{ model: "qwen3:8b", options: { num_ctx: 16_384 }, stream: false }]);

    // With another window than a question's, Ollama would load the model a second time.
    await provider.generate({ task: "reasoning", prompt: "hello" });
    expect(asked[1]).toMatchObject({ options: { num_ctx: 16_384 } });
  });

  test("passes on Ollama's own reason when it refuses", async () => {
    const reason = "model requires more system memory (9.3 GiB) than is available (5.1 GiB)";
    const { url } = fakeOllama({
      generate: () => Response.json({ error: reason }, { status: 500 }),
    });
    await expect(new OllamaProvider(url).loadModel("qwen3:14b")).rejects.toThrow(
      `Ollama did not load qwen3:14b: ${reason}`,
    );
  });

  test("names the status when the refusal holds no reason, and cuts a very long one", async () => {
    let answer = () => new Response("<html>Bad Gateway</html>", { status: 502 });
    const { url } = fakeOllama({ generate: () => answer() });
    const load = () =>
      new OllamaProvider(url).loadModel("m").then(
        () => "loaded",
        (e: Error) => e.message,
      );
    expect(await load()).toBe("Ollama did not load m: HTTP 502");
    answer = () => Response.json({ error: "" }, { status: 400 });
    expect(await load()).toBe("Ollama did not load m: HTTP 400");
    answer = () => Response.json({ error: "x".repeat(5_000) }, { status: 500 });
    expect((await load()).length).toBeLessThan(400);
  });

  test("a server that is not there is an error without its address, which can hold a password", async () => {
    const { url } = fakeOllama();
    await server?.stop(true);
    const withPassword = url.replace("127.0.0.1", "owner:hunter2@127.0.0.1");
    const failure = await new OllamaProvider(withPassword).loadModel("m").then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toStartWith("Ollama did not load m: ");
    expect(Bun.inspect(failure)).not.toContain("hunter2");
  });
});

describe("unloading a model", () => {
  test("asks Ollama to keep it for no time, and returns once it is off the list", async () => {
    let looks = 0;
    const { url, asked } = fakeOllama({
      inMemory: () => (++looks < 3 ? ["other:1b", "qwen3:8b"] : ["other:1b"]),
    });
    await new OllamaProvider(url).unloadModel("qwen3:8b");
    expect(asked).toEqual([{ model: "qwen3:8b", keep_alive: 0, stream: false }]);
    expect(looks).toBe(3);
  });

  test("a model Ollama is still using is an error, never 'unloaded'", async () => {
    const { url } = fakeOllama({ inMemory: () => ["qwen3:8b"] });
    await expect(unloadOllamaModel(url, "qwen3:8b", 0)).rejects.toThrow(
      "qwen3:8b is still in memory",
    );
  });

  test("finds the model by the name Ollama lists it under", async () => {
    const cases: [asked: string, listed: string, same: boolean][] = [
      ["llama3.2", "llama3.2:latest", true],
      ["Llama3.2:Latest", "llama3.2:latest", true],
      ["registry.local:5000/team/m", "registry.local:5000/team/m:latest", true],
      ["llama3.2", "llama3.2:1b", false],
      ["llama3.2:1b", "llama3.2:latest", false],
    ];
    for (const [asked, listed, same] of cases) {
      const { url } = fakeOllama({ inMemory: () => [listed] });
      const outcome = await unloadOllamaModel(url, asked, 0).then(
        () => "gone",
        () => "still there",
      );
      expect([asked, listed, outcome]).toEqual([asked, listed, same ? "still there" : "gone"]);
      await server?.stop(true);
    }
  });

  test("without a list, Ollama's answer to the request counts", async () => {
    const { url, asked } = fakeOllama({ ps: () => new Response("404", { status: 404 }) });
    await new OllamaProvider(url).unloadModel("m");
    expect(asked).toHaveLength(1);
  });

  test("a refused unload is an error with the reason", async () => {
    const { url } = fakeOllama({
      generate: () => Response.json({ error: "model 'm' not found" }, { status: 404 }),
    });
    await expect(new OllamaProvider(url).unloadModel("m")).rejects.toThrow(
      "Ollama did not unload m: model 'm' not found",
    );
  });
});

describe("the models in memory", () => {
  test("are the names Ollama lists, and nothing it did not name", async () => {
    const ps = () => Response.json({ models: [{ name: "a:1b" }, { name: 7 }, null, {}] });
    expect(await new OllamaProvider(fakeOllama({ ps }).url).loadedModels()).toEqual(["a:1b"]);
  });

  test("are unknown, not none, when the list cannot be read", async () => {
    const ps = () => new Response("no", { status: 500 });
    await expect(new OllamaProvider(fakeOllama({ ps }).url).loadedModels()).rejects.toThrow(
      "Ollama ps HTTP 500",
    );
  });
});
