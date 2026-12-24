// Everything the tests put in the temp folder goes into one folder of its own,
// removed at the end: screenshots of a run add up quickly.
import fs from "fs";
import os from "os";
import path from "path";

export default function setup(): () => void {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "orbit-tests-"));
  // The test processes start after this and inherit it.
  for (const name of ["TEMP", "TMP", "TMPDIR"]) process.env[name] = dir;
  return () => {
    // A browser that is still closing can hold a file; what is left is only temp files.
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* the system clears it */ }
  };
}
