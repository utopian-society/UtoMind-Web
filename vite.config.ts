import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { defineConfig, type Plugin } from 'vite';

function sourceOffer(archivePath: string): Plugin {
  const sourceArchive = 'utomind-web-source.tar.gz';
  return {
    name: 'utomind-source-offer',
    apply: 'build',
    buildStart() {
      this.emitFile({ type: 'asset', fileName: sourceArchive, source: readFileSync(archivePath) });
    },
    transformIndexHtml: () => [{
      tag: 'footer',
      attrs: { class: 'source-offer' },
      children: [{
        tag: 'a',
        attrs: { href: `/${sourceArchive}`, download: true },
        children: '下載本站版本的原始碼（AGPL-3.0）',
      }],
      injectTo: 'body',
    }],
  };
}

const archive = process.env.UTOMIND_SOURCE_ARCHIVE;
export default defineConfig({
  root: fileURLToPath(new URL('./web', import.meta.url)),
  plugins: [
    svelte({ configFile: fileURLToPath(new URL('./svelte.config.js', import.meta.url)) }),
    archive ? sourceOffer(archive) : false,
  ],
  build: {
    outDir: '../.artifacts/web',
    emptyOutDir: true,
  },
});
