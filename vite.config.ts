import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { defineConfig, type Plugin } from 'vite';

const sourceArchive = 'utomind-web-source.tar.gz';
const sourceOffer: Plugin = {
  name: 'utomind-source-offer',
  apply: 'build',
  buildStart() {
    try {
      execFileSync('git', ['diff', '--quiet', 'HEAD', '--']);
    } catch {
      this.error('請先提交正式建置的程式碼，讓提供下載的原始碼與部署版一致。');
    }
    const source = execFileSync('git', ['archive', '--format=tar.gz', '--prefix=UtoMind-Web/', 'HEAD']);
    this.emitFile({ type: 'asset', fileName: sourceArchive, source });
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

export default defineConfig({
  root: fileURLToPath(new URL('./web', import.meta.url)),
  plugins: [
    svelte({ configFile: fileURLToPath(new URL('./svelte.config.js', import.meta.url)) }),
    process.env.UTOMIND_PUBLISH_SOURCE === '1' && sourceOffer,
  ],
  build: {
    outDir: '../.artifacts/web',
    emptyOutDir: true,
  },
});
