import fs from "fs";
import os from "os";
import path from "path";
import { beforeAll, describe, expect, it } from "vitest";
import { Guardrails } from "../../src/agent/Guardrails";
import { DEFAULT_POLICY } from "../../src/agent/Policy";

/** Creating a symlink needs extra rights on some Windows setups: then the test is skipped, not passed. */
const canSymlink = (() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-symlink-probe-"));
  try {
    fs.writeFileSync(path.join(dir, "a"), "x");
    fs.symlinkSync(path.join(dir, "a"), path.join(dir, "b"));
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
})();

let root: string;
let uploads: string;
let guardrails: Guardrails;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-upload-"));
  uploads = path.join(root, "uploads");
  fs.mkdirSync(path.join(uploads, "docs"), { recursive: true });
  fs.writeFileSync(path.join(uploads, "resume.pdf"), "pdf");
  fs.writeFileSync(path.join(uploads, "docs", "cover.txt"), "txt");
  fs.writeFileSync(path.join(root, "secret.txt"), "do not upload");
  guardrails = new Guardrails({ ...DEFAULT_POLICY, uploadDir: uploads });
});

describe("Guardrails.checkUpload", () => {
  it.each(["resume.pdf", "docs/cover.txt", "./docs/../resume.pdf"])("allows %s inside the upload folder", (p) => {
    const r = guardrails.checkUpload(p);
    expect(r.allowed).toBe(true);
    expect(r.path!.startsWith(fs.realpathSync(uploads))).toBe(true);
  });

  it("refuses path traversal out of the upload folder", () => {
    expect(guardrails.checkUpload("../secret.txt").allowed).toBe(false);
  });

  it("refuses absolute paths elsewhere on disk", () => {
    expect(guardrails.checkUpload(path.join(root, "secret.txt")).allowed).toBe(false);
  });

  it("refuses files that do not exist and the folder itself", () => {
    expect(guardrails.checkUpload("missing.pdf").allowed).toBe(false);
    expect(guardrails.checkUpload(".").allowed).toBe(false);
    expect(guardrails.checkUpload("docs").allowed).toBe(false);
  });

  it.skipIf(!canSymlink)("refuses a symlink that points outside the upload folder", () => {
    const link = path.join(uploads, "sneaky.txt");
    fs.symlinkSync(path.join(root, "secret.txt"), link);
    expect(guardrails.checkUpload("sneaky.txt").allowed).toBe(false);
  });

  it("blocks an uploadFile action before it runs", () => {
    const r = guardrails.check(
      { action: "uploadFile", orbitId: 0, filePath: "../secret.txt" },
      { url: "about:blank", title: "", elements: [] },
    );
    expect(r.allowed).toBe(false);
  });
});
