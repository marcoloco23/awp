import { readFile } from "node:fs/promises";
import { SCHEMA_MAP, getSchemaPath } from "@agent-workspace/core";

/** AJV error object shape */
interface AjvError {
  instancePath: string;
  message?: string;
}

/** AJV validate function with errors property */
interface ValidateFunction {
  (data: unknown): boolean;
  errors?: AjvError[] | null;
}

/** AJV instance interface */
interface AjvInstance {
  compile: (schema: object) => ValidateFunction;
  getSchema: (keyRef: string) => ValidateFunction | undefined;
}

let ajvInstance: AjvInstance | null = null;
const validatorCache = new Map<string, ValidateFunction>();

async function getAjv(): Promise<AjvInstance> {
  if (!ajvInstance) {
    const AjvModule = await import("ajv/dist/2020.js");
    const AjvFormatsModule = await import("ajv-formats");

    // Handle ESM/CJS interop
    const AjvClass =
      (AjvModule as { default?: { default?: unknown } }).default?.default ??
      (AjvModule as { default?: unknown }).default ??
      AjvModule;
    const addFormats =
      (AjvFormatsModule as { default?: { default?: unknown } }).default?.default ??
      (AjvFormatsModule as { default?: unknown }).default ??
      AjvFormatsModule;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ajvInstance = new (AjvClass as any)({ allErrors: true, strict: false });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (addFormats as any)(ajvInstance);
  }
  return ajvInstance as AjvInstance;
}

/**
 * Load and compile a Draft 2020-12 schema from @agent-workspace/core's bundled schemas,
 * preserving `$schema` and `$id`.
 */
async function getValidator(schemaFileName: string): Promise<ValidateFunction> {
  const cached = validatorCache.get(schemaFileName);
  if (cached) return cached;

  const schemaPath = getSchemaPath(schemaFileName);
  const raw = await readFile(schemaPath, "utf-8");
  const schema = JSON.parse(raw) as Record<string, unknown>;
  const ajv = await getAjv();

  const existing = typeof schema.$id === "string" ? ajv.getSchema(schema.$id) : undefined;
  const validate = existing ?? ajv.compile(schema);
  validatorCache.set(schemaFileName, validate);
  return validate;
}

export interface ValidationResult {
  valid: boolean;
  errors: string[];
}

/**
 * Validate frontmatter against its Draft 2020-12 JSON schema.
 */
export async function validateFrontmatter(
  type: string,
  data: Record<string, unknown>
): Promise<ValidationResult> {
  const schemaFileName = SCHEMA_MAP[type];
  if (!schemaFileName) {
    return { valid: true, errors: [] };
  }

  try {
    const validate = await getValidator(schemaFileName);
    const valid = validate(data);

    if (valid) {
      return { valid: true, errors: [] };
    }

    const errors = (validate.errors ?? []).map(
      (e: AjvError) => `${e.instancePath || "/"}: ${e.message}`
    );
    return { valid: false, errors };
  } catch (err) {
    return {
      valid: false,
      errors: [`Schema loading error: ${err}`],
    };
  }
}

/**
 * Validate workspace manifest against its Draft 2020-12 JSON schema.
 */
export async function validateManifest(data: Record<string, unknown>): Promise<ValidationResult> {
  try {
    const validate = await getValidator("workspace.schema.json");
    const valid = validate(data);

    if (valid) {
      return { valid: true, errors: [] };
    }

    const errors = (validate.errors ?? []).map(
      (e: AjvError) => `${e.instancePath || "/"}: ${e.message}`
    );
    return { valid: false, errors };
  } catch (err) {
    return {
      valid: false,
      errors: [`Schema loading error: ${err}`],
    };
  }
}
