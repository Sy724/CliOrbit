import { memo, useMemo, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import hljs from "highlight.js/lib/common";
import { Check, Copy } from "lucide-react";
import { api } from "../api";
import { useI18n } from "../i18n";
import { isAbsolutePath, joinPath, stripFileUriPrefix } from "../utils/path";

export interface FilePreviewTarget {
  path: string;
  lineStart?: number;
  lineEnd?: number;
}

interface MarkdownRendererProps {
  content: string;
  workspacePath?: string | null;
  onOpenFile?: (target: FilePreviewTarget) => void;
}

function parseFileLink(
  href: string,
  workspacePath?: string | null
): FilePreviewTarget | null {
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  if (
    trimmed.startsWith("http://") ||
    trimmed.startsWith("https://") ||
    trimmed.startsWith("mailto:")
  ) {
    return null;
  }

  let rawPath = trimmed;
  let hash = "";
  const hashIdx = rawPath.indexOf("#");
  if (hashIdx >= 0) {
    hash = rawPath.slice(hashIdx + 1);
    rawPath = rawPath.slice(0, hashIdx);
  }

  if (rawPath.startsWith("file://")) {
    rawPath = stripFileUriPrefix(rawPath);
  } else {
    try {
      rawPath = decodeURIComponent(rawPath);
    } catch {
      // keep rawPath if malformed percent encoding
    }
  }

  // Handle optional `:line` suffix like `/path/foo.rs:42` or `C:\path\foo.rs:42`
  let lineStart: number | undefined;
  let lineEnd: number | undefined;

  const colonMatch = /:(\d+)(?:-(\d+))?$/.exec(rawPath);
  if (colonMatch) {
    lineStart = Number(colonMatch[1]);
    lineEnd = colonMatch[2] ? Number(colonMatch[2]) : lineStart;
    rawPath = rawPath.slice(0, colonMatch.index);
  }

  // Handle `#L10` or `#L10-L20`
  const hashMatch = /^L?(\d+)(?:-L?(\d+))?$/i.exec(hash);
  if (hashMatch) {
    lineStart = Number(hashMatch[1]);
    lineEnd = hashMatch[2] ? Number(hashMatch[2]) : lineStart;
  }

  if (!isAbsolutePath(rawPath)) {
    if (workspacePath) {
      rawPath = joinPath(workspacePath, rawPath);
    } else {
      return null;
    }
  }

  return { path: rawPath, lineStart, lineEnd };
}

function CodeBlock({
  language,
  code,
}: {
  language: string;
  code: string;
}) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);

  const highlighted = useMemo(() => {
    try {
      if (language && hljs.getLanguage(language)) {
        return hljs.highlight(code, { language }).value;
      }
      if (code.length < 12000) {
        return hljs.highlightAuto(code).value;
      }
    } catch {
      // fallback to plain escaped text
    }
    return null;
  }, [language, code]);

  const handleCopy = async () => {
    await navigator.clipboard.writeText(code);
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };

  return (
    <div className="md-code-block my-2.5 overflow-hidden rounded-lg border border-zinc-800">
      <div className="flex items-center justify-between border-b border-zinc-800/80 bg-zinc-900/45 px-3 py-1 text-micro text-zinc-400">
        <span className="font-mono uppercase tracking-wide">
          {language || "text"}
        </span>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
        >
          {copied ? (
            <>
              <Check className="h-3 w-3 text-emerald-400" />
              <span className="text-emerald-400">{t("md.copiedCode")}</span>
            </>
          ) : (
            <>
              <Copy className="h-3 w-3" />
              <span>{t("common.copy")}</span>
            </>
          )}
        </button>
      </div>
      <pre
        style={{ fontSize: "calc(var(--hub-font-size) - 1px)" }}
        className="overflow-x-auto p-3 leading-relaxed"
      >
        {highlighted ? (
          <code
            className="hljs font-mono"
            dangerouslySetInnerHTML={{ __html: highlighted }}
          />
        ) : (
          <code className="hljs font-mono">{code}</code>
        )}
      </pre>
    </div>
  );
}

function safeUrlTransform(url: string): string {
  const trimmed = url.trim();
  if (/^(https?:|mailto:|file:|\/|\.\.?\/|#)/i.test(trimmed)) {
    return trimmed;
  }
  const colon = trimmed.indexOf(":");
  const slash = trimmed.indexOf("/");
  if (colon === -1 || (slash !== -1 && slash < colon)) {
    return trimmed;
  }
  return "";
}

export const MarkdownRenderer = memo(function MarkdownRenderer({
  content,
  workspacePath,
  onOpenFile,
}: MarkdownRendererProps) {
  return (
    <div className="md-body">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        urlTransform={safeUrlTransform}
        components={{
          pre({ children }) {
            return <>{children}</>;
          },
          a({ href, children, ...props }) {
            const safeHref = href ?? "";
            return (
              <a
                {...props}
                href={safeHref}
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  if (!safeHref) return;
                  if (
                    safeHref.startsWith("http://") ||
                    safeHref.startsWith("https://")
                  ) {
                    void api.openExternalUrl(safeHref).catch(() => {});
                    return;
                  }
                  const fileTarget = parseFileLink(safeHref, workspacePath);
                  if (fileTarget && onOpenFile) {
                    onOpenFile(fileTarget);
                  }
                }}
                className="cursor-pointer"
              >
                {children}
              </a>
            );
          },
          code({ className, children, ...props }) {
            const match = /language-([\w+-]+)/.exec(className || "");
            const raw = String(children).replace(/\n$/, "");
            const isBlock = Boolean(match) || raw.includes("\n");
            if (isBlock) {
              return <CodeBlock language={match?.[1] ?? ""} code={raw} />;
            }
            return (
              <code className={className} {...props}>
                {children}
              </code>
            );
          },
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
});
