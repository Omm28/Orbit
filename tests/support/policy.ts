import { DEFAULT_POLICY, SafetyPolicy } from "../../src/agent/Policy";

/** The default policy, plus file:// so tests can load local fixture pages. */
export const TEST_POLICY: SafetyPolicy = { ...DEFAULT_POLICY, allowFileUrls: true };
