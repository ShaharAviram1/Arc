import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MotionGlobalConfig } from 'motion/react'
import { useState, type ReactNode } from 'react'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Avatar } from '@/components/ui/Avatar'
import { Button } from '@/components/ui/Button'
import { Chip, type ChipTone } from '@/components/ui/Chip'
import { GlassBar } from '@/components/ui/GlassBar'
import { IconButton } from '@/components/ui/IconButton'
import { LandscapeCard } from '@/components/ui/LandscapeCard'
import { MotionProvider } from '@/components/ui/motion'
import { PillTabBar } from '@/components/ui/PillTabBar'
import { PosterCard } from '@/components/ui/PosterCard'
import { ProgressBar } from '@/components/ui/ProgressBar'
import { Rail } from '@/components/ui/Rail'
import { Segmented } from '@/components/ui/Segmented'
import { Shelf } from '@/components/ui/Shelf'
import { SideCard } from '@/components/ui/SideCard'
import { Stagger } from '@/components/ui/Stagger'
import { setReducedMotion } from '@/test/matchMedia'
import { flushMotion } from '@/test/motionFrames'

afterEach(() => {
  // The suite-wide setting (`test/setup.ts`); reduced motion changes it.
  MotionGlobalConfig.skipAnimations = true
})

function withMotion(ui: ReactNode) {
  return render(<MotionProvider>{ui}</MotionProvider>)
}

/**
 * jsdom has no layout. Gives every `data-indicator-item` a box: item `i` sits
 * at `4 + 100·i`, is `80 + 10·i` wide and 44 tall. Everything else measures 0.
 */
const OFFSET_PROPS = ['offsetLeft', 'offsetTop', 'offsetWidth', 'offsetHeight'] as const

function itemIndex(element: HTMLElement): number {
  if (!element.hasAttribute('data-indicator-item')) return -1
  const siblings = element.parentElement?.querySelectorAll('[data-indicator-item]') ?? []
  return [...siblings].indexOf(element)
}

function plantItemGeometry(): void {
  const box = (i: number) => ({
    offsetLeft: 4 + 100 * i,
    offsetTop: 4,
    offsetWidth: 80 + 10 * i,
    offsetHeight: 44,
  })
  for (const prop of OFFSET_PROPS) {
    Object.defineProperty(HTMLElement.prototype, prop, {
      configurable: true,
      get(this: HTMLElement) {
        const i = itemIndex(this)
        return i < 0 ? 0 : box(i)[prop]
      },
    })
  }
}

function removeItemGeometry(): void {
  for (const prop of OFFSET_PROPS) Reflect.deleteProperty(HTMLElement.prototype, prop)
}

function pill(container: HTMLElement): HTMLElement | null {
  return container.querySelector('[data-sliding-indicator]')
}

const COURS = [
  { value: 'c1', label: 'Cour 1' },
  { value: 'c2', label: 'Cour 2' },
  { value: 'c3', label: 'Cour 3' },
] as const

type Cour = (typeof COURS)[number]['value']

function Cours({ onChange }: { onChange?: (value: Cour) => void }) {
  const [value, setValue] = useState<Cour>('c1')
  return (
    <Segmented
      label="Cour"
      value={value}
      options={COURS}
      onChange={(next) => {
        onChange?.(next)
        setValue(next)
      }}
    />
  )
}

