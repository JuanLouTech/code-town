import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

// Kept apart from terminals.ts so checking node-pty never loads it.

/**
 * node-pty has no Linux prebuild, so it is compiled at install time by whichever `node` comes first
 * on the PATH. If a distro Node (e.g. /usr/bin/node) builds it, it links that Node's `libnode.so.N`,
 * and a second Node runtime gets loaded next to the one running the island. Terminals still work,
 * but the two runtimes clash at exit and the server dies with SIGSEGV (exit 139) on every stop.
 * Returns a warning to print in that case, or undefined when the build looks fine or can't be checked.
 */
export function ptyBuildWarning(file = ptyBinary()): string | undefined {
  if (!file) return undefined;
  let bin: Buffer;
  try {
    bin = fs.readFileSync(file);
  } catch {
    return undefined;
  }
  // DT_NEEDED entries are plain strings in the ELF's dynamic string table.
  const lib = /libnode\.so\.\d+/.exec(bin.toString('latin1'))?.[0];
  if (!lib) return undefined;
  return (
    `⚠️  node-pty was built for another Node (it links ${lib}), not the ${process.version} running now.\n` +
    `   Terminals work, but the server will crash with exit 139 (segfault) every time it stops.\n` +
    `   Fix: stop the server, check that \`node -v\` prints ${process.version}, then run \`npm rebuild node-pty\`.`
  );
}

function ptyBinary(): string | undefined {
  if (process.platform !== 'linux') return undefined;
  try {
    const dir = path.dirname(createRequire(import.meta.url).resolve('node-pty/package.json'));
    return ['build/Release', 'build/Debug'].map((d) => path.join(dir, d, 'pty.node')).find((f) => fs.existsSync(f));
  } catch {
    return undefined;
  }
}
