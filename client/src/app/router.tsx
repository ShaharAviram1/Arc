import { createBrowserRouter, type To } from 'react-router-dom'
import { Layout } from '@/components/Layout'
import { RequireAdmin } from '@/components/RequireAdmin'
import { RequireAuth } from '@/components/RequireAuth'
import { RouteError } from '@/components/RouteError'
import { Admin } from '@/pages/Admin'
import { Downloads } from '@/pages/Downloads'
import { Home } from '@/pages/Home'
import { Invite } from '@/pages/Invite'
import { List } from '@/pages/List'
import { Login } from '@/pages/Login'
import { Mal } from '@/pages/Mal'
import { NotFound } from '@/pages/NotFound'
import { Player } from '@/pages/Player'
import { Recs } from '@/pages/Recs'
import { Review } from '@/pages/Review'
import { Schedule } from '@/pages/Schedule'
import { Search } from '@/pages/Search'
import { Show } from '@/pages/Show'
import { prefersReducedMotion, supportsViewTransitions } from '@/lib/motion'

export const routes = [
  // Auth pages render without the sidebar chrome and without a session. They
  // sit outside the layout, so they need their own error boundary — otherwise
  // a throw here escapes to the router's blank default page.
  { path: '/login', element: <Login />, errorElement: <RouteError /> },
  { path: '/invite/:token', element: <Invite />, errorElement: <RouteError /> },
  {
    // Everything below needs a session (spec §7: all API routes are behind
    // auth, so an unauthenticated app shell would only render errors).
    element: <RequireAuth />,
    children: [
      // The player is full-bleed: a sidebar beside a video is a distraction,
      // and the page's own keyboard shortcuts (FR-S6) should own the window.
      // It stays inside the auth gate — media is behind a session — but is a
      // sibling of the layout rather than a child of it.
      { path: '/watch/:episodeId', element: <Player />, errorElement: <RouteError /> },
      {
        element: <Layout />,
        errorElement: <RouteError />,
        children: [
          { path: '/', element: <Home /> },
          { path: '/schedule', element: <Schedule /> },
          { path: '/search', element: <Search /> },
          { path: '/list', element: <List /> },
          { path: '/anime/:id', element: <Show /> },
          { path: '/mal', element: <Mal /> },
          { path: '/recs', element: <Recs /> },
          // Episodes kept on this device (FR-S9). Everything on it is read from
          // the device, so it is where an offline launch points.
          { path: '/downloads', element: <Downloads /> },
          // Review is per-user in phase 1 (spec §2: users resolve review items
          // for their own shows); only /admin is role-gated.
          { path: '/review', element: <Review /> },
          {
            element: <RequireAdmin />,
            children: [{ path: '/admin', element: <Admin /> }],
          },
          { path: '*', element: <NotFound /> },
        ],
      },
    ],
  },
]

type DataRouter = ReturnType<typeof createBrowserRouter>

/** The player's own route: full-bleed, and out of the route cross-fade. */
const PLAYER_PATH = /^\/watch(\/|$)/

/** The path part of a navigation target, or `null` when it names none. */
function pathOf(to: To): string | null {
  if (typeof to === 'string') return to.split(/[?#]/, 1)[0] ?? ''
  return to.pathname ?? null
}

/**
 * Whether a navigation from `from` to `to` gets the route cross-fade (spec §5
 * "Motion": pages cross-fade with a small rise, the player excepted).
 *
 * No: where the browser has no same-document view transitions (jsdom, Safari
 * before 18), for a viewer who asks for reduced motion, into or out of the
 * player, and when only the query changes (a search being refined, a
 * schedule week) — that is the same page updating, not a new one.
 */
export function routeTransitionFor(from: string, to: To): boolean {
  if (!supportsViewTransitions() || prefersReducedMotion()) return false
  if (PLAYER_PATH.test(from)) return false
  const path = pathOf(to)
  if (path === null || path === '' || path === from) return false
  return !PLAYER_PATH.test(path)
}

/**
 * The View Transitions wrapper (M22): every in-app navigation — a link, a
 * `navigate()` — goes through `router.navigate`, so asking for
 * `viewTransition` there covers every page's links without each one opting
 * in. A caller that says `viewTransition` itself is left alone, and so are
 * history steps (`navigate(-1)`) and the browser's own back and forward,
 * which do not pass through here. Where {@link routeTransitionFor} says no,
 * this is a plain navigation.
 */
export function withRouteTransitions<R extends DataRouter>(router: R): R {
  const navigate = router.navigate.bind(router)
  const wrapped = (to: To | number | null, options?: Parameters<DataRouter['navigate']>[1]) => {
    if (typeof to === 'number') return navigate(to)
    if (to === null || options?.viewTransition !== undefined) return navigate(to, options)
    return navigate(to, {
      ...options,
      viewTransition: routeTransitionFor(router.state.location.pathname, to),
    })
  }
  router.navigate = wrapped
  return router
}

export const router = withRouteTransitions(createBrowserRouter(routes))
