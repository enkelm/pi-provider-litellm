import { litellmPlugin } from "./plugin.ts";

export const messages = litellmPlugin.messages({
  en: {
    providerTitle: "LiteLLM",
    providerKey: "LiteLLM API key",
    tickConfigure: "Configure",
    address: "Proxy address",
    addressPlaceholder: "https://litellm.example.com",
    allowInsecureHttp: "Allow insecure HTTP",
    allowInsecureHttpNote: "Permit plaintext HTTP for non-loopback proxies.",
    checkAddress: "Enter a valid LiteLLM proxy URL (https:// or http://localhost).",
    finishSignIn: "Enter an API key or an owner key reference to continue.",
    keyModeSignIn: "API key (stored in Secrets)",
    keyModeRef: "Environment variable or command",
    keyRefLabel: "Key reference",
    keyRefPlaceholder: "$LITELLM_API_KEY or !op read ...",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal syntax shown to users for env var placeholders.
    keyRefHint: "Use $NAME, ${NAME}, or !command (owners only). Resolved per request on the server.",
    signedInApiKey: "Signed in · API key",
    signedInRef: "Configured · Key reference",
    signInNeeded: "Sign in needed",
    signInAgain: "Update API key",
    connectionHeading: "Connection",
    key: "Key",
    keyStored: "Stored API key",
    keyNone: "Not set",
    fromCommand: "Command",
    fromVariables: (names: string) => names,
    headers: "Headers",
    headersCount: (count: number) => (count === 0 ? "None" : count === 1 ? "1 header" : `${count} headers`),
    headerName: "Header name",
    headerValue: "Value",
    headerAdd: "Add header",
    headerRemove: "Remove",
    headerHint: "Plain request headers sent to the LiteLLM proxy. For $VAR or !command headers, open Key.",
    save: "Save",
    clear: "Clear",
    discoverySource: "Discovery source",
    discoverySummary: (images: number, classifiers: number) => {
      const parts: string[] = [];
      if (images > 0) parts.push(images === 1 ? "1 image model" : `${images} image models`);
      if (classifiers > 0) parts.push(classifiers === 1 ? "1 classifier model" : `${classifiers} classifier models`);
      return parts.join(" · ");
    },
    notSignedIn: "No API key is configured for this LiteLLM provider.",
    invalidBaseUrl:
      "LiteLLM proxy address must use HTTPS (or HTTP for localhost, unless insecure HTTP is enabled) with no credentials, query string, or fragment.",
    ownerOnlyRef: "Only an owner of this Pi may modify a provider with $VAR or !command key or header references.",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal syntax shown to users for env var placeholders.
    invalidKeyRef: "Enter a $VAR, ${VAR}, or !command reference (plain keys go through Sign in).",
    invalidHeaderName: "Enter a valid HTTP header name.",
    reservedHeaderName: "That HTTP header name is reserved and cannot be configured.",
    plainHeaderNoRef:
      "Plain headers cannot use $VAR or !command references. Open Key to set dynamic or secret headers.",
    invalidHeaderValue: "Header value contains a character HTTP headers cannot carry.",
    staleRevision: "The provider configuration changed while signing in. Please try again.",
    ownerSecretHeaderHint:
      "Secret or dynamic header values ($NAME or !command) are stored in Secrets and resolved per request.",
    secretHeadersHeading: "Dynamic / secret headers",
    problemMissingKey: (vars: string) => `API key variable not set: ${vars}`,
    problemMissingHeader: (header: string, vars: string) => `Header ${header} variable not set: ${vars}`,
    problemFailedKey: "API key command failed.",
    problemFailedHeader: (header: string) => `Header ${header} command failed.`,
    problemStoppedKey: "Login shell environment is unavailable for API key.",
    problemStoppedHeader: (header: string) => `Login shell environment is unavailable for header ${header}.`,
    refreshFailed: "Could not discover models from the LiteLLM proxy.",
    details: "Details",
    copied: "Copied",
    loading: "Loading…",
  },
});
