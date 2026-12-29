/**
 * What an Ollama server holds in memory, and moving a model in or out.
 *
 * Ollama has no call of its own for the second part. A request to `/api/generate` without a prompt
 * only loads the model, and the same request with `keep_alive: 0` only unloads it
 * (https://docs.ollama.com/api/generate).
 */

import { errorText } from "../util/error-text.ts";
import { recordOrEmpty } from "../util/json-object.ts";
import { asJsonArray } from "./provider-error.ts";

/** Ends the wait for a server that says nothing. Ollama gives up a load that stands still by itself. */
const LOAD_LIMIT_MS = 300_000;
const UNLOAD_LIMIT_MS = 15_000;
const LIST_LIMIT_MS = 3_000;
/** How long an unload may take to show in Ollama's list before the model counts as still in use. */
const GONE_WITHIN_MS = 8_000;
const GONE_POLL_MS = 200;
const MAX_REASON_CHARS = 300;

/** The names of the models in memory now, as Ollama lists them. */
export async function ollamaModelsInMemory(baseUrl: string): Promise<string[]> {
  const resp = await fetch(`${baseUrl}/api/ps`, { signal: AbortSignal.timeout(LIST_LIMIT_MS) });
  if (!resp.ok) throw new Error(`Ollama ps HTTP ${resp.status}`);
  return asJsonArray(recordOrEmpty(await resp.json())["models"])
    .map((model) => recordOrEmpty(model)["name"])
    .filter((name): name is string => typeof name === "string");
}

/**
 * Loads a model, with the prompt window Nimbus's questions use: asked for another window, Ollama
 * loads the model a second time. Returns when the model is ready.
 */
export function loadOllamaModel(
  baseUrl: string,
  modelName: string,
  contextTokens: number,
): Promise<void> {
  const body = { model: modelName, options: { num_ctx: contextTokens } };
  return postWithoutPrompt(baseUrl, body, LOAD_LIMIT_MS, `load ${modelName}`);
}

/**
 * Unloads a model, and returns once Ollama no longer lists it as in memory. Ollama takes the request
 * while it writes an answer with the model too, and then keeps the model until that answer is done:
 * that is an error here, so nobody is told the memory is free while it is not.
 */
export async function unloadOllamaModel(
  baseUrl: string,
  modelName: string,
  goneWithinMs: number = GONE_WITHIN_MS,
): Promise<void> {
  const body = { model: modelName, keep_alive: 0 };
  await postWithoutPrompt(baseUrl, body, UNLOAD_LIMIT_MS, `unload ${modelName}`);
  if (await staysInMemory(baseUrl, modelName, goneWithinMs)) {
    throw new Error(
      `${modelName} is still in memory: Ollama is using it, and unloads it when the answer it is writing is done.`,
    );
  }
}

async function staysInMemory(baseUrl: string, modelName: string, ms: number): Promise<boolean> {
  const wanted = withTag(modelName);
  const deadline = performance.now() + ms;
  for (;;) {
    let inMemory: string[];
    try {
      inMemory = await ollamaModelsInMemory(baseUrl);
    } catch {
      // Without the list (an old Ollama has none), its answer to the request is all there is.
      return false;
    }
    if (!inMemory.some((name) => withTag(name) === wanted)) return false;
    if (performance.now() >= deadline) return true;
    await Bun.sleep(GONE_POLL_MS);
  }
}

/** Ollama reads a name without a tag as that model's `latest`. */
function withTag(name: string): string {
  const lower = name.toLowerCase();
  return lower.slice(lower.lastIndexOf("/") + 1).includes(":") ? lower : `${lower}:latest`;
}

async function postWithoutPrompt(
  baseUrl: string,
  body: Readonly<Record<string, unknown>>,
  limitMs: number,
  what: string,
): Promise<void> {
  let resp: Response;
  try {
    resp = await fetch(`${baseUrl}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, stream: false }),
      signal: AbortSignal.timeout(limitMs),
    });
  } catch (e) {
    // Without the caught error as the cause: it carries the address, which can hold a password.
    throw new Error(`Ollama did not ${what}: ${errorText(e)}`);
  }
  if (!resp.ok) throw new Error(`Ollama did not ${what}: ${await reasonOf(resp)}`);
}

/** Ollama's own reason, for example that the model needs more memory than there is. */
async function reasonOf(resp: Response): Promise<string> {
  const reason = recordOrEmpty(await resp.json().catch(() => undefined))["error"];
  return typeof reason === "string" && reason !== ""
    ? reason.slice(0, MAX_REASON_CHARS)
    : `HTTP ${resp.status}`;
}
