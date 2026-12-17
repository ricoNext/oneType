// markdown-it-mark 未附带类型声明：==高亮== 语法插件，声明为 markdown-it 插件
declare module 'markdown-it-mark' {
  import type { MarkdownIt } from 'markdown-it';
  const plugin: (md: MarkdownIt) => void;
  export default plugin;
}
