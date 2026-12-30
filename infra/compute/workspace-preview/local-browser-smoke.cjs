// Optional browser contract test. Real Web Audio and browser transport,
// disposable synthetic media, and intercepted Supabase responses only.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { chromium } = require(process.env.AIMW_PLAYWRIGHT_MODULE || "playwright-core");

const dist = path.resolve(__dirname, "../../../AiMusicWorkstation.Web/dist");
const origin = "https://aimw.local.test";
const isolated = "https://oogttovmbltsdoysfqun.supabase.co";
const job = "11111111-1111-1111-1111-111111111111";
const lease = "22222222-2222-2222-2222-222222222222";
const grant = isolated + "/storage/v1/object/sign/aimw-workspace-preview/" + job + "/";
const sample = "https://audius.co/Enlia/enlia-free-royalty-free-vocal-sample-37-cmin-120bpm";
const rejected = "https://open.spotify.com/track/1o4Pf2GIMDCD7ifIM2yI77";

async function run() {
  const built = fs.readdirSync(path.join(dist, "assets")).filter(name => name.endsWith(".js"));
  assert.ok(built.some(name => fs.readFileSync(path.join(dist, "assets", name), "utf8")
    .includes("synthetic-browser-fixture")), "Build with the documented offline browser fixture settings first.");
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "aimw-browser-audio-"));
  const screenshots = process.env.AIMW_SCREENSHOT_DIR || fs.mkdtempSync(path.join(os.tmpdir(), "aimw-browser-proof-"));
  fs.mkdirSync(screenshots, { recursive: true });
  const fixtures = new Map();
  let browser;
  try {
    for (const [file, hz] of [["input.wav", 440], ["vocals.mp3", 440], ["bass.mp3", 110]]) {
      const output = path.join(scratch, file);
      execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
        "sine=frequency=" + hz + ":sample_rate=44100:duration=45", "-ac", "2", output],
      { windowsHide: true });
      fixtures.set(file, fs.readFileSync(output));
    }

    browser = await chromium.launch({ ...(process.env.AIMW_CHROMIUM_PATH
      ? { executablePath: process.env.AIMW_CHROMIUM_PATH }
      : { channel: "chrome" }), headless: true,
      args: ["--disable-background-networking", "--disable-sync", "--no-default-browser-check"] });
    const page = await browser.newPage({ viewport: { width: 1600, height: 1420 }, serviceWorkers: "block" });
    page.setDefaultTimeout(7500);
    const faults = [];
    let ranges = 0, rejectedCount = 0, jobs = 0;
    let selected = [], analysisReady = false;
    const cache = new Set();

    page.on("pageerror", error => faults.push(error.name));
    await page.addInitScript(() => {
      // Observe actual media clocks and the audio graph's destination spectra.
      window.media = [];
      window.analysers = [];
      const Native = window.Audio;
      window.Audio = class extends Native {
        constructor(...args) {
          super(...args);
          window.media.push(this);
        }
      };
      const connect = AudioNode.prototype.connect;
      AudioNode.prototype.connect = function (node, ...args) {
        if (node instanceof AudioDestinationNode && !(this.context instanceof OfflineAudioContext)) {
          const analyser = this.context.createAnalyser();
          analyser.fftSize = 8192;
          analyser.smoothingTimeConstant = 0;
          connect.call(this, analyser);
          window.analysers.push(analyser);
        }
        return connect.call(this, node, ...args);
      };
    });

    const cors = {
      "access-control-allow-origin": origin,
      "access-control-allow-headers": "*",
      "access-control-allow-methods": "GET,POST,OPTIONS",
      "access-control-expose-headers": "Content-Range,Accept-Ranges,Content-Length",
    };
    await page.route("**/*", async route => {
      const request = route.request();
      const url = new URL(request.url());
      const pathname = url.pathname;
      if (url.origin === origin) {
        if (pathname.startsWith("/assets/") && /^[a-zA-Z0-9._-]+$/.test(pathname.slice(8))) {
          return route.fulfill({ path: path.join(dist, pathname) });
        }
        if (["/", "/app", "/landing"].includes(pathname)) {
          return route.fulfill({ path: path.join(dist, "index.html") });
        }
        return route.fulfill({ status: 204 });
      }
      if (url.origin !== isolated) return route.abort();
      if (request.method() === "OPTIONS") {
        return route.fulfill({ status: 204, headers: { ...cors,
          "access-control-allow-headers": request.headers()["access-control-request-headers"] || "*" } });
      }
      const json = (data, status = 200) => route.fulfill({ status, json: data, headers: cors });
      if (pathname === "/auth/v1/token") {
        return json({ access_token: "synthetic-local-only", refresh_token: "local-fixture",
          token_type: "bearer", expires_in: 3600,
          user: { id: job, email: "synthetic@example.test", app_metadata: {}, user_metadata: {} } });
      }
      if (pathname.endsWith("/catalog-import")) {
        if (request.postDataJSON().url !== sample) {
          rejectedCount++;
          return json({ error: "exact_version_unverified" }, 422);
        }
        return json({ jobId: job, status: "queued" });
      }
      if (pathname.endsWith("/select-stems")) {
        selected = request.postDataJSON().stems;
        const pending = selected.some(stem => !cache.has(stem));
        if (pending) jobs++;
        selected.forEach(stem => cache.add(stem));
        return json({ pending });
      }
      if (pathname.endsWith("/split-status")) {
        return json({ jobId: job, status: analysisReady ? "succeeded" : "running",
          analysis: analysisReady ? { durationSeconds: 45, bpm: 120, key: "C minor", chords: [] } : null,
          originalUrl: grant + "input.wav?token=fixture",
          stems: Object.fromEntries(selected.map(stem => [stem, grant + lease + "/" + stem + ".mp3?token=fixture"])),
          selected, selectionStatus: analysisReady ? "succeeded" : null });
      }
      if (pathname.startsWith("/storage/v1/object/sign/") && url.searchParams.get("token") === "fixture") {
        const file = path.basename(pathname);
        const bytes = fixtures.get(file);
        if (!bytes || request.headers().authorization) return route.abort();
        const range = request.headers().range?.match(/^bytes=(\d+)-(\d*)$/);
        const first = range ? Number(range[1]) : 0;
        const last = range?.[2] ? Math.min(Number(range[2]), bytes.length - 1) : bytes.length - 1;
        if (range) ranges++;
        return route.fulfill({ status: range ? 206 : 200, body: bytes.subarray(first, last + 1),
          headers: { ...cors, "content-type": file.endsWith(".wav") ? "audio/wav" : "audio/mpeg",
            "accept-ranges": "bytes", ...(range ? {"content-range": "bytes " + first + "-" + last + "/" + bytes.length} : {}) } });
      }
      return json({}, 404);
    });

    const button = name => page.getByRole("button", { name, exact: true });
    const snap = async name => {
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: path.join(screenshots, name + ".png") });
    };
    const measure = async () => {
      await page.waitForTimeout(700);
      return page.evaluate(() => {
        const tracks = window.media.filter(track => track.getAttribute("src"));
        const times = tracks.map(track => track.currentTime);
        let hz = 0, db = -200;
        for (const analyser of window.analysers) {
          const bins = new Float32Array(analyser.frequencyBinCount);
          analyser.getFloatFrequencyData(bins);
          for (let i = 1; i < bins.length; i++) {
            if (bins[i] > db) {
              db = bins[i];
              hz = i * analyser.context.sampleRate / analyser.fftSize;
            }
          }
        }
        return { db: Math.round(db), hz: Math.round(hz), count: tracks.length,
          times: times.map(time => Number(time.toFixed(3))),
          spreadMs: Math.round((Math.max(...times) - Math.min(...times)) * 1000),
          rate: tracks.map(track => track.playbackRate), playing: tracks.every(track => !track.paused) };
      });
    };
    const exported = async (expectedHz, suppressedHz) => {
      const [download] = await Promise.all([
        page.waitForEvent("download"),
        page.getByRole("button", { name: /EXPORT MIX/ }).click(),
      ]);
      assert.equal(await download.failure(), null);
      const wave = fs.readFileSync(await download.path());
      assert.equal(wave.toString("ascii", 0, 4), "RIFF");
      assert.equal(wave.toString("ascii", 8, 12), "WAVE");
      assert.equal(wave.readUInt16LE(22), 2);
      assert.equal(wave.readUInt16LE(34), 16);
      const sampleRate = wave.readUInt32LE(24);
      const duration = wave.readUInt32LE(40) / (sampleRate * 4);
      assert.ok(Math.abs(duration - 45) < 0.1);
      const amplitude = hz => {
        let re = 0, im = 0;
        for (let i = 0; i < sampleRate; i++) {
          const sample = wave.readInt16LE(44 + (sampleRate * 2 + i) * 4) / 32768;
          const phase = i * 2 * Math.PI * hz / sampleRate;
          re += sample * Math.cos(phase);
          im += sample * Math.sin(phase);
        }
        return Math.hypot(re, im) / sampleRate;
      };
      // Account for narrow sidebands of the time-preserving pitch shifter.
      const peak = hz => Math.max(...Array.from({ length: 7 }, (_, i) => amplitude(hz + i - 3)));
      const actual = peak(expectedHz);
      const suppressed = peak(suppressedHz);
      console.log("EXPORT_CHECK", JSON.stringify({ expectedHz, suppressedHz, actual, suppressed, duration }));
      assert.ok(actual > 0.003, "Expected tone missing: " + expectedHz + " Hz, amplitude " + actual);
      assert.ok(actual > suppressed * 8, "Muted/unsoloed tone present: " + suppressedHz + " Hz, amplitude " + suppressed);
      await download.delete();
      return { sampleRate, duration, expectedHz, suppressedHz, actual, suppressed };
    };

    const apply = async labels => {
      for (const label of labels) await page.getByRole("checkbox", { name: label, exact: true }).click();
      await button("Apply track selection").click();
      await page.waitForFunction(() => !document.body.innerText.includes("Preparing selected tracks"));
      await page.waitForTimeout(260);
    };

    await page.goto(origin + "/landing");
    await button("Log In").click();
    await page.locator("input[type=email]").fill("synthetic@example.test");
    await page.locator("input[type=password]").fill("test-data-only");
    await button("Login").click();
    await page.getByLabel("Paste music link").fill(rejected);
    await button("Verify and import original").click();
    await page.getByRole("alert").waitFor();
    await snap("01-rejected");

    await button("Use approved Audius sample").click();
    await button("Verify and import original").click();
    await button("Load private original").waitFor();
    await button("Play").click();
    const first = await measure();
    await button("»").click();
    const seek = await measure();
    assert.ok(await page.getByText("Original ready. Quick analysis is running…").isVisible());
    assert.equal(await page.getByRole("checkbox", { name: "Vocals" }).count(), 0);
    await snap("02-original");
    analysisReady = true;
    await page.getByRole("checkbox", { name: "Vocals" }).waitFor();
    const afterAnalysis = await measure();
    assert.ok(afterAnalysis.playing && afterAnalysis.count === 1 && afterAnalysis.times[0] > seek.times[0]);
    await button("Pause").click();
    const beforeSelection = await measure();

    await apply(["Vocals"]);
    const selectedVoice = await measure();
    assert.ok(!selectedVoice.playing && Math.abs(selectedVoice.times[0] - beforeSelection.times[0]) < 0.1);
    await button("Play").click();
    const voice = await measure();
    await button("Pause").click();
    await page.getByLabel("vocals volume").press("Home");
    await button("Solo vocals").click();
    await apply(["Bass"]);
    const bothSelected = await measure();
    assert.ok(!bothSelected.playing && bothSelected.count === 2);
    assert.ok(bothSelected.times.every(time => Math.abs(time - voice.times[0]) < 0.2));
    assert.equal(await page.getByLabel("vocals volume").inputValue(), "1");
    assert.equal(await button("Solo vocals").getAttribute("aria-pressed"), "true");
    assert.equal(await page.getByLabel("bass volume").inputValue(), "80");
    await page.getByLabel("vocals volume").press("End");
    await button("Solo vocals").click();
    await button("Play").click();
    const mix = await measure();
    await button("Mute vocals").click();
    const muted = await measure();
    await button("Pause").click();
    const exportMuted = await exported(110, 440);
    await button("Mute vocals").click();
    await button("Play").click();
    await button("Solo vocals").click();
    const solo = await measure();
    await page.getByLabel("vocals volume").press("Home");
    const quiet = await measure();
    await page.getByLabel("vocals volume").press("End");
    await button("Solo vocals").click();

    await page.getByLabel("Playback speed").selectOption("0.75");
    const slow = await measure();
    for (let i = 0; i < 3; i++) await page.getByTestId("transpose-toggle-plus").click();
    const pitch = await measure();
    await button("Pause").click();
    await button("Solo vocals").click();
    const exportRaised = await exported(523, 131);
    await button("Solo vocals").click();
    await button("Play").click();
    await snap("03-mix");
    await button("»").click();
    const afterSeek = await measure();

    await apply(["Vocals", "Bass"]);
    await button("Play").click();
    const empty = await measure();
    await apply(["Vocals"]);
    await button("Play").click();
    const cached = await measure();
    for (let i = 0; i < 6; i++) await page.getByTestId("transpose-toggle-minus").click();
    const lowered = await measure();
    await button("Pause").click();
    const exportLowered = await exported(370, 440);
    await button("Play").click();
    await page.getByTitle("Loop / Repeat").click();
    await page.getByLabel("Seek", { exact: true }).focus();
    await page.keyboard.press("End");
    const loop = await measure();

    console.log("TRANSPORT_CHECK", JSON.stringify({muted, solo, quiet, lowered, loop, cached, mix, slow, pitch, afterSeek}));
    assert.ok(Math.abs(muted.hz - 110) < 12 && Math.abs(solo.hz - 440) < 12 && quiet.db - solo.db < -20);
    assert.ok(Math.abs(lowered.hz - 370) < 8 && loop.times[0] < 3 && loop.playing);
    assert.equal(rejectedCount, 1);
    assert.equal(jobs, 2);
    assert.ok(ranges > 0);
    assert.equal(faults.length, 0);
    assert.ok(first.count === 1 && seek.times[0] > 10 && voice.count === 1 && empty.count === 1 && cached.count === 1);
    assert.ok(Math.abs(first.hz - 440) < 12 && Math.abs(cached.hz - 523) < 20);
    for (const measured of [mix, slow, pitch, afterSeek]) {
      assert.ok(measured.count === 2 && measured.playing && measured.spreadMs < 40);
    }
    assert.ok(afterSeek.rate.every(value => value === 0.75) && afterSeek.times[0] > 10);
    console.log(JSON.stringify({ seek, afterAnalysis, beforeSelection, selectedVoice, bothSelected, slow, pitch, afterSeek, lowered, exportMuted, exportRaised, exportLowered, ranges, rejectedCount, jobs }));
    console.log("BROWSER_PASS", screenshots);
  } finally {
    if (browser) await browser.close();
    for (const name of ["input.wav", "vocals.mp3", "bass.mp3"]) {
      const file = path.join(scratch, name);
      if (fs.existsSync(file)) fs.unlinkSync(file);
    }
    fs.rmdirSync(scratch);
  }
}

run().catch(error => {
  // Avoid logging whole browser responses or auth payloads.
  console.error("Browser contract test failed:", error.name, error.stack?.split("\n").find(line => line.includes("local-browser-smoke.cjs")));
  process.exitCode = 1;
});
