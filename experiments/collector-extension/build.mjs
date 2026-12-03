import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = dirname(fileURLToPath(import.meta.url));
const root = resolve(source, '../..');

export const BUNDLE_FILES = [
  'collector-diagnostics.js',
  'dom.js',
  'listing-reader.js',
  'manifest.json',
  'options.html',
  'options.js',
  'service-worker.js',
  'window-lifecycle.js',
];

export function computeBundleHash(dir) {
  const hashes = BUNDLE_FILES.map(file => {
    const content = readFileSync(join(dir, file));
    return `${file}:${createHash('sha256').update(content).digest('hex')}`;
  });
  return createHash('sha256').update(hashes.join('\n')).digest('hex');
}

export function buildCollectorExtension(target = join(root, 'dist/collector-extension')) {
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  for (const name of ['manifest.json', 'service-worker.js', 'window-lifecycle.js', 'options.html', 'options.js']) {
    copyFileSync(join(source, name), join(target, name));
  }
  writeFileSync(join(target,'options.html'),readFileSync(join(target,'options.html'),'utf8').replace('<link rel="stylesheet" href="options.css">','<style>'+readFileSync(join(source,'options.css'),'utf8')+'</style>'));
  copyFileSync(join(root, 'dist/src/dom.js'), join(target, 'dom.js'));
  copyFileSync(join(root, 'dist/src/collector-diagnostics.js'), join(target, 'collector-diagnostics.js'));
  copyFileSync(join(root, 'dist/src/listing-reader.js'), join(target, 'listing-reader.js'));

  const bundleHash = computeBundleHash(target);
  const files = Object.fromEntries(BUNDLE_FILES.map(f => [
    f,
    createHash('sha256').update(readFileSync(join(target, f))).digest('hex'),
  ]));
  writeFileSync(join(target, 'build-identity.json'), JSON.stringify({
    candidateId: 'shopee-v2-poc-candidate',
    buildHash: bundleHash,
    files,
  }, null, 2));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildCollectorExtension();
  console.log(`Unpacked automatic collector: ${join(root, 'dist/collector-extension')}`);
  console.log('Fixture-ready package built. Live installation and acceptance are tracked in V2-02-P11.');
}
