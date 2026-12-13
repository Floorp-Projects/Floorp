// SPDX-License-Identifier: MPL-2.0

export type TemporaryTemplateError =
  | "missing-token"
  | "unclosed-token"
  | "unknown-token"
  | "stray-close-brace"
  | "invalid-url";

export function validateInputTemplate(
  template: string,
  rawToken: string,
  encodedToken: string,
): TemporaryTemplateError | null {
  if (!template) {
    return null;
  }

  let hasToken = false;
  for (let index = 0; index < template.length; index++) {
    const char = template[index];
    if (char === "}") {
      return "stray-close-brace";
    }
    if (char !== "{") {
      continue;
    }

    const closeIndex = template.indexOf("}", index + 1);
    if (closeIndex === -1) {
      return "unclosed-token";
    }
    const token = template.slice(index, closeIndex + 1);
    if (token !== rawToken && token !== encodedToken) {
      return "unknown-token";
    }
    hasToken = true;
    index = closeIndex;
  }

  return hasToken ? null : "missing-token";
}

export function applyInputTemplate(
  template: string,
  input: string,
  rawToken: string,
  encodedToken: string,
): string {
  if (!template) {
    return input;
  }

  const error = validateInputTemplate(template, rawToken, encodedToken);
  if (error) {
    throw new Error(`Invalid input template: ${error}`);
  }

  return template
    .replaceAll(rawToken, input)
    .replaceAll(encodedToken, encodeURIComponent(input));
}

export function validateHttpInputTemplate(
  template: string,
  inputSample: string,
  rawToken: string,
  encodedToken: string,
): TemporaryTemplateError | null {
  const tokenError = validateInputTemplate(template, rawToken, encodedToken);
  if (tokenError || !template) {
    return tokenError;
  }

  try {
    const url = new URL(
      applyInputTemplate(template, inputSample, rawToken, encodedToken),
    );
    return url.protocol === "http:" || url.protocol === "https:"
      ? null
      : "invalid-url";
  } catch {
    return "invalid-url";
  }
}

export function applyUrlTemplate(template: string, input: string): string {
  return applyInputTemplate(template, input, "{url}", "{urlEncoded}");
}

export function applyQueryTemplate(template: string, input: string): string {
  return applyInputTemplate(template, input, "{query}", "{queryEncoded}");
}
