// Arus Perpetual sandbox entrypoint.
//
// The race harness runs this file inside an isolated sandbox and then
// reads back whatever we place in the output directory. The only
// artefact the checker needs is the signed bind receipt, so this
// entrypoint publishes PREDICTED.json there unchanged: the receipt is
// signed over its exact bytes, so it must never be re-serialised,
// reformatted, or annotated on the way through.

import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** Receipt filename, shared by the source and destination sides. */
const RECEIPT_NAME = 'PREDICTED.json';

/**
 * Resolve a harness-provided directory, falling back to the sandbox
 * default when the environment variable is unset or blank.
 */
function harnessDir(envName: string, fallback: string): string {
  const value = process.env[envName]?.trim();
  return resolve(value && value.length > 0 ? value : fallback);
}

function publishReceipt(): void {
  const sourceDir = harnessDir('MAKEFUN_BOT_DIR', '/bot');
  const targetDir = harnessDir('MAKEFUN_OUTPUT_DIR', '/output');

  const sourcePath = join(sourceDir, RECEIPT_NAME);
  if (!existsSync(sourcePath)) {
    throw new Error(`bind receipt not found at ${sourcePath}`);
  }

  // The output directory may not exist yet on a fresh sandbox run.
  mkdirSync(targetDir, { recursive: true });

  // Byte-for-byte copy: signature verification happens downstream.
  copyFileSync(sourcePath, join(targetDir, RECEIPT_NAME));
}

publishReceipt();
