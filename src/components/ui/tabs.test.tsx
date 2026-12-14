// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Tabs, TabsList, TabsTrigger } from './tabs';

/** A tab strip marks the edges it has tabs past, so it can fade there in place of a scroll bar. */

let resize: () => void = () => {};
beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class {
    constructor(cb: () => void) { resize = cb; }
    observe() {}
    disconnect() {}
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function strip() {
  render(
    <Tabs defaultValue="a">
      <TabsList>
        <TabsTrigger value="a">A</TabsTrigger>
        <TabsTrigger value="b">B</TabsTrigger>
      </TabsList>
    </Tabs>,
  );
  return screen.getByRole('tablist');
}

function size(el: HTMLElement, { scrollWidth, clientWidth }: { scrollWidth: number; clientWidth: number }) {
  Object.defineProperty(el, 'scrollWidth', { configurable: true, value: scrollWidth });
  Object.defineProperty(el, 'clientWidth', { configurable: true, value: clientWidth });
  act(() => resize());
}

describe('TabsList overflow edges', () => {
  it('marks nothing while the tabs fit', () => {
    const list = strip();
    size(list, { scrollWidth: 200, clientWidth: 200 });
    expect(list.dataset.overflow).toBeUndefined();
  });

  it('marks the end, then both edges, then the start as it scrolls across', () => {
    const list = strip();
    size(list, { scrollWidth: 500, clientWidth: 300 });
    expect(list.dataset.overflow).toBe('end');
    list.scrollLeft = 100;
    fireEvent.scroll(list);
    expect(list.dataset.overflow).toBe('both');
    list.scrollLeft = 200;
    fireEvent.scroll(list);
    expect(list.dataset.overflow).toBe('start');
  });

  // The strip scrolls sideways, so anything past its bottom edge is a
  // vertical scroll range a wheel over the strip could scroll. The underline
  // sits on every tab (hidden off the line variant); 4px is the list's 3px
  // padding plus the tab's 1px border, flush with the edge.
  it('keeps the tab underline inside the strip, so it has nothing to scroll vertically', () => {
    const list = strip();
    expect(list.className).toContain('p-[3px]');
    for (const tab of screen.getAllByRole('tab')) {
      expect(tab.className).toContain('border');
      expect(tab.className).toContain('group-data-[orientation=horizontal]/tabs:after:bottom-[-4px]');
      expect(tab.className).not.toContain('after:bottom-[-5px]');
    }
  });

  // A centred strip that overflows spills past its start, where scrolling can't reach.
  it('starts at its first tab at every width, never centred', () => {
    const list = strip();
    expect(list.className).toContain('justify-start');
    expect(list.className).not.toContain('justify-center');
  });
});

describe('TabsTrigger in a vertical line list', () => {
  it('fills the active tab instead of drawing a bar on its far edge', () => {
    render(
      <Tabs defaultValue="a" orientation="vertical">
        <TabsList variant="line">
          <TabsTrigger value="a">A</TabsTrigger>
        </TabsList>
      </Tabs>,
    );
    const tab = screen.getByRole('tab', { name: 'A' });
    expect(tab.className).toContain('group-data-[orientation=vertical]/tabs:group-data-[variant=line]/tabs-list:data-[state=active]:bg-muted');
    expect(tab.className).toContain('group-data-[orientation=horizontal]/tabs:group-data-[variant=line]/tabs-list:data-[state=active]:after:opacity-100');
    expect(tab.className).toContain('focus-visible:ring-inset');
    expect(tab.className).toContain('focus-visible:ring-offset-0');
    expect(tab.className).not.toContain('after:-right-1');
  });
});
