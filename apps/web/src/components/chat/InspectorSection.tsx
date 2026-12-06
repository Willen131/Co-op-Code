import type { ComponentProps, ReactNode } from "react";

import { cn } from "../../lib/utils";
import { type InspectorSectionId, useInspectorSectionOpen } from "./inspectorSectionState";

export interface InspectorSectionProps extends Omit<
  ComponentProps<"section">,
  "id" | "className" | "style" | "title" | "aria-labelledby"
> {
  readonly id: InspectorSectionId;
  readonly headingId: string;
  readonly title: string;
  readonly defaultOpen?: boolean;
  readonly separated?: boolean;
  readonly collapsedSummary?: ReactNode;
  readonly headerRightExtra?: ReactNode;
  readonly children: ReactNode;
}

export function InspectorSection({
  id,
  headingId,
  title,
  defaultOpen = true,
  separated = true,
  collapsedSummary,
  headerRightExtra,
  children,
  ...props
}: InspectorSectionProps) {
  const [open, toggle] = useInspectorSectionOpen(id, defaultOpen);
  const contentId = `${headingId}-content`;

  return (
    <section
      {...props}
      data-inspector-section={id}
      aria-labelledby={headingId}
      className={cn(
        "px-2 py-1",
        separated && "border-border/65 [section:not(:has(>div:last-child:empty))~&]:border-t",
      )}
    >
      <div className="flex min-w-0 items-center justify-between gap-1">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={contentId}
          onClick={toggle}
          className="group flex w-full min-w-0 flex-1 cursor-pointer select-none items-center justify-between gap-2 px-2.5 py-2 text-left"
        >
          <span className="flex min-w-0 items-center">
            <span id={headingId} className="truncate text-xs font-semibold text-foreground/90">
              {title}
            </span>
            <svg
              width="8"
              height="8"
              viewBox="0 0 8 8"
              aria-hidden="true"
              className={cn(
                "ml-1.5 shrink-0 text-muted-foreground transition-transform duration-150 group-hover:text-foreground",
                open ? "rotate-90" : "rotate-0",
              )}
            >
              <path
                d="M2.2 1.35a.6.6 0 0 1 .93-.5l3.7 2.65a.6.6 0 0 1 0 .98l-3.7 2.65a.6.6 0 0 1-.93-.5V1.35Z"
                fill="currentColor"
              />
            </svg>
          </span>
          {!open && collapsedSummary ? (
            <span className="flex shrink-0 items-center">{collapsedSummary}</span>
          ) : null}
        </button>
        {headerRightExtra ? (
          <div className="flex shrink-0 items-center gap-1 pr-1.5">{headerRightExtra}</div>
        ) : null}
      </div>
      {open ? (
        <div id={contentId} className="pb-1.5">
          {children}
        </div>
      ) : null}
    </section>
  );
}
