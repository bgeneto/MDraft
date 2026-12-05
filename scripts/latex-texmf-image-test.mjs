// Images from a local TEXMF library and the project folder, drawn by the
// TeXpresso preview, through the real application.
//
//   node scripts/latex-texmf-image-test.mjs <port>
//
// Opt-in layer `latex-texmf-image`. The engine finds files through the patched
// worker (project, its folders, the libraries, the bundle); the page renderer
// reads the images it draws itself. Before MDraft patched the renderer too, an
// image only a library class named was sized by the engine and carried by the
// export, but drawn as an empty box, with `renderer: missing image` in the
// frame's console. Each scenario measures the image's own colour on the first
// page's canvas, the console, and the export's image size:
//
//   1. XeLaTeX: the class and a blue 120x60 PNG only in the library;
//   2. LuaLaTeX: the same, in another document;
//   3. the project folder holds a red 80x40 PNG of the same name: the project
//      wins in the preview and in the export, as it does for TeX.
//
// The images are generated here; the library and the two extra documents live
// in a temporary folder that is removed afterwards, and the library is
// unregistered.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { emitMenu, openPage, sleep } from "./cdp-page.mjs";

const port = process.argv[2] ?? "9222";

if (!process.env.MDRAFT_TEXPRESSO_MIRROR || !process.env.MDRAFT_TEXPRESSO_ENGINE) {
  console.log(
    "SKIP: the texmf-image layer needs MDRAFT_TEXPRESSO_MIRROR and MDRAFT_TEXPRESSO_ENGINE so the runner can start the local origin server.",
  );
  process.exit(0);
}

const checks = [];
const check = (ok, label, detail = "") => {
  checks.push({ ok, label });
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` - ${detail}` : ""}`);
};

/** A solid-colour RGB PNG. */
function png(width, height, [r, g, b]) {
  const chunk = (type, data) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, "latin1");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
    return Buffer.concat([head, data, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x += 1) row.set([r, g, b], 1 + x * 3);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mdraft-texmf-image-"));
const library = path.join(scratch, "library");
const write = (file, bytes) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
};
// The class names the image itself, so the document's own source never does:
// the predictor cannot send it, and only the library has it.
write(
  path.join(library, "tex/latex/mdtestimg/mdtestimg.cls"),
  [
    "\\NeedsTeXFormat{LaTeX2e}\\ProvidesClass{mdtestimg}",
    "\\LoadClass{article}",
    "\\RequirePackage{graphicx}",
    "\\newcommand\\mdtestlogo{\\includegraphics[width=6cm]{mdtestlogo.png}}",
    "",
  ].join("\n"),
);
write(path.join(library, "tex/latex/mdtestimg/mdtestlogo.png"), png(120, 60, [20, 60, 230]));
const body = "\\documentclass{mdtestimg}\n\\begin{document}\n\\mdtestlogo\n\\end{document}\n";
const luaDoc = path.join(scratch, "lua", "main.tex");
write(luaDoc, `% !TeX program = lualatex\n${body}`);
const projectDoc = path.join(scratch, "project", "main.tex");
write(projectDoc, body);
write(path.join(scratch, "project", "mdtestlogo.png"), png(80, 40, [230, 30, 30]));

const page = await openPage(port);
const evaluate = (expression) => page.evaluate(expression);
const invoke = (command, args = {}) =>
  evaluate(`(async () => {
    try {
      return { ok: true, value: await window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)}) };
    } catch (error) {
      return { ok: false, error: String(error) };
    }
  })()`);

async function waitFor(test, timeout, label) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const value = await test();
      if (value) return value;
    } catch {
      // The preview may be swapping its DOM or its frame.
    }
    await sleep(300);
  }
  console.log(`  (timed out after ${timeout / 1000}s waiting for ${label})`);
  return false;
}

let frame = null;
let frameLines = [];
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Attach to the frame the host shows now: another engine mounts another frame. */
async function attachFrame() {
  frame?.close?.();
  frame = null;
  const src = await waitFor(
    () => evaluate(`document.querySelector(".texpresso-frame")?.src ?? ""`),
    60_000,
    "the frame's address",
  );
  // The frame adds its project to the address's fragment once it boots.
  const match = new RegExp(`^${escapeRegExp(src.split("#")[0])}(#|$)`);
  await waitFor(
    async () => {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      return list.some((entry) => entry.type === "iframe" && match.test(entry.url));
    },
    60_000,
    "the frame's debug target",
  );
  frame = await openPage(port, { type: "iframe", match });
  frameLines = [];
  // The renderer warns; `Console.enable` replays what came before this target.
  frame.onConsole((level, text) => frameLines.push(text));
  frame.onEvent((method, params) => {
    if (method === "Console.messageAdded") frameLines.push(params.message.text);
  });
  await frame.send("Console.enable").catch(() => {});
}