describe('Button (M22)', () => {
  it('offers a ghost dress, a size and a slot after the label', () => {
    render(
      <Button variant="ghost" size="sm" iconRight={<span data-testid="chevron">›</span>}>
        More
      </Button>,
    )

    const button = screen.getByRole('button', { name: /More/ })
    expect(button).toContainElement(screen.getByTestId('chevron'))
    expect(button.lastElementChild).toBe(screen.getByTestId('chevron'))
    // 36px with a mouse, 44 under a finger.
    expect(button).toHaveClass('h-9', 'pointer-coarse:h-11', 'rounded-full')
  })

  it('says whether a toggle is on, and only for a toggle', () => {
    render(
      <>
        <Button pressed>Keep files</Button>
        <Button>Play</Button>
      </>,
    )

    expect(screen.getByRole('button', { name: 'Keep files' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(screen.getByRole('button', { name: 'Play' })).not.toHaveAttribute('aria-pressed')
  })
})

describe('IconButton', () => {
  it('is named by its label, not its glyph, and is at least 44px', async () => {
    const onClick = vi.fn()
    render(<IconButton label="Close" icon={<span>✕</span>} onClick={onClick} />)

    const button = screen.getByRole('button', { name: 'Close' })
    expect(button).toHaveAttribute('type', 'button')
    expect(button).toHaveClass('h-11', 'w-11', 'rounded-full')
    await userEvent.click(button)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('keeps its badge from assistive tech; the label carries the news', () => {
    render(<IconButton label="Downloads, 2 in progress" icon={<span>↓</span>} badge={2} />)

    const button = screen.getByRole('button', { name: 'Downloads, 2 in progress' })
    const badge = button.querySelector('[data-badge]')
    expect(badge).toHaveTextContent('2')
    expect(badge).toHaveAttribute('aria-hidden', 'true')
  })

  it('draws no badge for false or an empty string, and a dot for true', () => {
    const { rerender, container } = render(
      <IconButton label="Downloads" icon={<span>↓</span>} badge={false} />,
    )
    expect(container.querySelector('[data-badge]')).toBeNull()

    rerender(<IconButton label="Downloads" icon={<span>↓</span>} badge="" />)
    expect(container.querySelector('[data-badge]')).toBeNull()

    rerender(<IconButton label="Downloads" icon={<span>↓</span>} badge />)
    expect(container.querySelector('[data-badge]')).toBeEmptyDOMElement()
  })

  it('can be a toggle', () => {
    render(<IconButton label="Subtitles" icon={<span>CC</span>} pressed={false} />)

    expect(screen.getByRole('button', { name: 'Subtitles' })).toHaveAttribute(
      'aria-pressed',
      'false',
    )
  })
})

describe('Chip — state tones', () => {
  const TONES: [ChipTone, string][] = [
    ['ready', 'Ready'],
    ['arriving', 'Arriving · 62%'],
    ['airing', 'Airs today'],
    ['soon', 'Airs Friday'],
    ['watched', 'Watched'],
    ['failed', 'Could not fetch'],
    ['on-device', 'On this device'],
    ['demand', 'Fetching on request'],
    ['rewatch', 'Rewatch'],
    ['neutral', '24 min'],
  ]

  it.each(TONES)('says the %s state in words, as a label rather than a control', (tone, text) => {
    const { container } = render(<Chip tone={tone}>{text}</Chip>)

    const chip = container.querySelector(`[data-tone="${tone}"]`)
    expect(chip).not.toBeNull()
    // Never colour alone: the state's words are the chip's text.
    expect(chip).toHaveTextContent(text)
    expect(chip?.tagName).toBe('SPAN')
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('shimmers only while arriving, and the shimmer is decoration', () => {
    const { container, rerender } = render(<Chip tone="arriving">Arriving · 62%</Chip>)
    const shimmer = container.querySelector('[data-shimmer]')
    expect(shimmer).toHaveAttribute('aria-hidden', 'true')

    rerender(<Chip tone="ready">Ready</Chip>)
    expect(container.querySelector('[data-shimmer]')).toBeNull()
  })

  it('can say more to a screen reader than its terse words', () => {
    render(
      <Chip tone="neutral" icon={<span>★</span>} aria-label="Score 9.3" size="md">
        9.3
      </Chip>,
    )

    expect(screen.getByRole('img', { name: 'Score 9.3' })).toHaveTextContent('9.3')
  })

  it('is still a filter toggle without a tone', () => {
    render(<Chip active>Fantasy</Chip>)

    expect(screen.getByRole('button', { name: 'Fantasy' })).toHaveAttribute('aria-pressed', 'true')
  })
})

describe('Segmented — sliding pill and keyboard', () => {
  beforeEach(() => {
    plantItemGeometry()
  })

  afterEach(() => {
    removeItemGeometry()
  })

  it('lands the pill under the chosen segment and slides it to the next', async () => {
    const { container } = withMotion(<Cours />)
    await flushMotion()

    const indicator = pill(container)
    expect(indicator).not.toBeNull()
    expect(indicator).toHaveAttribute('aria-hidden', 'true')
    expect(indicator?.style.transform).toBe('translateX(4px)')
    expect(indicator?.style.width).toBe('80px')
    // The group says the pill is drawn, so the chosen segment drops its own fill.
    expect(screen.getByRole('group', { name: 'Cour' })).toHaveAttribute('data-indicator-measured')

    // `fireEvent`, not `user.click`: the awaited click would let Motion's
    // (microtask) frames run and land the pill before it could be seen leaving.
    fireEvent.click(screen.getByRole('button', { name: 'Cour 3' }))

    // Sized for its new segment at once, starting where the old one was: the
    // old width as a scale, from the left — transform only.
    const moving = pill(container)
    expect(moving?.style.width).toBe('100px')
    expect(moving?.style.transform).toBe('translateX(4px) scaleX(0.8)')

    await flushMotion()
    expect(pill(container)?.style.transform).toBe('translateX(204px)')
  })

  it('jumps straight to the chosen segment for a viewer who asked for reduced motion', async () => {
    setReducedMotion(true)
    const user = userEvent.setup()
    const { container } = withMotion(<Cours />)

    await user.click(screen.getByRole('button', { name: 'Cour 2' }))

    // No flush: nothing animates, so it is already there.
    expect(pill(container)?.style.transform).toBe('translateX(104px)')
    expect(pill(container)?.style.width).toBe('90px')
  })

  it('is one tab stop, and the arrow keys choose and focus a neighbour', async () => {
    const onChange = vi.fn()
    const user = userEvent.setup()
    withMotion(<Cours onChange={onChange} />)

    const [first, second, third] = COURS.map(({ label }) =>
      screen.getByRole('button', { name: label }),
    )
    expect(first).toHaveAttribute('tabindex', '0')
    expect(second).toHaveAttribute('tabindex', '-1')

    await user.tab()
    expect(first).toHaveFocus()

    await user.keyboard('{ArrowRight}')
    expect(onChange).toHaveBeenLastCalledWith('c2')
    expect(second).toHaveFocus()
    expect(second).toHaveAttribute('aria-pressed', 'true')
    expect(second).toHaveAttribute('tabindex', '0')

    await user.keyboard('{End}')
    expect(third).toHaveFocus()
    expect(onChange).toHaveBeenLastCalledWith('c3')

    // Wraps round.
    await user.keyboard('{ArrowRight}')
    expect(first).toHaveFocus()
    expect(onChange).toHaveBeenLastCalledWith('c1')

    await user.keyboard('{ArrowLeft}')
    expect(third).toHaveFocus()

    await user.keyboard('{Home}')
    expect(first).toHaveFocus()
    expect(first).toHaveAttribute('aria-pressed', 'true')
  })
})

describe('Segmented — nothing to measure', () => {
  it('draws no pill and lets the chosen segment keep its own fill', async () => {
    const { container } = withMotion(<Cours />)
    await flushMotion()

    expect(pill(container)).toBeNull()
    expect(screen.getByRole('group', { name: 'Cour' })).not.toHaveAttribute(
      'data-indicator-measured',
    )
    expect(screen.getByRole('button', { name: 'Cour 1' })).toHaveClass('bg-text')
  })
})

describe('PillTabBar', () => {
  const TABS = [
    { to: '/', label: 'Home' },
    { to: '/schedule', label: 'Schedule' },
    { to: '/list', label: 'My list' },
    { to: '/downloads', label: 'Offline' },
  ]

  function Where() {
    return <p data-testid="where">{useLocation().pathname}</p>
  }

  function renderBar(path: string) {
    return withMotion(
      <MemoryRouter initialEntries={[path]}>
        <PillTabBar label="Main" tabs={TABS} />
        <Where />
      </MemoryRouter>,
    )
  }

  afterEach(() => {
    removeItemGeometry()
  })

  it('is a named navigation of real links marking the current page', () => {
    renderBar('/schedule')

    const nav = screen.getByRole('navigation', { name: 'Main' })
    const links = within(nav).getAllByRole('link')
    expect(links.map((link) => link.textContent)).toEqual([
      'Home',
      'Schedule',
      'My list',
      'Offline',
    ])
    expect(within(nav).getByRole('link', { name: 'Schedule' })).toHaveAttribute(
      'aria-current',
      'page',
    )
    // `/` matches only itself, so Home is not current on every page.
    expect(within(nav).getByRole('link', { name: 'Home' })).not.toHaveAttribute('aria-current')
    expect(within(nav).getByRole('link', { name: 'Offline' })).toHaveAttribute('href', '/downloads')
  })

  it('counts a page under a tab as that tab', () => {
    renderBar('/list/watching')

    expect(screen.getByRole('link', { name: 'My list' })).toHaveAttribute('aria-current', 'page')
  })

  it('moves focus with the arrow keys without navigating', async () => {
    const user = userEvent.setup()
    renderBar('/schedule')

    expect(screen.getByRole('link', { name: 'Schedule' })).toHaveAttribute('tabindex', '0')
    expect(screen.getByRole('link', { name: 'Home' })).toHaveAttribute('tabindex', '-1')

    await user.tab()
    expect(screen.getByRole('link', { name: 'Schedule' })).toHaveFocus()

    await user.keyboard('{ArrowRight}')
    expect(screen.getByRole('link', { name: 'My list' })).toHaveFocus()
    expect(screen.getByTestId('where')).toHaveTextContent('/schedule')

    await user.keyboard('{Home}')
    expect(screen.getByRole('link', { name: 'Home' })).toHaveFocus()

    await user.keyboard('{ArrowLeft}')
    expect(screen.getByRole('link', { name: 'Offline' })).toHaveFocus()

    // Enter follows the focused link, as a link does.
    await user.keyboard('{Enter}')
    expect(screen.getByTestId('where')).toHaveTextContent('/downloads')
    expect(screen.getByRole('link', { name: 'Offline' })).toHaveAttribute('aria-current', 'page')
  })

  it('slides the pill to the tab that becomes current', async () => {
    plantItemGeometry()
    const user = userEvent.setup()
    const { container } = renderBar('/')
    await flushMotion()
    expect(pill(container)?.style.transform).toBe('translateX(4px)')

    await user.click(screen.getByRole('link', { name: 'My list' }))
    await flushMotion()

    expect(pill(container)?.style.transform).toBe('translateX(204px)')
    expect(pill(container)?.style.width).toBe('100px')
  })

  it('floats clear of the home indicator unless told to stay in the flow', () => {
    const { unmount } = renderBar('/')
    expect(screen.getByRole('navigation', { name: 'Main' }).className).toContain(
      'safe-area-inset-bottom',
    )
    unmount()

    withMotion(
      <MemoryRouter>
        <PillTabBar label="Main" tabs={TABS} position="static" />
      </MemoryRouter>,
    )
    expect(screen.getByRole('navigation', { name: 'Main' })).not.toHaveClass('fixed')
  })
})

describe('ProgressBar', () => {
  function bar(): HTMLElement {
    return screen.getByRole('progressbar')
  }

  function fill(): HTMLElement {
    return bar().querySelector('[data-progress-fill]') as HTMLElement
  }

  it('is a named progressbar with its value as a percentage', () => {
    withMotion(<ProgressBar value={0.62} label="Arriving: Pluto, episode 5" valueText="62%" />)

    const progress = screen.getByRole('progressbar', { name: 'Arriving: Pluto, episode 5' })
    expect(progress).toHaveAttribute('aria-valuemin', '0')
    expect(progress).toHaveAttribute('aria-valuemax', '100')
    expect(progress).toHaveAttribute('aria-valuenow', '62')
    expect(progress).toHaveAttribute('aria-valuetext', '62%')
  })

  it.each([
    [1.4, '100', 'scaleX(1)'],
    [-0.3, '0', 'scaleX(0)'],
    [Number.NaN, '0', 'scaleX(0)'],
    [undefined, '0', 'scaleX(0)'],
  ])('clamps %s to what a bar can draw', async (value, now, transform) => {
    withMotion(<ProgressBar value={value} label="Watched" />)
    await flushMotion()

    expect(bar()).toHaveAttribute('aria-valuenow', now)
    // Motion writes scaleX(1) as no transform at all.
    const drawn = fill().style.transform
    expect(drawn === '' || drawn === 'none' ? 'scaleX(1)' : drawn).toBe(transform)
  })

  it('has no value when the amount is unknown, and still shimmers if arriving', () => {
    withMotion(<ProgressBar value={null} label="Preparing" variant="arriving" />)

    expect(bar()).not.toHaveAttribute('aria-valuenow')
    expect(bar().querySelector('[data-shimmer]')).toHaveAttribute('aria-hidden', 'true')
  })

  it('grows from empty to its value, by scale rather than width', async () => {
    withMotion(<ProgressBar value={0.62} label="Watched" />)

    expect(fill().style.transform).toBe('scaleX(0)')
    expect(fill().style.width).toBe('')
    await flushMotion()
    expect(fill().style.transform).toBe('scaleX(0.62)')
  })

  it('glides to a new value', async () => {
    const { rerender } = withMotion(<ProgressBar value={0.2} label="Watched" />)
    await flushMotion()

    rerender(
      <MotionProvider>
        <ProgressBar value={0.75} label="Watched" />
      </MotionProvider>,
    )
    expect(bar()).toHaveAttribute('aria-valuenow', '75')
    await flushMotion()
    expect(fill().style.transform).toBe('scaleX(0.75)')
  })

  it('appears at its value at once from a cached first paint', () => {
    withMotion(<ProgressBar value={0.4} label="Watched" grow={false} />)

    expect(fill().style.transform).toBe('scaleX(0.4)')
  })

  it('does not grow for a viewer who asked for reduced motion', () => {
    setReducedMotion(true)
    withMotion(<ProgressBar value={0.62} label="Watched" />)

    // No flush: drawn at its value from the first frame.
    expect(fill().style.transform).toBe('scaleX(0.62)')
  })

  it('carries the light across an arriving fill', () => {
    withMotion(<ProgressBar value={0.3} label="Arriving" variant="arriving" />)

    expect(fill().querySelector('[data-shimmer]')).not.toBeNull()
  })
})

describe('PosterCard', () => {
  it('is one link to the show, named by its title, badge and line', () => {
    render(
      <MemoryRouter>
        <PosterCard
          to="/anime/7"
          title="Frieren"
          sub="Season 2 · 3 episodes ready"
          image="https://cdn.example/frieren.jpg"
          badge="E9 new"
          badgeTone="accent"
        />
      </MemoryRouter>,
    )

    const link = screen.getByRole('link', { name: /Frieren/ })
    expect(link).toHaveAttribute('href', '/anime/7')
    expect(link).toHaveTextContent('E9 new')
    expect(link).toHaveTextContent('Season 2 · 3 episodes ready')
    // The poster is decoration beside a title that names the show.
    expect(link.querySelector('img')).toHaveAttribute('alt', '')
    expect(link.querySelector('.aspect-\\[2\\/3\\]')).not.toBeNull()
  })

  it('keeps its shape without a poster or a badge', () => {
    render(
      <MemoryRouter>
        <PosterCard to="/anime/8" title="Pluto" image={null} />
      </MemoryRouter>,
    )

    const link = screen.getByRole('link', { name: 'Pluto' })
    expect(link.querySelector('.art-placeholder')).not.toBeNull()
  })
})

describe('LandscapeCard', () => {
  it('is one link with a 16:9 still, a play mark and progress kept out of its name', () => {
    withMotion(
      <MemoryRouter>
        <LandscapeCard
          to="/watch/12"
          title="Dungeon Meshi"
          sub="E17 · 14 min left"
          image="https://cdn.example/meshi.jpg"
          progress={0.41}
        />
      </MemoryRouter>,
    )

    const link = screen.getByRole('link', { name: /^Dungeon Meshi\s*E17 · 14 min left$/ })
    expect(link).toHaveAttribute('href', '/watch/12')
    expect(link.querySelector('.aspect-\\[16\\/9\\]')).not.toBeNull()
    expect(link.querySelector('[data-play-mark]')).toHaveAttribute('aria-hidden', 'true')
    // Drawn, but not read into the link's name: `sub` says it in words.
    expect(link.querySelector('[data-progress-fill]')).not.toBeNull()
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
  })

  it('draws no bar for an unstarted episode', () => {
    withMotion(
      <MemoryRouter>
        <LandscapeCard to="/watch/1" title="Pluto" image={null} progress={0} play={false} />
      </MemoryRouter>,
    )

    const link = screen.getByRole('link', { name: 'Pluto' })
    expect(link.querySelector('[data-progress-fill]')).toBeNull()
    expect(link.querySelector('[data-play-mark]')).toBeNull()
  })
})

describe('Rail', () => {
  it('is the M15 Shelf under its new name', () => {
    expect(Shelf).toBe(Rail)
  })

  it('heads the rail, carries an action, and keeps items as direct children', () => {
    render(
      <Rail title="Continue watching" action={<a href="/list">View all</a>}>
        <article>Episode 8</article>
      </Rail>,
    )

    expect(screen.getByRole('heading', { level: 2, name: 'Continue watching' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'View all' })).toBeInTheDocument()
    expect(screen.getByText('Episode 8').parentElement).toHaveClass('snap-x')
  })

  it('enters its items in a wave when asked', async () => {
    const { container } = withMotion(
      <Rail title="Ready to watch" stagger>
        <article key="a">Frieren</article>
        <article key="b">Pluto</article>
      </Rail>,
    )

    const items = container.querySelectorAll<HTMLElement>('[data-stagger-item]')
    expect(items).toHaveLength(2)
    // The wrapper is the snap point; the item is inside it.
    expect(items[0]?.parentElement).toHaveClass('snap-x')
    expect(items[0]).toHaveTextContent('Frieren')
    expect(Number(items[1]?.style.opacity)).toBeLessThan(0.01)

    await flushMotion()
    expect(items[1]?.style.opacity).toBe('1')
  })
})

describe('Stagger', () => {
  it('starts each item transparent and lands it, without holding it back from the DOM', async () => {
    withMotion(
      <Stagger as="ul">
        <span key="a">One</span>
        <span key="b">Two</span>
      </Stagger>,
    )

    const items = screen.getAllByRole('listitem')
    expect(items).toHaveLength(2)
    expect(Number(items[0]?.style.opacity)).toBeLessThan(0.01)
    await flushMotion()
    expect(items[0]?.style.opacity).toBe('1')
    expect(items[1]?.style.transform).toBe('none')
  })

  it('shows first-paint items at once with appear={false}, and still enters later ones', async () => {
    const { rerender } = withMotion(
      <Stagger appear={false}>
        <span key="a">One</span>
      </Stagger>,
    )
    const first = screen.getByText('One').parentElement as HTMLElement
    expect(['', '1']).toContain(first.style.opacity)

    rerender(
      <MotionProvider>
        <Stagger appear={false}>
          <span key="a">One</span>
          <span key="b">Two</span>
        </Stagger>
      </MotionProvider>,
    )
    const later = screen.getByText('Two').parentElement as HTMLElement
    expect(Number(later.style.opacity)).toBeLessThan(0.01)
    await flushMotion()
    expect(later.style.opacity).toBe('1')
  })

  it('does not move at all under reduced motion', () => {
    setReducedMotion(true)
    withMotion(
      <Stagger>
        <span key="a">One</span>
      </Stagger>,
    )

    expect(['', '1']).toContain(
      (screen.getByText('One').parentElement as HTMLElement).style.opacity,
    )
  })
})

describe('SideCard', () => {
  it('is a region named by its heading', () => {
    render(
      <SideCard title="On this device" action={<span>2</span>}>
        <p>Two episodes kept.</p>
      </SideCard>,
    )

    const region = screen.getByRole('region', { name: 'On this device' })
    expect(within(region).getByRole('heading', { level: 2 })).toHaveTextContent('On this device')
    expect(region).toHaveTextContent('Two episodes kept.')
  })

  it('is one link when it goes somewhere', () => {
    render(
      <MemoryRouter>
        <SideCard
          to="/anime/9"
          eyebrow="Next season"
          title="Frieren Season 3"
          sub="Announced · no date yet"
          image={null}
        />
      </MemoryRouter>,
    )

    const link = screen.getByRole('link', { name: /Frieren Season 3/ })
    expect(link).toHaveAttribute('href', '/anime/9')
    expect(link).toHaveTextContent('Next season')
  })
})

describe('Avatar', () => {
  it('draws the initial and stays out of the accessibility tree by default', () => {
    const { container } = render(<Avatar name="shahar@example.com" />)

    expect(container.firstElementChild).toHaveTextContent('S')
    expect(container.firstElementChild).toHaveAttribute('aria-hidden', 'true')
  })

  it('names the person when it is the only thing that does', () => {
    render(<Avatar name="Mika" labelled size="lg" />)

    expect(screen.getByRole('img', { name: 'Mika' })).toHaveTextContent('M')
  })

  it('falls back to the initial when the picture fails', async () => {
    const { container } = render(<Avatar name="ren" src="https://cdn.example/r.png" />)
    const image = container.querySelector('img') as HTMLImageElement

    image.dispatchEvent(new Event('error'))
    await screen.findByText('R')
    expect(container.querySelector('img')).toBeNull()
  })

  it('copes with an empty name', () => {
    const { container } = render(<Avatar name="  " />)

    expect(container.firstElementChild).toHaveTextContent('?')
  })
})

describe('GlassBar', () => {
  it('is whatever element it is asked to be, with its own name', () => {
    render(
      <GlassBar as="nav" aria-label="Player">
        <button type="button">Back</button>
      </GlassBar>,
    )

    const nav = screen.getByRole('navigation', { name: 'Player' })
    expect(nav).toHaveClass('rounded-full')
    expect(within(nav).getByRole('button', { name: 'Back' })).toBeInTheDocument()
  })
})
