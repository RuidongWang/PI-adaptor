import { join } from "node:path";
import { Compile } from "typebox/compile";
import { definitions } from "../contract.generated.js";
import { HostError } from "../errors.js";
import { CachedJsonDocument } from "../util/cached-json-document.js";
import { purgeSecretDirectory } from "../security/secrets.js";
import { assertProviderEndpoint, type EndpointPolicy } from "../security/endpoint.js";
import { uuid } from "../util/id.js";
import { SerialQueue } from "../util/serial-queue.js";

export type ProviderModel = {
  id: string;
  displayName: string;
  contextWindow: number;
  maxTokens: number;
  thinkingLevels: string[];
  defaultThinkingLevel: string | null;
  supportsImages: boolean;
  contextWindowMeasured?: boolean;
  maxTokensMeasured?: boolean;
};

export type ProviderInput = {
  name: string;
  vendorKey: string;
  type: string;
  protocol: string;
  baseUrl: string;
  authKind: "api_key" | "none";
  apiKey?: string;
  models: ProviderModel[];
};

const validators = {
  create: Compile({ $defs: definitions, ...definitions.providerCreateInput }),
  update: Compile({ $defs: definitions, ...definitions.providerUpdateInput })
};

function checkedInput(operation: keyof typeof validators, raw: unknown): ProviderInput {
  // Own the validated snapshot before queuing the write or awaiting DNS.
  const input = structuredClone(raw);
  if (!validators[operation].Check(input)) throw new HostError("INVALID_ARGUMENT", "invalid provider or model fields");
  return input as ProviderInput;
}

type ProviderRecord = ProviderInput & {
  id: string;
  createdAt: string;
  updatedAt: string;
  isDefault: boolean;
};

type ProviderFile = { version: 1; providers: ProviderRecord[] };
const EMPTY: ProviderFile = { version: 1, providers: [] };

/**
 * Provider metadata only. API keys are never persisted: `create`/`update`
 * still validate the shape of `apiKey` (required for `api_key`, forbidden for
 * `none`) and then discard it, and turns receive a transient client-supplied
 * key. `keyStorage:"client"` tells clients where the key lives.
 */
export class ProviderStore {
  private readonly writes = new SerialQueue();
  private readonly document: CachedJsonDocument<ProviderFile>;

  /** Legacy location written by older builds; only read to migrate on startup. */
  private readonly legacySecretsDir: string;

  constructor(dataDir: string, private readonly endpointPolicy: EndpointPolicy = {}) {
    this.document = new CachedJsonDocument(
      join(dataDir, "providers", "providers.json"),
      () => structuredClone(EMPTY),
      1,
      "unsupported provider store"
    );
    this.legacySecretsDir = join(dataDir, "providers", "secrets");
  }

  private load(): Promise<ProviderFile> {
    return this.document.load();
  }

  private async draft(): Promise<ProviderFile> {
    return structuredClone(await this.load());
  }

  private save(value: ProviderFile): Promise<void> {
    return this.document.save(value);
  }

  private view(record: ProviderRecord) {
    return {
      ...record,
      models: structuredClone(record.models),
      apiKey: undefined,
      // The key is not stored server-side, so "has an API key" now means "this
      // provider requires a client-supplied key at turn/start". Keeping it true
      // for api_key providers stops older clients from marking them unavailable.
      hasApiKey: record.authKind === "api_key",
      apiKeyMask: null,
      keyStorage: "client" as const
    };
  }

  async list() {
    return (await this.load()).providers.map((record) => this.view(record));
  }

  async create(raw: unknown, now = new Date()) {
    const input = checkedInput("create", raw);
    return this.writes.run(async () => {
      await assertProviderEndpoint(input.baseUrl, this.endpointPolicy);
      if (input.authKind === "api_key" && !input.apiKey) {
        throw new HostError("INVALID_ARGUMENT", "apiKey is required for api_key provider");
      }
      if (input.authKind === "none" && input.apiKey) {
        throw new HostError("INVALID_ARGUMENT", "apiKey is forbidden for none provider");
      }
      const data = await this.draft();
      if (data.providers.some((entry) => entry.vendorKey === input.vendorKey)) {
        throw new HostError("CONFLICT", "provider vendorKey already exists");
      }
      const { apiKey: _apiKey, ...publicInput } = input;
      const record: ProviderRecord = {
        ...publicInput,
        id: uuid(),
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
        isDefault: data.providers.length === 0
      };
      data.providers.push(record);
      await this.save(data);
      return this.view(record);
    });
  }

  async update(id: string, raw: unknown, now = new Date()) {
    const input = checkedInput("update", raw);
    return this.writes.run(async () => {
      await assertProviderEndpoint(input.baseUrl, this.endpointPolicy);
      const data = await this.draft();
      const record = data.providers.find((entry) => entry.id === id);
      if (!record) throw new HostError("NOT_FOUND", "provider not found");
      if (data.providers.some(entry => entry.id !== id && entry.vendorKey === input.vendorKey)) {
        throw new HostError("CONFLICT", "provider vendorKey already exists");
      }
      if (input.authKind === "none" && input.apiKey) {
        throw new HostError("INVALID_ARGUMENT", "apiKey is forbidden for none provider");
      }
      const { name, vendorKey, type, protocol, baseUrl, authKind, models } = input;
      Object.assign(record, { name, vendorKey, type, protocol, baseUrl, authKind, models,
        apiKey: undefined, updatedAt: now.toISOString() });
      await this.save(data);
      return this.view(record);
    });
  }

  async delete(id: string): Promise<boolean> {
    return this.writes.run(async () => {
      const data = await this.draft();
      const index = data.providers.findIndex((entry) => entry.id === id);
      if (index < 0) throw new HostError("NOT_FOUND", "provider not found");
      data.providers.splice(index, 1);
      await this.save(data);
      return true;
    });
  }

  /** Delete provider secrets written by older builds. Returns how many files were removed. */
  async purgeLegacySecrets(): Promise<number> {
    return this.writes.run(() => purgeSecretDirectory(this.legacySecretsDir));
  }

  /** Atomic endpoint/auth snapshot for provider/discover, serialized with update/delete. */
  async discoveryInput(id: string): Promise<{ baseUrl: string; apiKey?: string; protocol: string }> {
    return this.writes.run(async () => {
      const data = await this.load();
      const provider = data.providers.find((entry) => entry.id === id);
      if (!provider) {
        throw new HostError("NOT_FOUND", "provider not found", { field: "providerId" });
      }
      if (provider.authKind === "none") {
        return { baseUrl: provider.baseUrl, protocol: provider.protocol };
      }
      // Host no longer holds the key, so a saved-provider discovery cannot
      // authenticate. Clients should use the ad-hoc `baseUrl + apiKey` form.
      throw new HostError("PROVIDER_SECRET_MISSING", "provider secret is not stored on the host", {
        field: "providerId"
      });
    });
  }
}
