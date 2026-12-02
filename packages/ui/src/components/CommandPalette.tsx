import { Dialog as RDialog } from "radix-ui";
import { type ReactNode, useId, useMemo, useRef, useState } from "react";
import { cx } from "../cx";
import { composes } from "../device";
import { rankedScore } from "../search";
import { Kbd } from "./Kbd";
import { SearchMark } from "./SearchMark";

export interface PaletteItem {
  key: string;
  /** "Ir para", "Pedir a um agente". Consecutive items share the heading. */
  group: string;
  label: string;
  /** "canal", "agente · PM", "configurações". */
  sub?: string;
  /** A time at the row's end ("12 min"): every row's ends on one edge. */
  trail?: string;
  /** A small leading mark (an avatar, an icon). */
  mark?: ReactNode;
  /** Extra words to match ("settings", the handle). */
  keywords?: string;
  /** Shown only for a typed query (an agent's tabs, a setting's options): the open palette stays short. */
  searchOnly?: boolean;
  /**
   * Whose option it is (an agent's name and handle, on each of its tabs and settings): a query of these words alone
   * finds the subject, not every option of it, so "ada" lists Ada once; one more word ("ada model") finds the option.
   */
  subject?: string;
  onSelect: () => void;
}

/**
 * Items answering `query`, best first: every word must match the label, sub or keywords (accents and case aside),
 * and better matches rank higher. With no query, everything but the `searchOnly` ones, in order.
 */
export function filterPalette(items: PaletteItem[], query: string): PaletteItem[] {
  if (!query.trim()) return items.filter((i) => !i.searchOnly);
  return items
    .map((item) => ({
      item,
      score: rankedScore(`${item.label} ${item.sub ?? ""} ${item.keywords ?? ""}`, query),
    }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((entry) => entry.item);
}

/**
 * ⌘K: go anywhere or ask an agent. Glass over the app; type to filter,
 * arrows to move, Enter to go, Esc to close. `extra(q)` adds items built from
 * the query ("Pedir à Ada: …"), after the filtered ones.
 */
export function CommandPalette({
  open,
  onOpenChange,
  items,
  extra,
  label,
  placeholder,
  listLabel,
  emptyText,
  closeHint = "esc",
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  items: PaletteItem[];
  extra?: (query: string) => PaletteItem[];
  label: string;
  placeholder: string;
  listLabel: string;
  emptyText: (query: string) => ReactNode;
  closeHint?: string;
}) {
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const [wasOpen, setWasOpen] = useState(open);
  if (wasOpen !== open) {
    setWasOpen(open);
    if (open) {
      setQ("");
      setActive(0);
    }
  }
  const listId = useId();
  const input = useRef<HTMLInputElement>(null);
  const shown = useMemo(() => [...filterPalette(items, q), ...(extra ? extra(q) : [])], [items, extra, q]);
  const current = Math.min(active, Math.max(0, shown.length - 1));
  const choose = (item: PaletteItem | undefined) => {
    if (!item) return;
    onOpenChange(false);
    item.onSelect();
  };
  const optionId = (i: number) => `${listId}-${i}`;
  return (
    <RDialog.Root open={open} onOpenChange={onOpenChange}>
      <RDialog.Portal>
        <RDialog.Overlay className="ac-palette__scrim" />
        <RDialog.Content
          className="ac-palette ac-glass"
          aria-describedby={undefined}
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            input.current?.focus();
          }}
        >
          <RDialog.Title className="ac-visually-hidden">{label}</RDialog.Title>
          <div className="ac-palette__q">
            <svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden="true" className="ac-palette__icon">
              <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.7" />
              <path d="m12.5 12.5 3 3" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
            </svg>
            <input
              ref={input}
              role="combobox"
              aria-label={label}
              aria-expanded={shown.length > 0}
              aria-controls={listId}
              aria-activedescendant={shown.length > 0 ? optionId(current) : undefined}
              aria-autocomplete="list"
              placeholder={placeholder}
              value={q}
              onChange={(e) => {
                setQ(e.target.value);
                setActive(0);
              }}
              onKeyDown={(e) => {
                if (composes(e.nativeEvent)) return;
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault();
                  if (shown.length === 0) return;
                  const step = e.key === "ArrowDown" ? 1 : -1;
                  setActive((current + step + shown.length) % shown.length);
                } else if (e.key === "Enter") {
                  e.preventDefault();
                  choose(shown[current]);
                }
              }}
            />
            <Kbd>{closeHint}</Kbd>
          </div>
          <div className="ac-palette__list" role="listbox" id={listId} aria-label={listLabel}>
            {shown.length === 0 ? (
              // "Nothing matches" answers a typed query: with none typed, the list just stays empty.
              q.trim() ? (
                <p className="ac-palette__empty">{emptyText(q)}</p>
              ) : null
            ) : (
              shown.map((item, i) => {
                const heading = item.group !== shown[i - 1]?.group;
                return (
                  <div key={item.key} role="presentation">
                    {heading && (
                      <div className="ac-menu__heading" role="presentation">
                        {item.group}
                      </div>
                    )}
                    <div
                      id={optionId(i)}
                      role="option"
                      tabIndex={-1}
                      aria-selected={i === current}
                      data-active={i === current || undefined}
                      className={cx("ac-menu__item", "ac-palette__item")}
                      onPointerMove={() => setActive(i)}
                      onClick={() => choose(item)}
                      onKeyDown={(e) => {
                        if (composes(e.nativeEvent) || (e.key !== "Enter" && e.key !== " ")) return;
                        e.preventDefault();
                        choose(item);
                      }}
                    >
                      <span className="ac-menu__leading ac-palette__mark">{item.mark}</span>
                      <span className="ac-palette__label">
                        <SearchMark text={item.label} query={q} />
                      </span>
                      {item.sub && <span className="ac-palette__sub">{item.sub}</span>}
                      {i === current && <Kbd className="ac-palette__enter">↵</Kbd>}
                      {item.trail && <span className="ac-palette__trail">{item.trail}</span>}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </RDialog.Content>
      </RDialog.Portal>
    </RDialog.Root>
  );
}
