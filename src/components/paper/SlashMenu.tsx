'use client';

import { forwardRef, useEffect, useImperativeHandle, useState } from 'react';
import { Extension, type Editor, type Range } from '@tiptap/core';
import { ReactRenderer } from '@tiptap/react';
import Suggestion, { type SuggestionProps } from '@tiptap/suggestion';
import { PluginKey } from '@tiptap/pm/state';
import { requestSqlComposerFocus } from './DataBlockView';
import {
  CheckSquare,
  ChevronRight,
  Code,
  Database,
  Heading1,
  Heading2,
  Heading3,
  ImageIcon,
  Import,
  List,
  ListOrdered,
  Minus,
  Quote,
  Sparkles,
  Table,
  Text,
  Lightbulb,
} from 'lucide-react';
import { cn } from '@/lib/utils';

export interface SlashItem {
  title: string;
  description: string;
  keywords: string[];
  icon: React.ComponentType<{ className?: string }>;
  group: 'Basic' | 'Data' | 'Query';
  run: (editor: Editor, range: Range) => void;
}

export interface SlashHandlers {
  uploadImage: () => void;
  askQuery: (editor: Editor) => void;
  insertFrom: () => void;
  /** The viewer may run query here (space on an empty line asks it). */
  canAsk?: boolean;
}

export function slashItems(handlers: SlashHandlers): SlashItem[] {
  const chain = (editor: Editor, range: Range) => editor.chain().focus().deleteRange(range);
  return [
    { title: 'Ask Query', description: 'Write, analyze, or review using your data', keywords: ['ai', 'agent', 'ask', 'write', 'query', 'zidane'], icon: Sparkles, group: 'Query', run: (e, r) => { chain(e, r).run(); handlers.askQuery(e); } },
    { title: 'Text', description: 'Plain paragraph', keywords: ['paragraph', 'p'], icon: Text, group: 'Basic', run: (e, r) => chain(e, r).setParagraph().run() },
    { title: 'Heading 1', description: 'Section title', keywords: ['h1', 'title'], icon: Heading1, group: 'Basic', run: (e, r) => chain(e, r).setHeading({ level: 1 }).run() },
    { title: 'Heading 2', description: 'Sub-section', keywords: ['h2'], icon: Heading2, group: 'Basic', run: (e, r) => chain(e, r).setHeading({ level: 2 }).run() },
    { title: 'Heading 3', description: 'Small heading', keywords: ['h3'], icon: Heading3, group: 'Basic', run: (e, r) => chain(e, r).setHeading({ level: 3 }).run() },
    { title: 'Bulleted list', description: 'Simple list', keywords: ['ul', 'bullet'], icon: List, group: 'Basic', run: (e, r) => chain(e, r).toggleBulletList().run() },
    { title: 'Numbered list', description: 'Ordered steps', keywords: ['ol', 'number'], icon: ListOrdered, group: 'Basic', run: (e, r) => chain(e, r).toggleOrderedList().run() },
    { title: 'To-do list', description: 'Tasks with checkboxes', keywords: ['todo', 'task', 'check'], icon: CheckSquare, group: 'Basic', run: (e, r) => chain(e, r).toggleTaskList().run() },
    { title: 'Toggle', description: 'Collapsible section', keywords: ['details', 'collapse', 'fold', 'toggle'], icon: ChevronRight, group: 'Basic', run: (e, r) => chain(e, r).setDetails().run() },
    { title: 'Quote', description: 'A quotation', keywords: ['blockquote'], icon: Quote, group: 'Basic', run: (e, r) => chain(e, r).toggleBlockquote().run() },
    { title: 'Callout', description: 'Highlight a takeaway', keywords: ['note', 'info', 'tip'], icon: Lightbulb, group: 'Basic', run: (e, r) => chain(e, r).insertContent({ type: 'callout', content: [{ type: 'paragraph' }] }).run() },
    { title: 'Code', description: 'Code block', keywords: ['code', 'pre'], icon: Code, group: 'Basic', run: (e, r) => chain(e, r).toggleCodeBlock().run() },
    { title: 'Divider', description: 'Horizontal rule', keywords: ['hr', 'line'], icon: Minus, group: 'Basic', run: (e, r) => chain(e, r).setHorizontalRule().run() },
    { title: 'Table', description: 'A 3×3 table', keywords: ['grid'], icon: Table, group: 'Basic', run: (e, r) => chain(e, r).insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run() },
    { title: 'Image', description: 'Upload an image', keywords: ['picture', 'photo', 'png'], icon: ImageIcon, group: 'Basic', run: (e, r) => { chain(e, r).run(); handlers.uploadImage(); } },
    { title: 'SQL block', description: 'Query your warehouse, show the result', keywords: ['sql', 'query', 'data', 'table'], icon: Database, group: 'Data', run: (e, r) => { requestSqlComposerFocus(e); chain(e, r).insertContent({ type: 'dataBlock', attrs: { kind: 'table', payload: null } }).run(); } },
    { title: 'From a chat or dashboard', description: 'Insert a chart you already made', keywords: ['chart', 'artifact', 'widget', 'dashboard', 'import'], icon: Import, group: 'Data', run: (e, r) => { chain(e, r).run(); handlers.insertFrom(); } },
  ];
}

