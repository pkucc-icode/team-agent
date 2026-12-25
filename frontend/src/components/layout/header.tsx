import { useEffect, useState } from 'react'
import { cn } from '@/lib/utils'
import { SidebarRail, useSidebar } from '@/components/ui/sidebar'
import { ItemMedia } from '@/components/ui/item'
import { navGroups } from './data/sidebar-data'

const pageIcons = new Map(navGroups.flatMap(group =>
  group.items.map(item => [item.url, item.icon] as const)
))

export function PageTitle({ route, title }: { route: string; title: string }) {
  const Icon = pageIcons.get('/' + route)

  return (
    <div className='flex min-w-0 items-center gap-2.5'>
      {Icon && (
        <ItemMedia aria-hidden='true' variant='icon' className='size-9 rounded-md border-primary/10 bg-accent text-accent-foreground'>
          <Icon className='size-5' />
        </ItemMedia>
      )}
      <h1 className='truncate text-[22px] font-semibold leading-7 text-slate-900'>{title}</h1>
    </div>
  )
}

type HeaderProps = React.HTMLAttributes<HTMLElement> & {
  fixed?: boolean
  ref?: React.Ref<HTMLElement>
}

export function Header({ className, fixed, children, ...props }: HeaderProps) {
  const [scrolled, setScrolled] = useState(false)
  const { isMobile, openMobile } = useSidebar()

  useEffect(() => {
    if (!fixed) return
    const onScroll = () => setScrolled(window.scrollY > 10)
    onScroll()
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [fixed])

  return (
    <header
      className={cn(
        'z-50 h-16',
        fixed && 'header-fixed peer/header sticky top-0 w-[inherit]',
        scrolled && fixed ? 'bg-background/90 shadow-[0_1px_0_0_theme(colors.border)] backdrop-blur-md' : 'bg-transparent shadow-none',
        className
      )}
      {...props}
    >
      <div className='flex h-full items-center gap-3 p-4 sm:gap-4 lg:px-6'>
        {isMobile && (
          <SidebarRail
            className='start-0 flex translate-x-0 md:hidden after:bg-sidebar-border focus-visible:outline-ring'
            aria-label='切换侧栏'
            aria-expanded={openMobile}
            title='切换侧栏'
            tabIndex={0}
          />
        )}
        {children}
      </div>
    </header>
  )
}
