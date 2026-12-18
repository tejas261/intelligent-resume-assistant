"use client";

import { useMemo } from "react";
import type { DocumentData } from "@/types";
import { extractHighlights } from "@/lib/document-highlights";

interface DocumentPreviewProps {
  document: DocumentData;
  chunks?: number;
  onReset: () => void;
  onOpenSidebar: () => void;
}

function Badges({ items, limit = 12 }: { items: string[]; limit?: number }) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {items.slice(0, limit).map((item) => (
        <span
          key={item}
          className="px-2.5 py-1 text-xs font-medium bg-neutral-100 dark:bg-neutral-800 text-neutral-600 dark:text-neutral-300 rounded-full"
        >
          {item}
        </span>
      ))}
      {items.length > limit && (
        <span className="px-2.5 py-1 text-xs text-neutral-400 rounded-full">
          +{items.length - limit} more
        </span>
      )}
    </div>
  );
}

function Section({
  title,
  delay,
  children,
}: {
  title: string;
  delay: number;
  children: React.ReactNode;
}) {
  return (
    <div
      className="animate-fade-in-up"
      style={{ animationDelay: `${delay}ms` }}
    >
      <h3 className="text-xs font-semibold text-neutral-400 uppercase tracking-wider mb-2">
        {title}
      </h3>
      {children}
    </div>
  );
}

export default function DocumentPreview({
  document,
  chunks,
  onReset,
  onOpenSidebar,
}: DocumentPreviewProps) {
  const meta = document.meta;

  // Fallback for documents with no extracted preview (LLM call failed, or a
  // session saved before the preview existed).
  const fallback = useMemo(
    () => (meta ? null : extractHighlights(document.text, document.name)),
    [meta, document.text, document.name],
  );

  const words = useMemo(
    () => document.text.split(/\s+/).filter(Boolean).length,
    [document.text],
  );

  return (
    <div className="flex flex-col gap-5 h-full">
      <div className="flex items-center justify-between animate-fade-in">
        <div className="flex items-center gap-2.5">
          <button
            onClick={onOpenSidebar}
            className="p-1.5 -ml-1 rounded-lg text-neutral-400 hover:text-neutral-600 dark:hover:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800 hover:scale-110 active:scale-95 transition-all duration-200"
            title="Chat history"
          >
            <svg
              className="w-4 h-4"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={2}
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M3.75 6.75h16.5M3.75 12h16.5m-16.5 5.25h16.5"
              />
            </svg>
          </button>
        </div>
        <button
          onClick={onReset}
          className="text-xs text-neutral-400 hover:text-neutral-600 dark:hover:text-neutral-300 hover:scale-105 active:scale-95 transition-all duration-200"
        >
          <span className="text-xl">+</span>
        </button>
      </div>

      <div className="animate-fade-in-up" style={{ animationDelay: "50ms" }}>
        <h2 className="text-lg font-bold text-neutral-900 dark:text-neutral-100 break-words">
          {meta?.title || document.name}{" "}
          {meta?.subtitle && <>{meta.subtitle}</>}
        </h2>
        {/* {meta?.subtitle && (
          <p className="text-xs text-neutral-400 mt-0.5">{meta.subtitle}</p>
        )} */}
      </div>

      {meta ? (
        <>
          {meta.summary && (
            <Section title="Summary" delay={100}>
              <p className="text-sm text-neutral-600 dark:text-neutral-300 leading-relaxed whitespace-pre-wrap">
                {meta.summary}
              </p>
            </Section>
          )}

          {meta.topics.length > 0 && (
            <Section title="Topics" delay={150}>
              <Badges items={meta.topics} />
            </Section>
          )}

          {meta.highlights.length > 0 && (
            <Section title="Highlights" delay={200}>
              <div className="space-y-2.5">
                {meta.highlights.slice(0, 5).map((item, i) => (
                  <div key={i}>
                    <p className="text-sm font-medium text-neutral-700 dark:text-neutral-200">
                      {item.label}
                    </p>
                    {item.detail && (
                      <p className="text-xs text-neutral-400">{item.detail}</p>
                    )}
                  </div>
                ))}
                {meta.highlights.length > 5 && (
                  <p className="text-xs text-neutral-400">
                    +{meta.highlights.length - 5} more
                  </p>
                )}
              </div>
            </Section>
          )}

          {meta.dates.length > 0 && (
            <Section title="Dates" delay={250}>
              <Badges items={meta.dates} />
            </Section>
          )}

          {meta.figures.length > 0 && (
            <Section title="Figures" delay={300}>
              <Badges items={meta.figures} />
            </Section>
          )}
        </>
      ) : (
        fallback && (
          <>
            <Section title="Overview" delay={100}>
              <p className="text-sm text-neutral-600 dark:text-neutral-300 leading-relaxed line-clamp-4 whitespace-pre-wrap break-words">
                {document.text.trim().slice(0, 320)}
                {document.text.trim().length > 320 && "…"}
              </p>
            </Section>
            {fallback.terms.length > 0 && (
              <Section title="Key terms" delay={150}>
                <Badges items={fallback.terms} />
              </Section>
            )}
            {fallback.dates.length > 0 && (
              <Section title="Dates" delay={200}>
                <Badges items={fallback.dates} />
              </Section>
            )}
            {fallback.amounts.length > 0 && (
              <Section title="Amounts" delay={250}>
                <Badges items={fallback.amounts} />
              </Section>
            )}
          </>
        )
      )}
    </div>
  );
}
