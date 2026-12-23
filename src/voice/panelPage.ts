// ──────────────────────────────────────────────────
//  Orbit – The voice window's page
//  Plain HTML and JS, served by Playwright itself (no server). It records
//  the microphone as 16 kHz WAV, asks Orbit (window.orbitTranscribe) what
//  was said, and reports answers back (window.orbitSubmit). It listens; it
//  does not talk back: the question on screen is the record of what you approved.
// ──────────────────────────────────────────────────

export const PANEL_HTML = String.raw`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Orbit voice</title>
<style>
  :root { color-scheme: dark; --bg:#0e1116; --card:#161b22; --line:#2a313c; --text:#e6edf3; --dim:#8b949e; --accent:#7ee2b8; --risk:#ff7b72; }
  * { box-sizing: border-box; }
  body { margin:0; font: 15px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; background:var(--bg); color:var(--text); }
  main { padding:20px; display:flex; flex-direction:column; gap:14px; min-height:100vh; }
  header { display:flex; justify-content:space-between; align-items:baseline; }
  header b { font-size:17px; letter-spacing:.02em; }
  #status { color:var(--dim); font-size:13px; }
  #prompt { font-size:20px; line-height:1.3; margin:6px 0 0; }
  #prompt.risk { color:var(--risk); }
  #talk { all:unset; cursor:pointer; align-self:center; width:120px; height:120px; border-radius:50%;
          display:grid; place-items:center; text-align:center; font-size:13px; color:var(--bg); background:var(--accent);
          transition: transform .15s, box-shadow .15s; }
  #talk:focus-visible { outline:2px solid var(--text); outline-offset:4px; }
  #talk.on { background:var(--risk); box-shadow:0 0 0 10px #ff7b7233; animation: pulse 1.2s infinite; }
  #talk[disabled] { opacity:.4; cursor:default; animation:none; }
  @keyframes pulse { 50% { box-shadow:0 0 0 18px #ff7b7211; } }
  textarea { width:100%; min-height:84px; resize:vertical; background:var(--card); color:var(--text);
             border:1px solid var(--line); border-radius:8px; padding:10px; font:inherit; }
  #heard { color:var(--dim); min-height:1.4em; }
  #heard b { color:var(--text); font-weight:600; }
  .row { display:flex; gap:10px; }
  .row button { flex:1; padding:11px; border-radius:8px; border:1px solid var(--line); background:var(--card); color:var(--text); font:inherit; cursor:pointer; }
  .row button.primary { background:var(--accent); color:var(--bg); border-color:transparent; font-weight:600; }
  .row button.no { border-color:var(--risk); color:var(--risk); }
  [hidden] { display:none !important; }
  #hint { color:var(--dim); font-size:12px; margin-top:auto; }
</style>
</head>
<body>
<main>
  <header><b>Orbit</b><span id="status">Starting…</span></header>
  <p id="prompt"></p>
  <button id="talk" disabled>Tap to speak</button>
  <div id="heard" aria-live="polite"></div>
  <div id="taskBox" hidden>
    <textarea id="task" placeholder="Your task appears here. Edit it if a word came out wrong."></textarea>
    <div class="row" style="margin-top:10px"><button id="run" class="primary">Run this task</button></div>
  </div>
  <div id="answerBox" class="row" hidden>
    <button id="yes" class="primary">Yes, allow once</button>
    <button id="no" class="no">No</button>
  </div>
  <p id="hint">Space: start or stop listening. Nothing is recorded until you tap.</p>
</main>
<script>
const $ = (id) => document.getElementById(id);
let mode = "idle", recording = null;

function setStatus(text) { $("status").textContent = text; }

// ── Recording: raw samples from the microphone, then 16 kHz mono WAV ──
async function startRecording() {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const ctx = new AudioContext();
  const source = ctx.createMediaStreamSource(stream);
  const node = ctx.createScriptProcessor(4096, 1, 1);
  const chunks = [];
  node.onaudioprocess = (e) => chunks.push(new Float32Array(e.inputBuffer.getChannelData(0)));
  source.connect(node); node.connect(ctx.destination);
  await ctx.resume(); // a new context can start suspended; nothing is captured until it runs
  recording = { stream, ctx, source, node, chunks };
}
function stopRecording() {
  const { stream, ctx, source, node, chunks } = recording;
  recording = null;
  source.disconnect(); node.disconnect(); stream.getTracks().forEach((t) => t.stop());
  const rate = ctx.sampleRate; ctx.close();
  const all = new Float32Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0; for (const c of chunks) { all.set(c, at); at += c.length; }
  return wav(downsample(all, rate, 16000), 16000);
}
function downsample(samples, from, to) {
  if (from === to) return samples;
  const ratio = from / to, out = new Float32Array(Math.floor(samples.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const start = Math.floor(i * ratio), end = Math.min(samples.length, Math.floor((i + 1) * ratio));
    let sum = 0; for (let j = start; j < end; j++) sum += samples[j];
    out[i] = sum / Math.max(1, end - start);
  }
  return out;
}
function wav(samples, rate) {
  const buf = new DataView(new ArrayBuffer(44 + samples.length * 2));
  const text = (o, s) => [...s].forEach((ch, i) => buf.setUint8(o + i, ch.charCodeAt(0)));
  text(0, "RIFF"); buf.setUint32(4, 36 + samples.length * 2, true); text(8, "WAVE"); text(12, "fmt ");
  buf.setUint32(16, 16, true); buf.setUint16(20, 1, true); buf.setUint16(22, 1, true);
  buf.setUint32(24, rate, true); buf.setUint32(28, rate * 2, true); buf.setUint16(32, 2, true); buf.setUint16(34, 16, true);
  text(36, "data"); buf.setUint32(40, samples.length * 2, true);
  samples.forEach((s, i) => buf.setInt16(44 + i * 2, Math.max(-1, Math.min(1, s)) * 0x7fff, true));
  const bytes = new Uint8Array(buf.buffer); let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

// ── Talking ──
async function toggleTalk() {
  if ($("talk").disabled) return;
  if (!recording) {
    try { await startRecording(); } catch (err) { $("heard").textContent = "No microphone: " + err.message + ". Type instead, or use the buttons."; return; }
    $("talk").classList.add("on"); $("talk").textContent = "Listening… tap to stop"; setStatus("Listening");
    return;
  }
  const audio = stopRecording();
  $("talk").classList.remove("on"); $("talk").textContent = "Tap to speak"; $("talk").disabled = true; setStatus("Working out what you said…");
  let heard = "";
  try { heard = await window.orbitTranscribe(audio); }
  catch (err) { $("heard").textContent = "Could not transcribe: " + err.message; }
  $("talk").disabled = false; setStatus(mode === "task" ? "Check the task, then run it" : "Waiting for your answer");
  if (mode === "task") {
    if (heard) $("task").value = ($("task").value.trim() + " " + heard).trim();
    else if (!$("heard").textContent) $("heard").textContent = "Didn't catch anything. Try again, a little closer.";
  } else if (mode === "answer") {
    const approved = await window.orbitDecide(heard);
    $("heard").innerHTML = heard ? "Heard: <b></b> → " + (approved ? "yes" : "no") : "Didn't catch anything: that counts as no.";
    if (heard) $("heard").querySelector("b").textContent = "“" + heard + "”";
    finishAnswer(approved, heard);
  }
}
$("talk").onclick = toggleTalk;
document.addEventListener("keydown", (e) => {
  if (e.code === "Space" && document.activeElement !== $("task")) { e.preventDefault(); toggleTalk(); }
  if (e.key === "Enter" && !e.shiftKey && mode === "task" && document.activeElement === $("task")) { e.preventDefault(); $("run").click(); }
});

// ── Modes, driven by Orbit ──
function show(box) { $("taskBox").hidden = box !== "task"; $("answerBox").hidden = box !== "answer"; }
window.orbitAskTask = () => {
  mode = "task"; show("task"); $("prompt").className = ""; $("prompt").textContent = "What should Orbit do?";
  $("heard").textContent = ""; $("talk").disabled = false; setStatus("Ready");
};
$("run").onclick = () => {
  const task = $("task").value.trim();
  if (!task) { $("heard").textContent = "Say or type a task first."; return; }
  mode = "running"; show(null); $("talk").disabled = true; $("prompt").textContent = task; setStatus("Running");
  $("heard").textContent = "Orbit is working in its browser window. It will ask here before anything risky.";
  window.orbitSubmit({ kind: "task", task });
};
window.orbitAsk = (question) => {
  mode = "answer"; show("answer"); $("prompt").className = "risk"; $("prompt").textContent = question;
  $("heard").textContent = "Say yes or no, or press a button. Anything unclear counts as no.";
  $("talk").disabled = false; setStatus("Needs your answer");
};
function finishAnswer(approved, heard) {
  if (mode !== "answer") return;
  mode = "running"; show(null); $("prompt").className = ""; $("talk").disabled = true;
  setStatus(approved ? "Allowed once" : "Refused");
  window.orbitSubmit({ kind: "answer", approved, heard: heard ?? null });
}
$("yes").onclick = () => { $("heard").textContent = "You pressed Yes."; finishAnswer(true); };
$("no").onclick  = () => { $("heard").textContent = "You pressed No."; finishAnswer(false); };
window.orbitDone = (text) => {
  mode = "done"; show(null); $("talk").disabled = true; $("prompt").className = "";
  $("prompt").textContent = text; $("heard").textContent = "You can close this window."; setStatus("Finished");
};
window.orbitStatus = (text) => { if (mode === "running") $("heard").textContent = text; };
setStatus("Ready");
</script>
</body>
</html>`;
