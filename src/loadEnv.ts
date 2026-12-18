// ──────────────────────────────────────────────────
//  Orbit – Settings from .env
//  Import this first in an entry point: some modules read settings when
//  they load. Variables already set win; then .env in the working folder;
//  then .env next to the package, so a linked `orbit` started from another
//  folder still finds the API key. The MCP server uses mcp/loadEnv instead.
// ──────────────────────────────────────────────────

import path from "path";
import dotenv from "dotenv";

/** The package folder (the one holding package.json), from src/ or dist/. */
export const PACKAGE_ROOT = path.resolve(__dirname, "..");

dotenv.config({ quiet: true });
dotenv.config({ path: path.join(PACKAGE_ROOT, ".env"), quiet: true });
