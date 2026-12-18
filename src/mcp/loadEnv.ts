// ──────────────────────────────────────────────────
//  Orbit – Settings for the MCP server
//  An MCP client starts the server from its own folder, which may hold an
//  unrelated .env (a user's project). The server moves to the package
//  folder first and reads only the package's .env, so nothing from the
//  client's folder decides its key, policy or upload folder.
// ──────────────────────────────────────────────────

import path from "path";
import dotenv from "dotenv";

export const PACKAGE_ROOT = path.resolve(__dirname, "..", "..");

process.chdir(PACKAGE_ROOT);
dotenv.config({ path: path.join(PACKAGE_ROOT, ".env"), quiet: true });
