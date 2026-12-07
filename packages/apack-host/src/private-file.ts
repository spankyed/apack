// Replace whole files atomically. Prepublication refusal preserves the incumbent; a postpublication sync
// failure retains the installed file and reports NOT_DURABLE. Windows privacy relies on the profile's ACLs.
import { publishFile } from './durable-file.ts';

/** Atomically publish private data and persist it across a crash. */
export function writePrivateFile(filePath: string, contents: string): void {
  publishFile(filePath, contents, { mode: 0o600, durable: true });
}

/** Publish reconstructable live-process metadata atomically, without requesting crash durability. */
export function writePrivateRuntimeFile(filePath: string, contents: string): void {
  publishFile(filePath, contents, { mode: 0o600, durable: false });
}
