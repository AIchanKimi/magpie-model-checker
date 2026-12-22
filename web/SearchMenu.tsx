import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { CaretUpDown, Check, MagnifyingGlass } from '@phosphor-icons/react';
import { usePlacement, type AppMenuOption } from './AppMenu';

type Common = {
  label: string;
  options: AppMenuOption[];
  placeholder: string;
  empty: string;
  disabled?: boolean;
  /** Options kept on top whatever is typed, such as "automatic". */
  pinned?: number;
  /** What the trigger says with nothing chosen. */
  none?: string;
};
type Single = Common & { multiple?: false; value: string; onChange: (value: string) => void };
/** Several values: a click ticks or unticks one and the list stays open. */
type Multiple = Common & { multiple: true; value: string[]; onChange: (value: string[]) => void };
type SearchMenuProps = Single | Multiple;

const fold = (text: string) => text.toLowerCase().replace(/[\s._-]+/g, '');

/** A listbox picker with a filter field, for lists too long to scroll through. */
export function SearchMenu(props: SearchMenuProps) {
  const { label, options, placeholder, empty, disabled = false, pinned = 0, none = '' } = props;
  const selected = props.multiple ? props.value : [props.value];
  const isOn = (option: AppMenuOption) => selected.includes(option.value);
  const id = useId().replace(/:/g, '');
  const listId = `search-menu-${id}`;
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const pointer = useRef(false);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);

  const shown = useMemo(() => {
    const needle = fold(query);
    if (!needle) return options;
    return options.filter(
      (option, index) =>
        index < pinned ||
        fold(option.label).includes(needle) ||
        fold(option.value).includes(needle),
    );
  }, [options, pinned, query]);
  const position = usePlacement(open, button, popover, shown.length, 240);

  const show = () => {
    setQuery('');
    setActive(
      Math.max(
        0,
        options.findIndex((option) => isOn(option)),
      ),
    );
    setOpen(true);
  };
  const close = (focus = true) => {
    setOpen(false);
    if (focus) button.current?.focus();
  };
  const choose = (option: AppMenuOption | undefined) => {
    if (!option) return;
    if (props.multiple) {
      props.onChange(
        isOn(option)
          ? props.value.filter((item) => item !== option.value)
          : [...props.value, option.value],
      );
      return;
    }
    if (option.value !== props.value) props.onChange(option.value);
    close();
  };

  useEffect(() => {
    if (open) input.current?.focus();
  }, [open]);
  useEffect(
    () => setActive((current) => Math.min(current, Math.max(0, shown.length - 1))),
    [shown],
  );
  useEffect(() => {
    if (!open || pointer.current || !list.current) return;
    list.current
      .querySelector<HTMLElement>(`[id="${listId}-${active}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [active, listId, open, position]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!root.current?.contains(target) && !popover.current?.contains(target)) close(false);
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    pointer.current = false;
    const count = shown.length;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (count) setActive((current) => (current + 1) % count);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (count) setActive((current) => (current - 1 + count) % count);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      choose(shown[active]);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      close();
    } else if (event.key === 'Tab') {
      close(false);
    }
  };

  const shownLabel = props.multiple
    ? props.value
        .map((item) => options.find((option) => option.value === item)?.label ?? item)
        .join(' / ') || none
    : (options.find((option) => option.value === props.value)?.label ?? (props.value || none));
  return (
    <div className="search-menu" ref={root}>
      <button
        ref={button}
        type="button"
        className="ctl search-menu-trigger"
        aria-label={label}
        title={shownLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => (open ? close() : show())}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            show();
          }
        }}
      >
        <span className={shownLabel === none ? 'none' : ''}>{shownLabel}</span>
        <CaretUpDown size={12} aria-hidden="true" />
      </button>
      {open &&
        createPortal(
          <div
            ref={popover}
            className="search-menu-popover"
            style={position ? { ...position, visibility: 'visible' } : { visibility: 'hidden' }}
          >
            <label className="search-menu-field">
              <MagnifyingGlass size={13} aria-hidden="true" />
              <input
                ref={input}
                role="combobox"
                aria-label={label}
                aria-expanded="true"
                aria-controls={listId}
                aria-activedescendant={shown.length ? `${listId}-${active}` : undefined}
                placeholder={placeholder}
                value={query}
                spellCheck={false}
                autoComplete="off"
                onChange={(event) => {
                  pointer.current = false;
                  setQuery(event.target.value);
                  setActive(0);
                }}
                onKeyDown={onKeyDown}
              />
            </label>
            <div
              id={listId}
              ref={list}
              className="search-menu-list"
              role="listbox"
              aria-label={label}
              aria-multiselectable={props.multiple || undefined}
            >
              {shown.length ? (
                shown.map((option, index) => (
                  <div
                    key={option.value}
                    id={`${listId}-${index}`}
                    role="option"
                    aria-selected={isOn(option)}
                    className={[
                      'search-menu-option',
                      index === active ? 'active' : '',
                      index === pinned - 1 && shown.length > pinned ? 'pinned' : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                    onPointerMove={(event) => {
                      if (!event.movementX && !event.movementY) return;
                      pointer.current = true;
                      setActive(index);
                    }}
                    onPointerDown={(event) => event.preventDefault()}
                    onClick={() => choose(option)}
                  >
                    <span>{option.label}</span>
                    {isOn(option) && <Check size={12} weight="bold" aria-hidden="true" />}
                  </div>
                ))
              ) : (
                <div className="search-menu-empty">{empty}</div>
              )}
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
