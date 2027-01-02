import { readdirSync, readFileSync } from 'node:fs'
import { withMermaid } from 'vitepress-plugin-mermaid'

const adrDir = new URL('../adr/', import.meta.url)
const decisions = readdirSync(adrDir)
  .filter((file) => /^\d{4}-.*\.md$/.test(file))
  .sort()
  .map((file) => ({
    text: readFileSync(new URL(file, adrDir), 'utf8').split('\n')[0].replace(/^# /, ''),
    link: `/adr/${file.replace(/\.md$/, '')}`,
  }))

const page = (text, name) => ({ text, link: `/book/${name}` })

export default withMermaid({
  title: 'Steward',
  description: 'Tracker tickets to draft pull requests',
  srcExclude: ['spikes/**', 'book/SUMMARY.md'],
  // Mermaid pulls in CommonJS packages (dayjs); without pre-bundling, the dev server shows a blank page.
  vite: { optimizeDeps: { include: ['mermaid'] } },
  themeConfig: {
    search: { provider: 'local' },
    sidebar: [
      {
        text: 'Book',
        items: [
          page('Steward', 'README'),
          page('How it works', 'how-it-works'),
          page('Concepts', 'concepts'),
          page('The jobs module', 'jobs-module'),
          page('The intake module', 'intake-module'),
          page('The claim module', 'claim-module'),
          page('Architecture', 'architecture'),
          page('Code shape', 'code-shape'),
          page('Working on steward', 'working-on-steward'),
          page('Status and roadmap', 'status'),
          page('Glossary', 'glossary'),
        ],
      },
      { text: 'Decision records', collapsed: true, items: [{ text: 'Index', link: '/adr/README' }, ...decisions] },
    ],
  },
})
