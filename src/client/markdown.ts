/**
 * markdown-it renderer with source-offset attributes on block elements.
 * Ported from md-annotate's src/server/services/markdown.ts — the plugins
 * that need a server (highlight.js, embed iframes, Mermaid, @actions) are
 * left out; the offset plugin and the renderer rules (heading slugs, link
 * targets, footnotes) are kept because selection→offset mapping depends on
 * them.
 */
import MarkdownIt from "markdown-it";
import type Token from "markdown-it/lib/token.mjs";
import footnote from "markdown-it-footnote";
import taskLists from "markdown-it-task-lists";

// markdown-it plugin that adds data-source-offset attributes to block elements.
function sourceOffsetPlugin(md: MarkdownIt) {
  md.core.ruler.push("source_offset", (state) => {
    const src = state.src;
    const lines = src.split("\n");
    const lineOffsets: number[] = [0];
    for (let i = 0; i < lines.length; i++) {
      lineOffsets.push(lineOffsets[i] + lines[i].length + 1);
    }

    function walk(tokens: Token[]) {
      for (const token of tokens) {
        if (token.map && token.map.length === 2) {
          const startLine = token.map[0];
          const endLine = token.map[1];
          const startOffset = lineOffsets[startLine] ?? 0;
          const endOffset = lineOffsets[endLine] ?? src.length;
          token.attrSet("data-source-start", String(startOffset));
          token.attrSet("data-source-end", String(endOffset));
        }
        if (token.children) walk(token.children);
      }
    }

    walk(state.tokens);
  });
}

let mdInstance: MarkdownIt | null = null;

function getMd(): MarkdownIt {
  if (!mdInstance) {
    mdInstance = new MarkdownIt({
      html: true,
      breaks: false,
      linkify: true,
      typographer: true,
    });
    mdInstance.use(sourceOffsetPlugin);
    mdInstance.use(footnote);
    mdInstance.inline.ruler.disable("footnote_inline");
    mdInstance.use(taskLists, { enabled: false });

    // Footnote refs get a data-footnote-label so the offset mapper can strip
    // them from rendered text.
    const defaultFootnoteRef = mdInstance.renderer.rules.footnote_ref;
    if (defaultFootnoteRef) {
      mdInstance.renderer.rules.footnote_ref = function (tokens, idx, options, env, self) {
        const html = defaultFootnoteRef(tokens, idx, options, env, self);
        const number = Number(tokens[idx].meta.id) + 1;
        return html
          .replace(
            '<sup class="footnote-ref"',
            `<sup class="footnote-ref" data-footnote-label="${escapeAttr(String(tokens[idx].meta.label))}"`,
          )
          .replace("<a ", `<a aria-label="Footnote ${number}" `);
      };
    }

    // Heading id slugs for anchor links.
    const defaultHeadingOpen =
      mdInstance.renderer.rules.heading_open ||
      function (tokens, idx, options, _env, self) {
        return self.renderToken(tokens, idx, options);
      };
    mdInstance.renderer.rules.heading_open = function (tokens, idx, options, env, self) {
      const contentToken = tokens[idx + 1];
      if (contentToken?.children) {
        const text = contentToken.children
          .filter((t) => t.type === "text" || t.type === "code_inline")
          .map((t) => t.content)
          .join("");
        const slug = text
          .toLowerCase()
          .replace(/[^\w\s-]/g, "")
          .replace(/\s+/g, "-")
          .replace(/-+/g, "-")
          .replace(/^-|-$/g, "");
        if (slug) tokens[idx].attrSet("id", slug);
      }
      return defaultHeadingOpen(tokens, idx, options, env, self);
    };

    // External links open in a new tab; anchors and relative .md links stay.
    const defaultLinkOpen =
      mdInstance.renderer.rules.link_open ||
      function (tokens, idx, options, _env, self) {
        return self.renderToken(tokens, idx, options);
      };
    mdInstance.renderer.rules.link_open = function (tokens, idx, options, env, self) {
      const href = tokens[idx].attrGet("href") || "";
      const isAnchor = href.startsWith("#");
      const isRelativeMd =
        !isAnchor && !/^[a-z]+:/i.test(href) && href.replace(/#.*$/, "").endsWith(".md");
      if (!isAnchor && !isRelativeMd) {
        tokens[idx].attrSet("target", "_blank");
        tokens[idx].attrSet("rel", "noopener noreferrer");
      }
      return defaultLinkOpen(tokens, idx, options, env, self);
    };
  }
  return mdInstance;
}

export function renderMarkdown(source: string): string {
  const md = getMd();
  return md.render(source);
}

function escapeAttr(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
