import { getModels, getProviders } from "@earendil-works/pi-ai/compat";
import type { BuiltinProvider } from "@earendil-works/pi-ai/providers/all";
import { setBuiltinModelCatalog } from "./catalog.js";

setBuiltinModelCatalog({
  getProviders: () => getProviders(),
  getModels: (provider) => getModels(provider as BuiltinProvider),
});

export * from "./public-catalog-core.js";
