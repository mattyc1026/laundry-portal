// The functions reuse the app's own schedule rules so reminders can never
// disagree with what the calendar shows. This copies those files in just
// before every deploy.
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const from = join(here, '..', 'src', 'lib');
const to = join(here, 'shared');
mkdirSync(to, { recursive: true });

['date.js', 'time.js', 'theme-motion.js', 'themes.js', 'schedule.js', 'store.js', 'sync-diff.js', 'notify.js'].forEach((file) => {
  copyFileSync(join(from, file), join(to, file));
});
