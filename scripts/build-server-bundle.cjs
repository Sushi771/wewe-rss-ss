'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

const repoRoot = path.resolve(__dirname, '..');
const serverDir = path.join(repoRoot, 'apps', 'server');
const entryFile = path.join(
  serverDir,
  'dist',
  'apps',
  'server',
  'src',
  'main.js',
);
const outFile = path.join(serverDir, 'dist', 'server.bundle.cjs');

function loadEsbuild() {
  const attempts = [
    () => require('esbuild'),
    () => {
      const webReq = createRequire(
        path.join(repoRoot, 'apps', 'web', 'package.json'),
      );
      const vitePkg = webReq.resolve('vite/package.json');
      const viteReq = createRequire(vitePkg);
      return viteReq('esbuild');
    },
    () => {
      const webReq = createRequire(
        path.join(repoRoot, 'apps', 'web', 'package.json'),
      );
      return webReq('esbuild');
    },
  ];
  for (const load of attempts) {
    try {
      return load();
    } catch {
      // Try next candidate.
    }
  }
  throw new Error(
    'Unable to locate esbuild. Run `pnpm install` from the repository root first.',
  );
}

function main() {
  if (!fs.existsSync(entryFile)) {
    throw new Error(
      `Missing compiled server entry: ${entryFile}. Run \`pnpm --filter server exec nest build\` first.`,
    );
  }

  const esbuild = loadEsbuild();
  const startedAt = Date.now();

  esbuild.buildSync({
    entryPoints: [entryFile],
    outfile: outFile,
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    keepNames: true,
    minifySyntax: true,
    minifyWhitespace: true,
    minifyIdentifiers: false,
    external: [
      '@prisma/client',
      '.prisma/client',
      'html-minifier',
      '@nestjs/microservices',
      '@nestjs/microservices/*',
      '@nestjs/websockets',
      '@nestjs/websockets/*',
      'cache-manager',
      'class-transformer/storage',
    ],
    logLevel: 'warning',
  });

  const sizeMb = (fs.statSync(outFile).size / (1024 * 1024)).toFixed(2);
  console.log(
    `[build-server-bundle] Built ${path.relative(repoRoot, outFile)} (${sizeMb} MB) in ${Date.now() - startedAt} ms`,
  );
}

main();
