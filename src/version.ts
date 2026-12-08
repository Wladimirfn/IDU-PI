import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Directory holding IDU-PI's own package.json: the checkout root when running
 * from `dist/src`, or the package root when running from `src` directly.
 */
export function packageRoot(): string | null {
	const here = dirname(fileURLToPath(import.meta.url));
	for (const rel of [join("..", ".."), ".."]) {
		const dir = join(here, rel);
		if (existsSync(join(dir, "package.json"))) return dir;
	}
	return null;
}

/** IDU-PI's version from its package.json, or "unknown" when it cannot be read. */
export function readPackageVersion(): string {
	const root = packageRoot();
	if (!root) return "unknown";
	try {
		const parsed = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version?: string };
		return parsed.version || "unknown";
	} catch {
		return "unknown";
	}
}