/** Pixels of the first page's canvas in the blue and in the red of the images. */
const pagePixels = () =>
  frame.evaluate(`(() => {
    const canvas = document.querySelector("#pages canvas");
    if (!canvas || !canvas.width) return null;
    const d = canvas.getContext("2d", { willReadFrequently: true })
      .getImageData(0, 0, canvas.width, canvas.height).data;
    let blue = 0, red = 0;
    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 2] > 180 && d[i] < 80 && d[i + 1] < 110) blue++;
      if (d[i] > 180 && d[i + 1] < 80 && d[i + 2] < 80) red++;
    }
    return { blue, red };
  })()`);

/** Sizes of the images painted on the export's first page. */
async function exportImageSizes() {
  // The export answers null while a typeset is still running, as it is after
  // the on-demand files arrive: ask again until it has the pages.
  const base64 = await waitFor(
    () =>
      frame.evaluate(`(async () => {
        const out = await globalThis.texpresso.exportPdf({ download: false });
        if (!out?.pdf) return "";
        const bytes = new Uint8Array(out.pdf);
        let binary = "";
        for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        return btoa(binary);
      })()`),
    60_000,
    "the export",
  );
  if (!base64) throw new Error("the frame exported no PDF");
  const { getDocument, OPS } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = getDocument({ data: new Uint8Array(Buffer.from(base64, "base64")), verbosity: 0 });
  try {
    const first = await (await task.promise).getPage(1);
    const ops = await first.getOperatorList();
    const sizes = [];
    for (let i = 0; i < ops.fnArray.length; i += 1) {
      if (ops.fnArray[i] !== OPS.paintImageXObject) continue;
      const image = await new Promise((resolve) => first.objs.get(ops.argsArray[i][0], resolve));
      sizes.push(`${image?.width}x${image?.height}`);
    }
    return sizes;
  } finally {
    await task.destroy();
  }
}

async function scenario(label, { colour, other, size }) {
  console.log(`=== ${label} ===`);
  const drawn = await waitFor(
    async () => {
      // A document that needs another engine replaces the frame after it shows.
      const pixels = await pagePixels().catch(async (error) => {
        if (/closed/i.test(String(error))) await attachFrame();
        return null;
      });
      return pixels && pixels[colour] > 1000 ? pixels : false;
    },
    60_000,
    `the ${colour} image on the first page`,
  );
  const pixels = drawn || (await pagePixels().catch(() => null));
  check(Boolean(drawn), `the preview draws the ${colour} image`, JSON.stringify(pixels));
  check(
    !pixels || pixels[other] < 50,
    `the preview draws no ${other} image`,
    JSON.stringify(pixels),
  );
  const missing = frameLines.filter((text) => /renderer: missing image/.test(text));
  check(missing.length === 0, "the renderer reports no missing image", missing.join(" | "));
  const sizes = await exportImageSizes().catch((error) => [`error: ${error.message}`]);
  check(
    sizes.length === 1 && sizes[0] === size,
    `the export carries the same ${size} image`,
    sizes.join(", "),
  );
}

