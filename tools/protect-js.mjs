import { readFile, writeFile } from 'node:fs/promises';
import JavaScriptObfuscator from 'javascript-obfuscator';

const entries = [
  ['../src/app.js', '../public/app.js'],
  ['../src/admin.js', '../public/admin.js'],
];

for (const [sourceName, outputName] of entries) {
  const sourcePath = new URL(sourceName, import.meta.url);
  const outputPath = new URL(outputName, import.meta.url);
  const source = await readFile(sourcePath, 'utf8');
  const result = JavaScriptObfuscator.obfuscate(source, {
    compact: true,
    controlFlowFlattening: true,
    controlFlowFlatteningThreshold: 0.35,
    deadCodeInjection: false,
    identifierNamesGenerator: 'hexadecimal',
    renameGlobals: false,
    selfDefending: true,
    simplify: true,
    splitStrings: true,
    splitStringsChunkLength: 8,
    stringArray: true,
    stringArrayCallsTransform: true,
    stringArrayEncoding: ['base64'],
    stringArrayRotate: true,
    stringArrayShuffle: true,
    stringArrayThreshold: 0.8,
    transformObjectKeys: true,
    unicodeEscapeSequence: false,
  });

  await writeFile(outputPath, `'use strict';${result.getObfuscatedCode()}\n`, 'utf8');
  console.log(`Protected ${sourcePath.pathname} -> ${outputPath.pathname}`);
}
