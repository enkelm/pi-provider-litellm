import type { Api, Model } from "@earendil-works/pi-ai";

export interface BuiltinModelCatalog {
  getProviders(): readonly string[];
  getModels(provider: string): readonly Model<Api>[];
}

const EMPTY_CATALOG: BuiltinModelCatalog = {
  getProviders: () => [],
  getModels: () => [],
};

let activeCatalog: BuiltinModelCatalog = EMPTY_CATALOG;

export function setBuiltinModelCatalog(catalog: BuiltinModelCatalog): void {
  activeCatalog = catalog;
}

export function getBuiltinModelCatalog(): BuiltinModelCatalog {
  return activeCatalog;
}
