import type { AssistantMessage, CredentialStore } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { isIP } from "node:net";
import { Agent, fetch as guardedFetch, type RequestInit } from "undici";
import { HostError } from "../errors.js";
import { providerApi } from "./protocol.js";
import type { ProviderModel } from "./store.js";
import { endpointHostname, isConfiguredHttpProviderOrigin, parseEndpoint, resolveEndpointAddresses } from "../security/endpoint.js";

function modelDispatcher(allowPrivateNetwork: boolean): Agent {
  return new Agent({
    connect: {
      lookup(hostname, options, callback) {
        resolveEndpointAddresses(hostname, { allowPrivateNetwork }).then(addresses => {
          const matching = addresses.filter(address => !options.family || address.family === options.family);
          const first = matching[0];
          if (!first) callback(new Error("no approved address for requested family"), "");
          else if (options.all) callback(null, matching);
          else callback(null, first.address, first.family);
        }, error => callback(error as NodeJS.ErrnoException, ""));
      }
    }
  });
}

const dispatcher = modelDispatcher(false);
const configuredHttpDispatcher = modelDispatcher(true);

/**
 * Per-provider guarded fetch injected directly into pi-ai request options
 * (supported by all 4 protocols: openai-completions, openai-responses,
 * anthropic-messages, and google-generative-ai via ModelRuntime), avoiding any
 * global mutation of `globalThis.fetch`.
 */
export function createGuardedModelFetch(
  origin: string,
  allowedHttpProviderOrigins: readonly string[] = []
): typeof globalThis.fetch {
  const endpoint = { origin, allowedHttpProviderOrigins };
  return async (input, init) => {
    const url = parseEndpoint(input instanceof Request ? input.url : String(input), endpoint);
    if (url.origin !== endpoint.origin) throw new HostError("INVALID_ARGUMENT", "model request changed endpoint");
    const hostname = endpointHostname(url);
    const allowPrivateNetwork = isConfiguredHttpProviderOrigin(url, endpoint.allowedHttpProviderOrigins);
    // Node skips lookup for literals; named destinations are checked by the
    // connector and only the returned addresses can be dialed.
    if (isIP(hostname)) await resolveEndpointAddresses(hostname, { allowPrivateNetwork });
    const request = new Request(input, init);
    const options: RequestInit = {
      method: request.method,
      headers: [...request.headers],
      ...(request.body ? { body: request.body, duplex: "half" } : {}),
      signal: request.signal,
      dispatcher: allowPrivateNetwork ? configuredHttpDispatcher : dispatcher,
      redirect: "error"
    };
    // Fetch and dispatcher must come from the same Undici version.
    return await guardedFetch(url, options) as unknown as Response;
  };
}

const emptyCredentials: CredentialStore = {
  async read() { return undefined; },
  async list() { return []; },
  async modify(_providerId, update) { return update(undefined); },
  async delete() {}
};

type TextModel = Pick<ProviderModel, "id" | "displayName" | "contextWindow" | "maxTokens" | "thinkingLevels">;

export function runtimeConfig(
  provider: { name: string; baseUrl: string; protocol?: string | undefined },
  models: readonly (TextModel & { supportsImages?: boolean })[],
  usage: "session" | "text" | "workspace"
): Omit<Parameters<ModelRuntime["registerProvider"]>[1], "apiKey"> {
  const api = providerApi(provider.protocol);
  return {
    name: provider.name, baseUrl: provider.baseUrl, api,
    models: models.map(model => ({
      id: model.id, name: model.displayName, api,
      input: usage === "session" && model.supportsImages ? ["text", "image"] : ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: model.contextWindow, maxTokens: model.maxTokens,
      reasoning: model.thinkingLevels.length > 0,
      ...(usage === "workspace" ? { thinkingLevelMap: {
        ...(model.thinkingLevels.includes("xhigh") ? { xhigh: "xhigh" } : {}),
        ...(model.thinkingLevels.includes("max") ? { max: "max" } : {})
      } } : {})
    }))
  };
}

export async function createProviderRuntime(
  providerId: string,
  config: Omit<Parameters<ModelRuntime["registerProvider"]>[1], "apiKey">,
  apiKey: string,
  allowedHttpProviderOrigins: readonly string[] = [],
  compose?: (runtime: ModelRuntime, guarded: ModelRuntime["streamSimple"]) => ModelRuntime["streamSimple"]
): Promise<ModelRuntime> {
  const origin = parseEndpoint(config.baseUrl ?? "", { allowedHttpProviderOrigins }).origin;
  const modelFetch = createGuardedModelFetch(origin, allowedHttpProviderOrigins);
  const runtime = await ModelRuntime.create({ credentials: emptyCredentials, modelsPath: null });
  // The SDK interprets registered key configuration. The runtime credential is literal.
  runtime.registerProvider(providerId, { ...config, apiKey: "none" });
  await runtime.setRuntimeApiKey(providerId, apiKey);
  const stream = runtime.stream.bind(runtime);
  const streamSimple = runtime.streamSimple.bind(runtime);
  const complete = runtime.complete.bind(runtime);
  const completeSimple = runtime.completeSimple.bind(runtime);
  runtime.stream = (model, context, options) =>
    stream(model, context, { ...options, fetch: modelFetch } as NonNullable<typeof options>);
  const guarded: ModelRuntime["streamSimple"] = (model, context, options) =>
    streamSimple(model, context, { ...options, fetch: modelFetch });
  runtime.streamSimple = compose ? compose(runtime, guarded) : guarded;
  runtime.complete = (model, context, options) =>
    complete(model, context, { ...options, fetch: modelFetch } as NonNullable<typeof options>);
  runtime.completeSimple = (model, context, options) =>
    completeSimple(model, context, { ...options, fetch: modelFetch });
  return runtime;
}

export function publicAssistantMessage(message: AssistantMessage): AssistantMessage {
  const { errorMessage, diagnostics: _diagnostics, rawStopReason: _rawStopReason, ...safe } = message;
  if (message.stopReason !== "error" && errorMessage === undefined) return safe;
  return { ...safe, content: [], errorMessage: "Model request failed" };
}
