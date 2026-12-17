// The scripted demo model costs nothing; without this the run summary
// would price its made-up token counts. Imported first, before metrics
// reads the rates (unless --live, which prices your real model).
if (!process.argv.includes("--live")) {
  process.env.ORBIT_COST_INPUT_PER_1M = "0";
  process.env.ORBIT_COST_OUTPUT_PER_1M = "0";
}
