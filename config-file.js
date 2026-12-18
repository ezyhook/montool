import { readFileSync, existsSync } from "node:fs";

// Read values as data. The file may contain shell metacharacters in credentials.
export function readConfigFile(path) {
  const raw = Object.create(null);

  if (existsSync(path)) {
    const lines = readFileSync(path, "utf-8").split("\n");
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) continue;
      const eqIdx = trimmed.indexOf("=");
      const key   = trimmed.slice(0, eqIdx).trim();
      let val     = trimmed.slice(eqIdx + 1).trim();
      val = val.split("#")[0].trim().replace(/^["']|["']$/g, "");
      raw[key] = val;
    }
  }

  return raw;
}
