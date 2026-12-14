"use client"

import * as React from "react"
import * as TabsPrimitive from "@radix-ui/react-tabs"
import { cva, type VariantProps } from "class-variance-authority"

import { cn } from "@/lib/utils"

function Tabs({
  className,
  orientation = "horizontal",
  ...props
}: React.ComponentProps<typeof TabsPrimitive.Root>) {
  return (
    <TabsPrimitive.Root
      data-slot="tabs"
      data-orientation={orientation}
      orientation={orientation}
      className={cn(
        "group/tabs flex gap-2 data-[orientation=horizontal]:flex-col",
        className
      )}
      {...props}
    />
  )
}

const tabsListVariants = cva(
  // `w-fit` + `whitespace-nowrap` triggers means an over-long tab strip runs
  // off the right edge with no way to reach it; `max-w-full overflow-x-auto`
  // turns that into a scroller instead, without drawing a bar (a bar under
  // three tabs reads as a rendering glitch). The strip fades at an edge with
  // tabs past it (`data-overflow`, from `useOverflowEdges`) to say it scrolls.
  // `scroll-px-8` matches the 2rem fade, so a tab scrolled into view by focus
  // (arrow keys) stops clear of it instead of inside it.
  //
  // `justify-start` at every width: with `justify-center` an overflowing strip
  // spills past *both* edges, and the start-side spill is unreachable because
  // `scrollLeft` can't go below 0 (measured on a 7-tab strip at 390px: first
  // tab at `left: -150.6px`, maxScrollLeft only 162). Desktop strips overflow
  // too, in a column beside the history panel; one that fits has no free space
  // to centre in (`w-fit`, `flex-1` triggers).
  "rounded-field p-[3px] group-data-[orientation=horizontal]/tabs:h-11 md:group-data-[orientation=horizontal]/tabs:h-9 data-[variant=line]:rounded-none group/tabs-list text-muted-foreground inline-flex w-fit max-w-full items-center justify-start overflow-x-auto overflow-y-hidden scroll-px-8 scrollbar-none group-data-[orientation=vertical]/tabs:h-fit group-data-[orientation=vertical]/tabs:flex-col group-data-[orientation=vertical]/tabs:overflow-x-visible group-data-[orientation=vertical]/tabs:overflow-y-visible data-[overflow=end]:[mask-image:linear-gradient(to_right,black_calc(100%_-_2rem),transparent)] data-[overflow=start]:[mask-image:linear-gradient(to_left,black_calc(100%_-_2rem),transparent)] data-[overflow=both]:[mask-image:linear-gradient(to_right,transparent,black_2rem,black_calc(100%_-_2rem),transparent)]",
  {
    variants: {
      variant: {
        default: "bg-muted",
        line: "gap-1 bg-transparent",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  }
)

/**
 * Which edges of a strip have tabs scrolled past them: `start`, `end`, `both`,
 * or none when it fits. Updated as the strip scrolls or resizes, or a tab's
 * width changes (a count loading in).
 */
function useOverflowEdges() {
  const [edges, setEdges] = React.useState<"start" | "end" | "both">()
  const ref = React.useCallback((el: HTMLDivElement | null) => {
    if (!el || typeof ResizeObserver === "undefined") return
    const update = () => {
      const max = el.scrollWidth - el.clientWidth
      const start = el.scrollLeft > 1
      const end = max > 1 && el.scrollLeft < max - 1
      setEdges(start && end ? "both" : start ? "start" : end ? "end" : undefined)
    }
    // Reports once on observe, so the first state needs no call here.
    const observer = new ResizeObserver(update)
    observer.observe(el)
    for (const tab of el.children) observer.observe(tab)
    el.addEventListener("scroll", update, { passive: true })
    return () => {
      observer.disconnect()
      el.removeEventListener("scroll", update)
    }
  }, [])
  return [edges, ref] as const
}

function TabsList({
  className,
  variant = "default",
  ...props
}: React.ComponentProps<typeof TabsPrimitive.List> &
  VariantProps<typeof tabsListVariants>) {
  const [overflow, overflowRef] = useOverflowEdges()
  return (
    <TabsPrimitive.List
      ref={overflowRef}
      data-slot="tabs-list"
      data-variant={variant}
      data-overflow={overflow}
      className={cn(tabsListVariants({ variant }), className)}
      {...props}
    />
  )
}

function TabsTrigger({
  className,
  ...props
}: React.ComponentProps<typeof TabsPrimitive.Trigger>) {
  return (
    <TabsPrimitive.Trigger
      data-slot="tabs-trigger"
      className={cn(
        "focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:outline-ring text-foreground/60 hover:text-foreground dark:text-muted-foreground dark:hover:text-foreground relative inline-flex h-full flex-1 items-center justify-center gap-1.5 rounded-[calc(var(--radius-field)-3px)] border border-transparent px-3 py-1 text-sm font-medium whitespace-nowrap transition-all md:px-2 group-data-[orientation=vertical]/tabs:w-full group-data-[orientation=vertical]/tabs:justify-start focus-visible:ring-[3px] focus-visible:ring-inset focus-visible:ring-offset-0 focus-visible:outline-1 disabled:pointer-events-none disabled:opacity-50 group-data-[variant=default]/tabs-list:data-[state=active]:shadow-sm group-data-[variant=line]/tabs-list:data-[state=active]:shadow-none [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        "group-data-[variant=line]/tabs-list:bg-transparent group-data-[variant=line]/tabs-list:data-[state=active]:bg-transparent dark:group-data-[variant=line]/tabs-list:data-[state=active]:border-transparent dark:group-data-[variant=line]/tabs-list:data-[state=active]:bg-transparent",
        "data-[state=active]:bg-background dark:data-[state=active]:text-foreground dark:data-[state=active]:border-input dark:data-[state=active]:bg-input/30 data-[state=active]:text-foreground",
        // The line variant's underline, drawn (invisibly) on every tab. -4px is
        // the list's 3px padding plus the tab's 1px border, so it ends flush
        // with the strip's bottom edge: any lower and the strip, a scroll
        // container for its overflow-x, overflows by a pixel vertically, which
        // a wheel over it can scroll (with a scroll bar) where the browser
        // lets the hidden axis scroll.
        "after:bg-foreground after:absolute after:opacity-0 after:transition-opacity group-data-[orientation=horizontal]/tabs:after:inset-x-0 group-data-[orientation=horizontal]/tabs:after:bottom-[-4px] group-data-[orientation=horizontal]/tabs:after:h-0.5 group-data-[orientation=horizontal]/tabs:group-data-[variant=line]/tabs-list:data-[state=active]:after:opacity-100",
        // Vertical line tabs fill the active tab, as the Admin nav does: a bar on
        // its far edge sits apart from the label once the list is full width.
        "group-data-[orientation=vertical]/tabs:group-data-[variant=line]/tabs-list:data-[state=active]:bg-muted dark:group-data-[orientation=vertical]/tabs:group-data-[variant=line]/tabs-list:data-[state=active]:bg-muted",
        className
      )}
      {...props}
    />
  )
}

function TabsContent({
  className,
  ...props
}: React.ComponentProps<typeof TabsPrimitive.Content>) {
  return (
    <TabsPrimitive.Content
      data-slot="tabs-content"
      className={cn("flex-1 outline-none", className)}
      {...props}
    />
  )
}

export { Tabs, TabsList, TabsTrigger, TabsContent, tabsListVariants }
