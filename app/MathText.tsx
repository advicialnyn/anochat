"use client";

import katex from "katex";
import { Fragment, useMemo } from "react";

/**
 * Renders plain text with KaTeX math:
 *   $...$   inline math
 *   $$...$$ block (display) math
 *
 * Safety: non-math text is rendered as React text (always escaped, never
 * raw HTML). Math is rendered by KaTeX with `trust: false`, which disables
 * commands that could inject HTML/links, so the generated markup is safe.
 */
export default function MathText({ text }: { text: string }) {
  const parts = useMemo(() => {
    const segments: { kind: "text" | "inline" | "block"; value: string }[] =
      [];
    const pattern = /\$\$([\s\S]+?)\$\$|\$([^$\n]+?)\$/g;
    let lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      if (match.index > lastIndex) {
        segments.push({ kind: "text", value: text.slice(lastIndex, match.index) });
      }
      if (match[1] !== undefined) {
        segments.push({ kind: "block", value: match[1].trim() });
      } else {
        segments.push({ kind: "inline", value: match[2].trim() });
      }
      lastIndex = match.index + match[0].length;
    }
    if (lastIndex < text.length) {
      segments.push({ kind: "text", value: text.slice(lastIndex) });
    }
    return segments;
  }, [text]);

  return (
    <>
      {parts.map((part, i) => {
        if (part.kind === "text") {
          return <Fragment key={i}>{part.value}</Fragment>;
        }
        let html: string;
        try {
          html = katex.renderToString(part.value, {
            displayMode: part.kind === "block",
            throwOnError: false,
            trust: false,
            strict: "ignore",
          });
        } catch {
          return <Fragment key={i}>{`$${part.value}$`}</Fragment>;
        }
        return (
          <span key={i} dangerouslySetInnerHTML={{ __html: html }} />
        );
      })}
    </>
  );
}
