import { readFileSync } from "node:fs";
import path from "node:path";

/** The running build: package.json version (releases are tagged `v<version>`) and the commit CI built it from. */
export interface AppInfo {
  version: string;
  tag: string;
  commit: string | null;
  node: string;
}

function readVersion(): string {
  try {
    // package.json sits in the working directory both in dev and in the image (/app).
    const pkg = JSON.parse(readFileSync(path.join(process.cwd(), "package.json"), "utf8")) as { version?: string };
    return pkg.version ?? "unknown";
  } catch {
    return "unknown";
  }
}

const version = readVersion();
const commit = process.env.GIT_SHA?.trim() || null;

export const appInfo: AppInfo = {
  version,
  tag: version === "unknown" ? version : `v${version}`,
  commit,
  node: process.version,
};
