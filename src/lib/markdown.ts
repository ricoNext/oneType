/* Markdown 预览渲染：markdown-it（CommonMark + GFM 表格/删除线）→ DOMPurify 白名单过滤。
 * 文档中的原始 HTML 会保留，但只允许 DOMPurify 的安全标签与属性；script、事件属性、
 * iframe 与 javascript: 链接一律移除。代码块按语言标记做语法高亮（highlight.js）。
 */
import MarkdownIt, { type MarkdownIt as MarkdownItInstance } from 'markdown-it';
import markdownItMark from 'markdown-it-mark';
import DOMPurify from 'dompurify';
import hljs from 'highlight.js/lib/common';

const ESCAPE_MAP: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function escapeHtml(s: unknown): string {
  return String(s).replace(/[&<>"']/g, (c) => ESCAPE_MAP[c] ?? c);
}

export function wordCount(text: string): number {
  const cjk = (text.match(/[\u4e00-\u9fff]/g) || []).length;
  const words = (text.replace(/[\u4e00-\u9fff]/g, ' ').match(/[A-Za-z0-9_'-]+/g) || []).length;
  return cjk + words;
}

/** 任务列表：`- [ ] 待办` / `- [x] 完成` 渲染为只读复选框（预览中不可勾选，避免改动源文本） */
function taskListPlugin(md: MarkdownItInstance): void {
  md.core.ruler.after('inline', 'task-list', (state) => {
    const tokens = state.tokens;
    for (let i = 2; i < tokens.length; i++) {
      const inline = tokens[i];
      if (
        inline.type !== 'inline' ||
        tokens[i - 1].type !== 'paragraph_open' ||
        tokens[i - 2].type !== 'list_item_open' ||
        !inline.children
      ) {
        continue;
      }
      const first = inline.children[0];
      if (!first || first.type !== 'text') continue;
      const m = /^\[([ xX])\](?:[ \t]+|$)/.exec(first.content);
      if (!m) continue;
      first.content = first.content.slice(m[0].length);
      const box = new state.Token('html_inline', '', 0);
      box.content = `<input type="checkbox" disabled${m[1] === ' ' ? '' : ' checked'}> `;
      inline.children.unshift(box);
      tokens[i - 2].attrJoin('class', 'task-list-item');
    }
  });
}

const md = new MarkdownIt({
  html: true,
  linkify: true,
  breaks: true,
  highlight(code: string, lang: string): string {
    if (lang && hljs.getLanguage(lang)) {
      try {
        const { value } = hljs.highlight(code, { language: lang, ignoreIllegals: true });
        return `<pre><code class="hljs language-${escapeHtml(lang)}">${value}</code></pre>`;
      } catch {
        // 高亮失败时交给 markdown-it 默认转义输出
      }
    }
    return '';
  },
});
md.use(markdownItMark);
md.use(taskListPlugin);

// markdown-it 默认拒绝所有 data: 链接；只放行内嵌图片（data:image/...），其余保持默认规则
const defaultValidateLink = md.validateLink.bind(md);
md.validateLink = (url: string): boolean => /^data:image\//i.test(url.trim()) || defaultValidateLink(url);

// 所有链接在新窗口打开（与之前的预览行为一致），并带上 noopener
DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A' && node.hasAttribute('href')) {
    node.setAttribute('target', '_blank');
    node.setAttribute('rel', 'noopener noreferrer');
  }
});

const PURIFY_CONFIG = {
  USE_PROFILES: { html: true },
  FORBID_TAGS: ['style', 'form', 'iframe', 'object', 'embed'],
};

export function renderMarkdownHtml(src: unknown): string {
  const text = String(src ?? '');
  if (!text.trim()) return '<p class="md-empty">开始输入后这里会实时显示预览。</p>';
  return DOMPurify.sanitize(md.render(text), PURIFY_CONFIG);
}
