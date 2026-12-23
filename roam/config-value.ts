// Pi's config-value grammar for owner-configured keys and header values:
// a leading `!` runs a command whose trimmed stdout is the value;
// otherwise `$NAME` and `${NAME}` read login-shell / environment variables, `$$` is `$`, and `$!` is `!`.

export type TemplatePart =
  { readonly kind: "literal"; readonly value: string } | { readonly kind: "variable"; readonly name: string };

export type ConfigValueRef =
  | { readonly kind: "command"; readonly command: string }
  | { readonly kind: "template"; readonly parts: readonly TemplatePart[] };

export type ResolvedTemplate =
  { readonly kind: "value"; readonly value: string } | { readonly kind: "missing"; readonly names: readonly string[] };

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const NAME_PREFIX = /^[A-Za-z_][A-Za-z0-9_]*/;

export function parseConfigValue(text: string): ConfigValueRef {
  if (text.startsWith("!")) return { kind: "command", command: text.slice(1) };
  return { kind: "template", parts: templateParts(text) };
}

export function variablesOf(ref: ConfigValueRef): string[] {
  if (ref.kind === "command") return [];
  const names: string[] = [];
  for (const part of ref.parts) {
    if (part.kind === "variable" && !names.includes(part.name)) names.push(part.name);
  }
  return names;
}

export function isConfigReference(text: string): boolean {
  const ref = parseConfigValue(text);
  if (ref.kind === "command") return ref.command.trim() !== "";
  return ref.parts.some((part) => part.kind === "variable");
}

export function resolveTemplate(
  parts: readonly TemplatePart[],
  variable: (name: string) => string | undefined,
): ResolvedTemplate {
  let value = "";
  const missing: string[] = [];
  for (const part of parts) {
    if (part.kind === "literal") {
      value += part.value;
      continue;
    }
    const read = variable(part.name);
    if (read === undefined || read === "") {
      if (!missing.includes(part.name)) missing.push(part.name);
    } else {
      value += read;
    }
  }
  return missing.length > 0 ? { kind: "missing", names: missing } : { kind: "value", value };
}

function templateParts(text: string): TemplatePart[] {
  const parts: TemplatePart[] = [];
  const literal = (value: string) => {
    if (value === "") return;
    const last = parts.at(-1);
    if (last?.kind === "literal") parts[parts.length - 1] = { kind: "literal", value: last.value + value };
    else parts.push({ kind: "literal", value });
  };
  let at = 0;
  while (at < text.length) {
    const dollar = text.indexOf("$", at);
    if (dollar < 0) {
      literal(text.slice(at));
      break;
    }
    literal(text.slice(at, dollar));
    const next = text[dollar + 1];
    if (next === "$" || next === "!") {
      literal(next);
      at = dollar + 2;
      continue;
    }
    if (next === "{") {
      const end = text.indexOf("}", dollar + 2);
      if (end < 0) {
        literal("$");
        at = dollar + 1;
        continue;
      }
      const name = text.slice(dollar + 2, end);
      if (NAME.test(name)) parts.push({ kind: "variable", name });
      else literal(text.slice(dollar, end + 1));
      at = end + 1;
      continue;
    }
    const name = NAME_PREFIX.exec(text.slice(dollar + 1))?.[0];
    if (name !== undefined) {
      parts.push({ kind: "variable", name });
      at = dollar + 1 + name.length;
      continue;
    }
    literal("$");
    at = dollar + 1;
  }
  return parts;
}
