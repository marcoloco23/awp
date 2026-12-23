import { readFileSync } from "node:fs";

/** Version of this package, read from its own package.json, one level above src/ and dist/. */
export const PACKAGE_VERSION = (
  JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    version: string;
  }
).version;
