import { existsSync, readdirSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readJson, type Fields } from './storage.ts';

interface WorldPackage {
  name: string;
  dir: string;
  entry: string;
  version: string;
  api: number;
}
function directories(dir: string) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => !e.name.startsWith('.') && (e.isDirectory() || e.isSymbolicLink()))
    .map((e) => join(dir, e.name));
}
export function discover(roots: string[]): WorldPackage[] {
  const packages = new Map<string, WorldPackage>();
  function check(dir: string) {
    const pkg = readJson<Fields>(join(dir, 'package.json'), {});
    if (pkg.cortico?.kind !== 'world') return;
    const exp = pkg.exports?.['.'] ?? pkg.exports;
    const entry = pkg.main || (typeof exp === 'string' ? exp : exp?.import || exp?.default);
    const candidate = {
      name: String(pkg.name),
      dir,
      entry: entry ? resolve(dir, entry) : '',
      version: String(pkg.version || '0'),
      api: pkg.cortico.api,
    };
    if (
      candidate.version.localeCompare(packages.get(candidate.name)?.version || '', 'en', { numeric: true }) >
      0
    )
      packages.set(candidate.name, candidate);
  }
  function children(dir: string) {
    return directories(dir).flatMap((p) => (/[/\\]@[^/\\]+$/.test(p) ? directories(p) : [p]));
  }
  for (const dir of roots) {
    check(dir);
    for (const child of children(dir)) {
      check(child);
      for (const dep of children(join(child, 'node_modules'))) check(dep);
    }
  }
  return [...packages.values()].sort((a, b) => a.name.localeCompare(b.name));
}

// Published source Worlds import their peer SDK as cortico/core/*.ts.
export function useSdk(coreRoot: string) {
  const source = resolve(
    coreRoot || dirname(fileURLToPath(import.meta.resolve('cortico/package.json'))),
    'src',
  );
  return registerHooks({
    resolve(spec, ctx, next) {
      if (spec === 'cortico' || spec.startsWith('cortico/')) {
        const file = resolve(source, spec === 'cortico' ? 'index.ts' : spec.slice(8));
        const rel = relative(source, file);
        if (!rel.startsWith('..') && !isAbsolute(rel) && existsSync(file))
          return next(pathToFileURL(file).href, ctx);
      }
      return next(spec, ctx);
    },
  });
}
