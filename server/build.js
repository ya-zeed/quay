// Tells whether the built interface belongs to the source next to it. After an update the
// source is new, and an interface that was not built again would show the old Quay.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const BUILD_FILE = 'build-id.txt';

/** A short mark of everything the interface is built from, or '' where only the result is installed. */
export function sourceId(root) {
  if (!fs.existsSync(path.join(root, 'src'))) return '';
  const files = ['index.html', 'package-lock.json'];
  for (const dir of ['src', 'shared']) {
    for (const f of fs.readdirSync(path.join(root, dir), { recursive: true, withFileTypes: true })) {
      if (f.isFile() && !f.name.startsWith('.')) files.push(path.relative(root, path.join(f.parentPath || f.path, f.name)));
    }
  }
  const hash = crypto.createHash('sha256');
  // The same mark on every system, whatever its path separator and line endings.
  for (const f of files.map((x) => x.split(path.sep).join('/')).sort()) hash.update(`${f}\0`).update(fs.readFileSync(path.join(root, f), 'latin1').replace(/\r\n/g, '\n')).update('\0');
  return hash.digest('hex').slice(0, 12);
}

/** The mark of the interface in dist, or '' when there is none or it is from before marks. */
export function builtId(root) {
  try {
    return fs.readFileSync(path.join(root, 'dist', BUILD_FILE), 'utf8').trim();
  } catch {
    return '';
  }
}
