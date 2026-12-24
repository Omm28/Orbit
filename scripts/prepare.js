// Runs after `npm install` in a clone, and when Orbit is installed from git.
// Without the dev dependencies (npm ci --omit=dev) there is no compiler: keep
// the dist/ that is there instead of deleting it and failing.
try { require.resolve("typescript"); } catch { console.log("orbit: no TypeScript here, so dist/ was not rebuilt."); process.exit(0); }
require("child_process").execSync("npm run build", { stdio: "inherit" });
