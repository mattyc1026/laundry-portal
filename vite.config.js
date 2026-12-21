import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const WORKER = 'firebase-messaging-sw.js';
// Never needed by the app itself, only by link previews and installers.
const SKIP = new Set([WORKER, 'index.html', '.nojekyll', 'icons/og-image.png']);

/**
 * Tells the service worker which files make up this build, so each phone can
 * keep a copy, and stamps it with a version that changes whenever any of
 * them do. A changed worker is how phones notice there is an update.
 */
function savedFiles() {
  let out;
  return {
    name: 'saved-files',
    apply: 'build',
    configResolved(config) {
      out = join(config.root, config.build.outDir);
    },
    closeBundle() {
      const all = readdirSync(out, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => relative(out, join(entry.parentPath, entry.name)).split(sep).join('/'))
        .sort();
      const hash = createHash('sha256');
      all.forEach((file) => hash.update(file).update(readFileSync(join(out, file))));
      const files = all.filter((file) => !SKIP.has(file));

      const path = join(out, WORKER);
      const source = readFileSync(path, 'utf8');
      const stamped = source
        .replace("'__BUILD__'", `'${hash.digest('hex').slice(0, 12)}'`)
        .replace('[/* __FILES__ */]', JSON.stringify(files));
      if (stamped.includes('__BUILD__') || stamped.includes('__FILES__')) {
        throw new Error('Could not stamp the service worker');
      }
      writeFileSync(path, stamped);
    },
  };
}

// The site is published to https://mattyc1026.github.io/laundry-portal, so the
// production build has to be served from that sub-path. Without this base,
// every asset request goes to the domain root and the deployed page loads
// nothing but a blank screen. Dev keeps the plain root path.
export default defineConfig(({ command }) => ({
  base: command === 'build' ? '/laundry-portal/' : '/',
  plugins: [react(), savedFiles()],
  build: {
    target: 'es2020',
    sourcemap: false,
  },
}));
