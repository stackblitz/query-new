'use client';

import Link from 'next/link';
import { AppWindow, LayoutDashboard, MoreVertical, Settings } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { QueryWordmark } from '@/components/brand/QueryLogo';
import { NotificationBell } from '@/components/notifications/NotificationBell';
import { OrgSwitcher } from '@/components/orgs/OrgSwitcher';
import { MenuIcon } from '@/components/icons/MenuIcon';
import { SettingsIcon } from '@/components/icons/SettingsIcon';
import { useBranding } from '@/hooks/useBranding';
import { useInNoOrg } from '@/hooks/useInNoOrg';
import { cn } from '@/lib/utils';

interface AppHeaderProps {
  onMenuClick?: () => void;
  title?: string;
  titleLink?: boolean;
  projectName?: string;
  /** Conversation was started through the remote MCP server. */
  viaMcp?: boolean;
  sourceLink?: { label: string; href: string };
  actions?: React.ReactNode;
  hideNav?: boolean;
  showMenu?: boolean;
  menuExpanded?: boolean;
  /** The history panel is on this page and carries the brand, its toggle and the
   *  app nav, so the header keeps only the page's own title and actions. Below
   *  `md` the panel is an overlay, so the menu button and brand stay there. */
  navInSidebar?: boolean;
}

export function AppHeader({
  onMenuClick,
  title,
  titleLink = true,
  projectName,
  viaMcp = false,
  sourceLink,
  actions,
  hideNav = false,
  showMenu = true,
  menuExpanded = false,
  navInSidebar = false,
}: AppHeaderProps) {
  const branding = useBranding();
  const inNoOrg = useInNoOrg();
  // The logo stands in for the product name only; a page's own title stays text.
  const brand = title ?? (branding.logoUrl ? (
    // eslint-disable-next-line @next/next/no-img-element -- an org-supplied URL of unknown size; next/image needs its host allow-listed
    <img src={branding.logoUrl} alt={branding.productName} className="h-6 w-auto" />
  ) : (
    <QueryWordmark label={branding.productName} className="block h-5 w-auto" />
  ));
  // Nothing of the page's own to show beside the sidebar: no header at md+.
  const empty = navInSidebar && !title && !projectName && !viaMcp && !sourceLink && !actions;
  const sidebarOwned = navInSidebar && 'md:hidden';
  return (
    <header className={cn('flex items-center justify-between gap-2 px-4 py-3 border-b shrink-0', empty && 'md:hidden')}>
      <div className="flex items-center gap-2 min-w-0 flex-1">
        {showMenu && onMenuClick && (
          <Button
            variant="ghost"
            size="icon"
            onClick={onMenuClick}
            className={cn('shrink-0', sidebarOwned)}
            title={menuExpanded ? 'Close history (⌘B)' : 'Open history (⌘B)'}
            aria-label={menuExpanded ? 'Close history' : 'Open history'}
            aria-expanded={menuExpanded}
            aria-controls="chat-history"
          >
            <MenuIcon className="h-5 w-5" />
          </Button>
        )}
        {/* When there's a project name to show, the static brand is the least
            useful thing competing for a phone's header width. */}
        {titleLink ? (
          <Link
            href="/"
            className={cn('font-semibold hover:opacity-80 shrink-0', projectName ? 'max-sm:hidden' : 'truncate', !title && sidebarOwned)}
          >
            {brand}
          </Link>
        ) : (
          <h1
            className={cn('font-semibold shrink-0', projectName ? 'max-sm:hidden' : 'truncate', !title && sidebarOwned)}
          >
            {brand}
          </h1>
        )}
        {projectName && (
          <>
            <span className={cn('font-semibold text-muted-foreground shrink-0 max-sm:hidden', !title && sidebarOwned)}>-</span>
            <span
              className="font-semibold text-muted-foreground truncate min-w-0"
              style={{ direction: 'rtl' }}
              title={projectName}
            >
              <bdi>{projectName}</bdi>
            </span>
          </>
        )}
        {/* Sits with the title rather than the actions: it qualifies which
            conversation this is, and it costs ~40px so it can stay on mobile. */}
        {viaMcp && (
          <span
            title="Started via MCP"
            className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium bg-violet-50 dark:bg-violet-900/30 text-violet-600 dark:text-violet-400 border border-violet-200 dark:border-violet-700 shrink-0"
          >
            MCP
          </span>
        )}
        {sourceLink && (
          <Link
            href={sourceLink.href}
            className="text-xs text-muted-foreground bg-muted hover:bg-muted/80 px-2 py-1 rounded truncate shrink min-w-0 hidden sm:block"
            title={sourceLink.label}
          >
            {sourceLink.label}
          </Link>
        )}
      </div>
      <div className="flex items-center gap-1 sm:gap-2 shrink-0">
        {actions}
        {!hideNav && !navInSidebar && (
          <>
            {/* An account in no org has neither: /api/notifications and
                its stream 403 for it, and it has no org to switch from. */}
            {!inNoOrg && (
              <>
                {/* Hidden below `sm` for width, like the secondary routes; Settings
                    links to the same list. */}
                <div className="hidden sm:block">
                  <OrgSwitcher />
                </div>
                <NotificationBell />
              </>
            )}
            {/* Four icon buttons plus page actions don't fit beside a title at
                375px, and the group can't shrink. Below `sm` the secondary
                routes collapse into one overflow menu. */}
            <div className="hidden sm:flex items-center gap-2">
              <Link href="/dashboard">
                <Button variant="ghost" size="icon" title="Dashboards">
                  <LayoutDashboard className="h-5 w-5" />
                </Button>
              </Link>
              <Link href="/workflows">
                <Button variant="ghost" size="icon" title="Apps">
                  <AppWindow className="h-5 w-5" />
                </Button>
              </Link>
              <Link href="/settings">
                <Button variant="ghost" size="icon" title="Settings">
                  <SettingsIcon className="h-5 w-5" />
                </Button>
              </Link>
            </div>
            <DropdownMenu>
              <DropdownMenuTrigger asChild className="sm:hidden">
                <Button variant="ghost" size="icon" aria-label="More navigation">
                  <MoreVertical className="h-5 w-5" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-48">
                <DropdownMenuItem asChild>
                  <Link href="/dashboard">
                    <LayoutDashboard className="h-4 w-4" />
                    Dashboards
                  </Link>
                </DropdownMenuItem>
                <DropdownMenuItem asChild>
                  <Link href="/workflows">
                    <AppWindow className="h-4 w-4" />
                    Apps
                  </Link>
                </DropdownMenuItem>
                <DropdownMenuItem asChild>
                  <Link href="/settings">
                    <Settings className="h-4 w-4" />
                    Settings
                  </Link>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        )}
      </div>
    </header>
  );
}
