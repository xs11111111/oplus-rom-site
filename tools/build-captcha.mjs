import { build } from 'esbuild';
import { copyFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
// Only the documented SHA-256 protocol is enabled. Browser instrumentation
// needs runtime code generation and isn't suitable for this Workers deployment.
await build({
  stdin: { contents: 'export { generateChallenge, validateChallenge } from "capjs-core";', resolveDir: root },
  outfile: fileURLToPath(new URL('../functions/api/_cap_core.js', import.meta.url)),
  bundle: true, format: 'esm', platform: 'neutral', minify: true,
  external: ['node:crypto'],
  plugins: [{
    name: 'sha256-only-cap',
    setup(builder) {
      builder.onLoad({ filter: /capjs-core[\\/]src[\\/]instrumentation\.js$/ }, () => ({
        contents: 'export function generateInstrumentation(){throw new Error("Instrumentation is disabled");} export function verifyInstrumentationResult(){return {valid:false,reason:"unsupported_protocol"};}',
        loader: 'js',
      }));
    },
  }],
});
const vendor = new URL('../public/vendor/', import.meta.url);
await mkdir(vendor, { recursive: true });
for (const [source, target] of [
  ['@cap.js/widget/cap.min.js', 'cap-widget.min.js'],
  ['@cap.js/widget/wasm-hashes.min.js', 'wasm-hashes.min.js'],
  ['@cap.js/widget/LICENSE', 'CAP-LICENSE.txt'],
  ['@cap.js/wasm/browser/cap_wasm_bg.wasm', 'cap_wasm_bg.wasm'],
  ['@cap.js/wasm/browser/hashwx.wasm', 'hashwx.wasm'],
]) await copyFile(new URL('../node_modules/' + source, import.meta.url), new URL(target, vendor));
console.log('Built pinned CAP core and same-origin WASM/widget assets');