async function openDocument(file) {
  const shownBefore = await evaluate(
    `document.querySelector("#preview")?.dataset.latexShown ?? ""`,
  );
  await evaluate(
    `window.__TAURI_INTERNALS__.invoke("plugin:event|emit", { event: "open-files", payload: ${JSON.stringify([file])} })`,
  );
  const shown = await waitFor(
    () =>
      evaluate(`(() => {
        const status = document.getElementById("status-file")?.textContent ?? "";
        const data = document.querySelector("#preview")?.dataset ?? {};
        return status.includes("main.tex") && Boolean(data.latexCurrent) &&
          data.latexShown !== ${JSON.stringify(shownBefore)};
      })()`),
    240_000,
    `the preview of ${file}`,
  );
  check(Boolean(shown), `the preview shows ${path.relative(scratch, file)}`);
  await attachFrame();
}

let registered = null;
try {
  await waitFor(
    () => evaluate(`Boolean(document.querySelector(".cm-content"))`),
    30_000,
    "the editor",
  );
  if (!(await invoke("latex_engine_status")).value?.previewInstalled) {
    console.log("installing the preview engine from the local origin…");
    await invoke("install_texpresso");
  }
  check(
    (await invoke("latex_engine_status")).value?.previewInstalled === true,
    "the preview engine is installed",
  );
  const added = await invoke("latex_texmf_configure", {
    action: { type: "addFolder", path: library, layout: "tds" },
  });
  check(added.ok, "the library is registered", added.error ?? "");
  registered = ((await invoke("latex_texmf_list")).value?.roots ?? []).find(
    (root) => root.path === library,
  );
  await evaluate(`(async () => {
    const status = await window.__TAURI_INTERNALS__.invoke("latex_engine_status");
    if (status.bundledEnabled && status.previewInstalled) return;
    const open = document.getElementById("btn-prefs");
    open?.click();
    await new Promise((r) => setTimeout(r, 500));
    [...document.querySelectorAll(".prefs-section")]
      .find((node) => node.textContent.trim() === "LaTeX")?.click();
    await new Promise((r) => setTimeout(r, 400));
    const row = [...document.querySelectorAll(".prefs-row")].find((node) =>
      /Enable bundled TeX/i.test(node.querySelector(".prefs-label")?.textContent ?? ""));
    const box = row?.querySelector("input[type=checkbox]");
    if (box && !box.checked) box.click();
    await new Promise((r) => setTimeout(r, 1500));
    open?.click();
  })()`);
  await emitMenu(page, "view.split");
  await emitMenu(page, "view.latexCompile");
  const booted = await waitFor(
    () => evaluate(`document.querySelector(".texpresso-frame") !== null`),
    240_000,
    "the TeXpresso frame",
  );
  check(Boolean(booted), "the TeXpresso frame boots");
  if (!booted) throw new Error("the frame did not boot");
  await attachFrame();
  const painted = await waitFor(
    () => evaluate(`Boolean(document.querySelector("#preview")?.dataset.texpressoPainted)`),
    360_000,
    "the first paint",
  );
  check(Boolean(painted), "the fixture typesets");
  await scenario("XeLaTeX, the image only in the library", {
    colour: "blue",
    other: "red",
    size: "120x60",
  });

  await openDocument(luaDoc);
  await scenario("LuaLaTeX, the image only in the library", {
    colour: "blue",
    other: "red",
    size: "120x60",
  });

  await openDocument(projectDoc);
  await scenario("the project folder's image wins over the library's", {
    colour: "red",
    other: "blue",
    size: "80x40",
  });
} catch (error) {
  check(false, "the layer runs to the end", String(error?.stack ?? error));
} finally {
  if (registered)
    await invoke("latex_texmf_configure", { action: { type: "remove", id: registered.id } });
  frame?.close?.();
  page.close();
  fs.rmSync(scratch, { recursive: true, force: true });
}

const failed = checks.filter((entry) => !entry.ok).length;
console.log(
  `\n${checks.length - failed}/${checks.length} checks passed${failed ? `, ${failed} failed` : ""} (texmf-image)`,
);
process.exit(failed ? 1 : 0);
