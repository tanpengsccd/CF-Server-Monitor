#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultRootDir = path.resolve(__dirname, '..');

/**
 * 将 src/index.js 打包为单文件 ESM Worker 产物，供 Miniflare/workerd 直接加载。
 * 保持与 wrangler/Cloudflare Workers 100% 行为一致，无需修改任何 src/ 业务代码。
 */
export async function buildWorkerBundle({
  rootDir = defaultRootDir,
  entryPoint = path.join(rootDir, 'src', 'index.js'),
  outFile = null
} = {}) {
  const { build } = await import('esbuild');

  const writeToDisk = Boolean(outFile);
  if (writeToDisk) {
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
  }

  const result = await build({
    entryPoints: [entryPoint],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    conditions: ['workerd', 'worker', 'browser', 'module', 'import'],
    mainFields: ['browser', 'module', 'main'],
    target: 'es2022',
    external: ['node:*', 'cloudflare:*'],
    logLevel: 'silent',
    write: writeToDisk,
    ...(writeToDisk ? { outfile: outFile } : {})
  });

  if (writeToDisk) {
    const stat = fs.statSync(outFile);
    return { outFile, bytes: stat.size };
  }

  const output = result.outputFiles?.[0];
  if (!output) {
    throw new Error('esbuild 未生成 Worker 打包产物');
  }
  return { code: output.text, bytes: Buffer.byteLength(output.text, 'utf8') };
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  const outFile = path.resolve(defaultRootDir, 'docker', 'dist', 'worker.mjs');
  const { bytes } = await buildWorkerBundle({ rootDir: defaultRootDir, outFile });
  console.log(`[CFSMX Build] Worker 产物已生成: ${path.relative(defaultRootDir, outFile)} (${(bytes / 1024).toFixed(1)} KB)`);
}
