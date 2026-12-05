// The engine's side of the frame's file resolution. The project's folders and
// the local TEXMF libraries are resolved by mdraft-files.js, which the page's
// renderer uses too (mdraft-bridge.js), so the engine and the preview answer a
// name from the same source.
//
// The app asks `texpresso_project_file(names)` for names its project misses
// and keeps the answer in the project table; it is defined below. The pinned
// ocaml-worker.js is patched (scripts/texpresso-patch-worker.mjs) to ask the
// other hooks for a name the project itself does not hold, before the TeX Live
// bundle (the export's xdvipdfmx reaches the case-insensitive ones through the
// patch's own fallback, since its WebAssembly never asks for them):
//   __mdraftProjectHas(name)        → false only when a listing rules the
//                                     name out; a name below a folder not
//                                     listed yet may exist, so it is asked;
//   __mdraftProjectHasNocase(name)  → the on-disk spelling from the listings,
//                                     or null;
//   __mdraftProjectFetch(name)      → a Promise<Uint8Array|null>;
//   __mdraftTexmfLookup(name)       → the stored path, or null;
//   __mdraftTexmfLookupNocase(name) → the indexed name that differs only in
//                                     case, or null (the engine then looks
//                                     that name up exactly);
//   __mdraftTexmfOverride(name)     → the engine loaded a library file in
//                                     place of TeX Live's copy.
//
// A name that exists is fetched from the same origin and inserted into the
// project table, so the engine waits for it exactly as it waits for a bundle
// download; the bytes are broadcast to the page, which pushes them into its
// own table after the compile.
//
// The listener is added before any await, so it precedes ocaml-worker.js's own
// and sees every `put`/`remove` first. It only reads the message.
import { createFiles, LIBRARY_INDEX, PROJECT_INDEX } from "./mdraft-files.js";

const reported = new Set();
let channel = null;
let projectChannel = null;

function broadcast(message) {
  try {
    projectChannel ??= new BroadcastChannel("mdraft-project");
    projectChannel.postMessage(message);
  } catch {
    /* the engine already has its answer; only the host loses the notice */
  }
}

const files = createFiles({
  onFetched: (name, bytes, stamp) => broadcast({ type: "fetched", name, bytes, stamp }),
  onRefused: (name, message) => broadcast({ type: "refused", name, message }),
});

globalThis.__mdraftProjectHas = files.projectHas;
globalThis.__mdraftProjectHasNocase = files.projectHasNocase;
globalThis.__mdraftProjectFetch = files.projectFetch;
// The app's own on-demand hook: the first candidate the project holds, fetched.
globalThis.texpresso_project_file = files.projectFile;

self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || typeof data !== "object") return;
  if (data.put && typeof data.put === "object") {
    for (const path of [LIBRARY_INDEX, PROJECT_INDEX]) {
      if (!Object.hasOwn(data.put, path)) continue;
      if (path === LIBRARY_INDEX) reported.clear();
      files.observe(path, data.put[path]);
    }
  } else if (Array.isArray(data.remove)) {
    for (const path of [LIBRARY_INDEX, PROJECT_INDEX]) {
      if (!data.remove.includes(path)) continue;
      if (path === LIBRARY_INDEX) reported.clear();
      files.observe(path, null);
    }
  }
});

globalThis.__mdraftTexmfLookup = files.texmfLookup;
globalThis.__mdraftTexmfLookupNocase = files.texmfLookupNocase;
globalThis.__mdraftTexmfOverride = (name) => {
  if (reported.has(name)) return;
  reported.add(name);
  // The worker belongs to ocaml.js; a channel reaches the bridge in the page
  // without passing an unknown message through the application's own handler.
  try {
    channel ??= new BroadcastChannel("mdraft-texmf");
    channel.postMessage({ type: "override", name });
  } catch {
    /* a notice is not worth failing a lookup for */
  }
};

// The data base is same-origin, so config.js needs no global set first.
const { BUNDLES, DEFAULT_BUNDLE } = await import("./config.js");
await import("./ocaml-worker.js");
globalThis.texpresso_ocaml.worker.main(BUNDLES, DEFAULT_BUNDLE);