interface MenuRef {
  onKeyDown: (event: KeyboardEvent) => boolean;
}

const SlashList = forwardRef<MenuRef, SuggestionProps<SlashItem>>(function SlashList({ items, command, clientRect }, ref) {
  const [selected, setSelected] = useState(0);
  useEffect(() => setSelected(0), [items]);
  useImperativeHandle(ref, () => ({
    onKeyDown: (event) => {
      if (event.key === 'ArrowDown') {
        setSelected((s) => (s + 1) % Math.max(items.length, 1));
        return true;
      }
      if (event.key === 'ArrowUp') {
        setSelected((s) => (s - 1 + items.length) % Math.max(items.length, 1));
        return true;
      }
      if (event.key === 'Enter') {
        if (items[selected]) command(items[selected]);
        return true;
      }
      return false;
    },
  }));
  const rect = clientRect?.();
  if (!rect) return null;
  const below = rect.bottom + 320 < window.innerHeight;
  const style: React.CSSProperties = below
    ? { top: rect.bottom + 6, left: rect.left }
    : { bottom: window.innerHeight - rect.top + 6, left: rect.left };
  let lastGroup = '';
  return (
    <div style={style} className="fixed z-50 max-h-80 w-72 overflow-y-auto rounded-menu border bg-popover p-1 text-popover-foreground shadow-lg" role="listbox">
      {items.length === 0 && <div className="px-3 py-2 text-sm text-muted-foreground">No matches</div>}
      {items.map((item, i) => {
        const header = item.group !== lastGroup ? item.group : null;
        lastGroup = item.group;
        const Icon = item.icon;
        return (
          <div key={item.title}>
            {header && <div className="px-2 pb-1 pt-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{header}</div>}
            <button
              type="button"
              role="option"
              aria-selected={i === selected}
              onMouseEnter={() => setSelected(i)}
              onMouseDown={(e) => {
                e.preventDefault();
                command(item);
              }}
              className={cn('flex w-full items-center gap-3 rounded-md px-2 py-1.5 text-left', i === selected && 'bg-accent text-accent-foreground')}
            >
              <span className={cn('flex h-8 w-8 shrink-0 items-center justify-center rounded-md border bg-background', item.group === 'Query' && 'border-violet-300 text-violet-600 dark:text-violet-300')}>
                <Icon className="h-4 w-4" />
              </span>
              <span className="min-w-0">
                <span className="block text-sm font-medium">{item.title}</span>
                <span className="block truncate text-xs text-muted-foreground">{item.description}</span>
              </span>
            </button>
          </div>
        );
      })}
    </div>
  );
});

export const slashMenuKey = new PluginKey('paperSlash');

/** "/" at the start of a word opens the block menu. */
export function createSlashCommand(getHandlers: () => SlashHandlers) {
  return Extension.create({
    name: 'paperSlash',
    addProseMirrorPlugins() {
      return [
        Suggestion<SlashItem>({
          editor: this.editor,
          pluginKey: slashMenuKey,
          char: '/',
          startOfLine: false,
          allowSpaces: false,
          items: ({ query }) => {
            const q = query.toLowerCase();
            return slashItems(getHandlers()).filter((item) => !q || item.title.toLowerCase().includes(q) || item.keywords.some((k) => k.startsWith(q)));
          },
          command: ({ editor, range, props }) => props.run(editor, range),
          render: () => {
            let renderer: ReactRenderer<MenuRef, SuggestionProps<SlashItem>> | null = null;
            return {
              onStart: (props) => {
                renderer = new ReactRenderer(SlashList, { props, editor: props.editor });
                document.body.appendChild(renderer.element);
              },
              onUpdate: (props) => renderer?.updateProps(props),
              onKeyDown: ({ event }) => {
                if (event.key === 'Escape') {
                  renderer?.destroy();
                  renderer?.element.remove();
                  renderer = null;
                  return true;
                }
                return renderer?.ref?.onKeyDown(event) ?? false;
              },
              onExit: () => {
                renderer?.destroy();
                renderer?.element.remove();
                renderer = null;
              },
            };
          },
        }),
      ];
    },
  });
}
